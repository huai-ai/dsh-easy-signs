/**
 * dsh-easy · 门口招牌 (Doorway Signs)
 *
 * 一句话：不靠模型记得规则，靠它每次动手时都看得见。
 * 把「该怎么行动」从上下文开头的长规则，搬到每一次工具返回的最后一行。
 *
 * 为什么是这里：
 * - 提示词在上下文开头，长任务跑几十步后已经在注意力边缘，而且每轮都付 token。
 * - 工具结果是模型此刻唯一正在读的东西，在它最后一行追加 10 个字，token 几乎为零，
 *   但正好落在「下一步怎么走」的决策点上。
 *
 * 招牌只有七条，只在触发时出现，绝不刷屏：
 *   结果没变 / 两条路都拿到了 / 本地没有 / 门锁着 / 差用户一步 / 节点达成 / 这条路不通
 *
 * 明确的非职责（不抢别的插件）：
 * - 不读思考过程，对所有模型一视同仁（含思考不可见的模型）。
 * - 不写上下文、不改历史、不碰压缩/记忆/goal（ACP、mnemon 照旧）。
 * - 不产生审批、不参与权限判定：写操作沿用 DSH 原有策略。
 * - 唯一力度是「被门拒绝过的同一个调用，紧接着重试不执行」——重试必然同样失败，
 *   没有任何信息价值，且立刻给出一句替代路径。
 *
 * 零 npm 依赖、零 DSH 内部 import：只用运行期公开的事件与结构。
 */

import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PLUGIN_NAME = 'dsh-easy'

export const name = PLUGIN_NAME
export const inject = ['tools']

const DEFAULT_CONFIG = {
  /** 总开关。 */
  enabled: true,
  /** 出门招牌：在工具结果末尾追加一行判定。 */
  signs: true,
  /** 唯一力度：被门拒绝过的同一个调用，紧接着重试不执行。 */
  blockDeniedRetry: true,
  /** 进门招牌：刚做过、结果没变、期间什么都没变的调用，再跑一次就不执行了。 */
  preSign: true,
  /** 抬头招牌：连续几步零增益、或改完还没验时，在下一步开头补一句。 */
  preStep: true,
  /** 抬头招牌：同一处连着动了几次之后，替用户问一句「卡在哪」。 */
  stuckAsk: true,
  /** 同一处动到第几次开始问。 */
  stuckAskAt: 3,
  /** 现场板：让智能体主动把已知/已排除/卡点写下来，拿回一份极短快照。 */
  board: true,
  /** 思考节拍器：只在会吐 reasoning 的模型上启用。 */
  clock: true,
  /** 到点后是否硬拦一次工具调用，要求先落笔。 */
  clockGate: true,
  /** 第一拍时长（秒），之后每拍翻倍。 */
  clockSeconds: 45,
  /** 第一拍字数，之后每拍翻倍（与时长任一先到即算到点）。 */
  clockChars: 6000,
  /** 同一轮最多强制落笔几次，超过就只记账不再拦。 */
  clockMaxPerTurn: 3,
  /** 调试：把每次判定打到日志。 */
  quiet: false,
}

/** 七条招牌文案。短、确定、可执行；每条都只说「下一步做什么」。 */
const SIGN = {
  unchanged: '⌁ 结果没变。换参数，或跳到下一步。',
  alternated: '⌁ 两条路的结果都拿到了。选一个，往下走。',
  empty: '⌁ 本地没有。联网再查一次，或直接问。',
  locked: '⌁ 门锁着，不是墙。换路、换工具，或一句话请用户开锁。',
  needUser: '⌁ 差用户一步：一句话说清要什么，然后停。',
  node: '⌁ 节点达成。一行报告，继续。',
  deadEnd: '⌁ 这条路不通。换方案，或上报。',
  sameSpot: '⌁ 同一处第 2 次了。改完先验，别再猜。',
  stalled: '⌁ 连续几步没有新东西。换一个没试过的做法，或用一句话把卡点说清停下。',
  verify: '⌁ 改完了就先跑一次最短的验证，再往下改。',
}

/** 我们自己拦下重试时给模型的理由（比招牌更硬一点，因为这是拒绝）。 */
const DENY_REASON = '这门刚锁过。重试只会同样失败——换条路，或一句话请用户开锁。'

/** 进门招牌拦下「重复做同一件已知结果的事」时给模型的理由。 */
const DEDUPE_REASON = '⌁ 这个动作刚做过，结果已经在你手上。换参数，或直接往下走。'

/**
 * 抬头招牌在「同一处反复」时替用户问的那一句。
 * 不是提示，是提问：它逼着把混乱的当前状态压成一句话，压缩本身就是换表示。
 */
const STUCK_ASK = '停一下，先用一句话回答：现在卡在哪一步？阻塞点是什么？说清之后只做下一步。'

/** 现场板工具名与说明。说明里写清触发条件——这是它唯一会读到的「什么时候用」。 */
const BOARD_NAME = 'easy_board'
const BOARD_DESC = '把当前已知、已排除、卡点写下来，拿回一份极短的现场快照。'
  + '想得久了、或连续几轮没有进展时调用一次；返回后接着往下，不要从头再想。'

/** 到点后拦下工具调用时给的理由：不是叫停，是让它先落笔再继续。 */
const BOARD_GATE_REASON = '⌁ 已经想了一阵，而且还在原地打转。先把现场写进 '
  + BOARD_NAME + '（已知 / 已排除 / 卡在哪 / 下一步），写完接着往下，不要从头再想。'

/** 最多同时记住多少个智能体的状态，避免长跑进程里无限增长。 */
const MAX_STATES = 200

// ────────────────────────────────────────────────────────────── 工具动作分类

/**
 * 把工具名归到动作类别。只用于选文案，判错也只是少一句话，不会拦错东西。
 * @param {string} toolName 工具名
 * @returns {'network'|'execute'|'commit'|'probe'|'other'} 类别
 */
function kindOf(toolName) {
  const n = String(toolName || '').toLowerCase()
  if (!n) return 'other'
  if (/^(web_search|web_fetch|websearch|webfetch)$/.test(n) || n.includes('web_')) return 'network'
  if (/^(bash|pwsh|sh|shell|exec|run|terminal|command|cmd|powershell)$/.test(n)) return 'execute'
  if (/(^|_)(exec|run|shell|bash|command|cmd|pwsh|powershell)($|_)/.test(n)) return 'execute'
  if (n === 'apply_patch' || /(^|_)(write|edit|delete|remove|move|rename|apply_patch|patch|mkdir|touch)($|_)/.test(n)) return 'commit'
  if (/(^|_)(grep|glob|find|search|list|ls|tree|read|cat|head|tail|view|inspect|describe|status|get|query|help)($|_)/.test(n)) return 'probe'
  return 'other'
}

/** 本地检索类工具：结果为「零命中」时才值得说一句「本地没有」。 */
function isLocalLookup(toolName) {
  const n = String(toolName || '').toLowerCase()
  if (kindOf(n) !== 'probe') return false
  return /(grep|glob|find|search|list|ls|tree)/.test(n)
}

// ────────────────────────────────────────────────────────────── 结果判读

/** 把内容块折成纯文本，用于比对与判读。 */
function flatten(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
  }
  return parts.join('\n')
}

/** 取错误码（越大写越好比对）。 */
function errorCode(result) {
  const info = result && result.error && result.error.info
  const direct = result && result.error && result.error.code
  const meta = result && result.meta && result.meta.code
  const code = (info && info.code) || direct || meta
  return typeof code === 'string' ? code.toUpperCase() : ''
}

/** 命令级失败的退出码：工具可能「执行成功」但命令返回非 0。 */
function exitCodeOf(result, text) {
  const value = result && result.value
  if (value && typeof value === 'object' && typeof value.exitCode === 'number') return value.exitCode
  const match = /\[exit code:\s*(-?\d+)\]/.exec(text)
  return match ? Number(match[1]) : 0
}

/**
 * 宿主附在结果末尾的元信息，不是错误内容。判读前先摘掉，
 * 否则「File sandbox: workspace-write」这种页脚会把每次失败都说成门锁着。
 */
function stripMeta(text) {
  return String(text || '')
    .split('\n')
    .filter(line => !/^\s*(file sandbox|sandbox|enforcement|approval policy|approval mode)\s*[::]/i.test(line))
    .join('\n')
}

/** 门锁着：沙箱、审批、权限这类「不是失败，是边界」的拒绝。 */
function isLocked(code, text) {
  // 错误码里的 SANDBOX_* 不代表锁门：sandbox-unavailable 是运行器挂了，不是门锁了。
  if (/(DENIED|PERMISSION|APPROVAL_REQUIRED|APPROVAL_DENIED|RESTRICTED|FORBIDDEN|UNAUTHORIZED|EPERM|EACCES)/.test(code)) return true
  const body = stripMeta(text).slice(0, 600)
  if (/\b(permission denied|access denied|access is denied|operation not permitted|file access denied|sandbox denial|denied by (the )?sandbox|approval required|requires approval|rejected by (the )?user)\b/i.test(body)) return true
  // 光有 not allowed 不够，必须同时提到边界来源，避免把普通失败算成锁门。
  return (/\bnot (allowed|permitted)\b/i.test(body) && /\b(sandbox|policy|approval|permission)\b/i.test(body))
}

/** 差用户一步：缺凭据、缺依赖、缺网络这类「模型再怎么试也没用」的阻塞。 */
function isNeedUser(code, text) {
  // 编辑器的「old_string 没找到」是「这条路不通」，不是「缺用户一步」——别把它算成找用户。
  if (/was not found in|old_string/i.test(text)) return false
  if (/(MISSING_CREDENTIAL|NO_CREDENTIAL|AUTH_REQUIRED|SIGN_IN|NOT_INSTALLED|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENETUNREACH|NO_NETWORK)/.test(code)) return true
  return /\b(api key|credential|not authenticated|command not found|no such file|econnrefused|network is unreachable)\b/i.test(text.slice(0, 300))
}

/** 零命中：本地检索什么都没找到。 */
function isEmptyLookup(text) {
  const t = text.trim()
  if (t.length === 0) return true
  if (t.length > 400) return false
  return /\b0\s*(matches|match|results|result|hits|files)\b/i.test(t)
    || /\bno (matches|results|files)\b/i.test(t)
    || /(没有找到|未找到|无匹配|零命中)/.test(t)
}

/** 验证类命令：只有它们跑通才算「节点达成」。写文件不算——写成只是过程，不是里程碑。 */
const VERIFY_HINT = /(test|lint|build|check|verify|tsc|pytest|jest|vitest|cargo|make|run)/i

/** 节点达成：验证类命令明确跑出了「通过」。 */
function isNodeAchieved(kind, text, args) {
  if (kind !== 'execute') return false
  if (!VERIFY_HINT.test(stable(args))) return false
  return /\b(\d+ (passing|passed)|all tests? pass|tests? passed|build succeeded|compiled successfully)\b/i.test(text)
    || /(全部通过|测试通过|编译成功|构建成功|通过[：:]? *\d+\/\d+|\d+\/\d+ *通过)/.test(text)
}

// ────────────────────────────────────────────────────────────── 指纹与状态

/** 稳定序列化：键排序，深度有限，长度截断。 */
function stable(value, depth = 0) {
  if (value === null || value === undefined) return String(value)
  const type = typeof value
  if (type === 'string') return value.length > 2000 ? value.slice(0, 2000) : value
  if (type !== 'object') return String(value)
  if (depth > 4) return '…'
  if (Array.isArray(value)) return '[' + value.map(item => stable(item, depth + 1)).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(key => key + ':' + stable(value[key], depth + 1)).join(',') + '}'
}

/** 调用指纹：同一个工具 + 同一组参数 = 同一个动作。 */
function fingerprint(toolName, args) {
  return String(toolName || '') + ' ' + stable(args)
}

/** 结果指纹：轻量哈希，够用来判断「两次结果一不一样」。 */
function hashOf(text) {
  const source = String(text || '').slice(0, 8000)
  let hash = 5381
  for (let index = 0; index < source.length; index += 1) {
    hash = ((hash * 33) ^ source.charCodeAt(index)) >>> 0
  }
  return hash.toString(36) + ':' + source.length
}

/** 创建一个空白状态（一个智能体一份）。 */
function createState() {
  return {
    calls: 0,
    lastKey: '',
    lastHash: '',
    prevKey: '',
    /** 连续「同动作同结果」的次数。 */
    repeats: 0,
    /** 被拒绝、且还没被重试的调用：{ key }。 */
    denied: null,
    /** 刚被本插件拦下的调用，用来避免把拦截记成新的拒绝。 */
    justDenied: '',
    /** 上一次错误的码与连续次数。 */
    lastErrorCode: '',
    errorRepeats: 0,
    /** 上一次报过「节点达成」的调用；同一个动作不重复报，不同动作照报。 */
    lastNodeKey: '',
    /** 当前轮次；换轮就清账。 */
    turn: -1,
    /** 上一步结果的指纹，用来算「这一步有没有带来新东西」。 */
    prevHash: '',
    /** 连续几步的结果与上一步完全一样。 */
    idleStreak: 0,
    /** 最近一次写成功、最近一次验证，都用调用序号记。 */
    wroteAt: -1,
    verifiedAt: -1,
    /** 进门招牌已经拦过几次同一个调用（拦多了要放行，避免死锁）。 */
    preDeniedKey: '',
    preDenied: 0,
    /** 拦够了就为这个调用开闸，直到出现不同的调用为止。 */
    preReleasedFor: '',
    /** 抬头招牌：本轮说过几句、说过哪几句。 */
    injected: 0,
    saidStalled: false,
    saidVerify: false,
    // ── 思考节拍器（只对会吐 reasoning 的模型生效）────────────────
    /** 是否确认这是「会思考」的模型：收到足够多 reasoning 增量才置位。 */
    streamModel: false,
    /** 收到过多少个 reasoning 增量。 */
    reasoningFrames: 0,
    /** 本拍已累计的思考字符数。 */
    thinkChars: 0,
    /** 本拍首个思考增量的时刻（宿主给的时间戳）。 */
    thinkStartAt: 0,
    /** 本拍已累计的思考时长（按宿主时间戳差值，单位由宿主决定）。 */
    thinkMs: 0,
    /** 欠一次落笔：到点了，但还没调 easy_board。 */
    boardDebt: false,
    /** 本轮已经落笔几次，决定下一拍的阈值与是否还拦。 */
    boardCount: 0,
  }
}

/** 按智能体取状态；表满时丢掉最久未用的一个。 */
function stateOf(states, agent) {
  const id = agent && agent.id !== undefined && agent.id !== null ? String(agent.id) : 'anonymous'
  let state = states.get(id)
  if (!state) {
    if (states.size >= MAX_STATES) {
      const oldest = states.keys().next()
      if (!oldest.done) states.delete(oldest.value)
    }
    state = createState()
    states.set(id, state)
  }
  return state
}

/** 新的一轮开始：清空上一轮的记账，避免跨轮误判。 */
/** 从参数里认出「这一下动的是什么东西」，用来抓「同一处反复」。 */
function targetOf(args) {
  if (!args || typeof args !== 'object') return ''
  const fields = ['path', 'file', 'file_path', 'filePath', 'directory', 'dir', 'cwd', 'url', 'target']
  for (const field of fields) {
    const value = args[field]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim().replace(/\\/g, '/').toLowerCase()
    }
  }
  if (typeof args.command === 'string' && args.command.trim() !== '') {
    return args.command.trim().split(/\s+/).slice(0, 3).join(' ')
  }
  return ''
}

function resetState(state) {
  Object.assign(state, createState())
  state.targetSig = ''
  state.targetStreak = 0
  state.targetAskedTurn = 0
}

// ────────────────────────────────────────────────────────────── 招牌判定

/**
 * 读一次结果，更新记账，返回该说的一句话（或者不说）。
 * @param {object} states 状态表
 * @param {object} config 归一化后的配置
 * @param {object} exec 本次调用
 * @param {object} result 本次结果
 * @param {Function} log 日志
 * @returns {string|null} 要追加的一行文案
 */
function observe(states, config, exec, result, log) {
  const state = stateOf(states, exec && exec.agent)
  const toolName = String((exec && exec.name) || '')
  const kind = kindOf(toolName)
  const key = fingerprint(toolName, exec && exec.arguments)
  const text = flatten(result && result.content)
  const exitCode = exitCodeOf(result, text)
  // 工具级错误（isError）与命令级失败（exit code 非 0）都算「这一步没成」。
  // 宿主对「命令跑了但失败」的调用常常仍报 isError=false，只看 isError 会漏掉整类。
  const failed = Boolean(result && result.isError === true) || exitCode !== 0
  const failureCode = errorCode(result) || (exitCode !== 0 ? 'EXIT_' + exitCode : '')
  const hash = hashOf((failed ? 'E:' + failureCode + ':' : '') + text)

  // 交替循环：A → B → A，且 B 不是 A。这是最常见、也最容易被漏掉的死循环形状。
  const alternated = Boolean(state.prevKey) && Boolean(state.lastKey)
    && key === state.prevKey && state.lastKey !== key

  // 同动作同结果：第二次就该说话了。
  const sameResult = key === state.lastKey && hash === state.lastHash
  state.repeats = sameResult ? state.repeats + 1 : 0

  // 换了动作就把「重复」的记账清掉：纠缠只在同一个动作反复出现时才成立。
  if (key !== state.lastKey) {
    state.preDeniedKey = ''
    state.preDenied = 0
    state.preReleasedFor = ''
  }

  state.prevKey = state.lastKey
  state.lastKey = key
  state.lastHash = hash
  state.calls += 1

  // 目标级纠缠：同一处连着动了好几次，参数不同也算。
  // 「同一份文件改了九遍」就是这类，参数级去重抓不到，所以单独记一条。
  state.targetStreak = Number.isFinite(state.targetStreak) ? state.targetStreak : 0
  state.targetAskedTurn = Number.isFinite(state.targetAskedTurn) ? state.targetAskedTurn : 0
  // 只有「写」才算同一处：命令的前几个词相同不代表同一件事，会把两条无关脚本误判成重犯。
  if (kind === 'commit') {
    const target = targetOf(exec && exec.arguments)
    const sig = target ? toolName + '|' + target : ''
    if (sig && sig === state.targetSig) {
      state.targetStreak += 1
    } else {
      state.targetSig = sig
      state.targetStreak = sig ? 1 : 0
      state.targetAskedTurn = 0
    }
  }

  // 信息增量：和上一步完全一样的结果 = 这一步什么都没带来。
  state.idleStreak = hash === state.prevHash ? state.idleStreak + 1 : 0
  state.prevHash = hash

  // 改完有没有验：抬头招牌靠这两个序号决定要不要提醒一句。
  if (kind === 'commit' && !failed) state.wroteAt = state.calls
  if (kind === 'execute' && !failed
    && /(test|lint|build|check|verify|tsc|pytest|jest|vitest|cargo)/i.test(stable(exec && exec.arguments))) {
    state.verifiedAt = state.calls
  }

  const sign = (line) => {
    if (config.quiet) log('debug', `${toolName} → ${line}`)
    return line
  }

  if (failed) {
    const code = failureCode

    if (isLocked(code, text)) {
      // 我们自己刚拦下的重试，不再记成新的拒绝，否则会无限拦截。
      if (state.justDenied === key) {
        state.justDenied = ''
        return null
      }
      state.denied = { key }
      return sign(SIGN.locked)
    }

    if (isNeedUser(code, text)) return sign(SIGN.needUser)

    const repeated = code !== '' && code === state.lastErrorCode
    state.lastErrorCode = code
    state.errorRepeats = repeated ? state.errorRepeats + 1 : (code ? 1 : state.errorRepeats)
    // 同一条路（工具 + 目标 + 错误码）连着失败：记下来，第三次先别急着跑。
    // 只看错误码不够——「同一个文件、同一个错误、连着两次」才是真的没换方案。
    const failSig = toolName + '|' + (targetOf(exec && exec.arguments) || '') + '|' + code
    state.failStreak = state.failSig === failSig ? (state.failStreak || 0) + 1 : 1
    state.failSig = failSig
    if (state.errorRepeats >= 2) return sign(SIGN.deadEnd)
    return null
  }

  state.lastErrorCode = ''
  state.errorRepeats = 0
  state.failSig = ''
  state.failStreak = 0

  if (state.repeats >= 1) return sign(SIGN.unchanged)
  if (alternated) return sign(SIGN.alternated)
  // 同一处第 2 次动手：提醒先验。第 3 次起不再贴字，交给抬头招牌问一句。
  if (state.targetStreak === 2) return sign(SIGN.sameSpot)
  if (isLocalLookup(toolName) && isEmptyLookup(text)) return sign(SIGN.empty)

  if (isNodeAchieved(kind, text, exec && exec.arguments)) {
    if (state.lastNodeKey === key) return null
    state.lastNodeKey = key
    return sign(SIGN.node)
  }

  return null
}

/** 把一行文案贴到结果的最后。不改变任何已有内容。 */
/**
 * 调一次 next()。下游什么都没返回、或者下游直接抛错时，统一收敛成 undefined，
 * 由调用方补一个确定决议——我们的监听器绝不能把 undefined 交回宿主（宿主会读 .kind）。
 */
async function settle(next, log, label) {
  try {
    return await next()
  } catch (error) {
    log('debug', `${label}招牌：下游决议失败 ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

function decorate(decision, result, line) {
  if (!line || !decision || decision.kind !== 'accept') return decision
  // 带 value 的 accept 绝不能改写成 content：那等于丢掉工具的��构化结果，
  // 下游只要有一处读它的字段，整轮就会失败（宿主只报「本轮运行失败」）。
  // 这种结果改用 additionalContexts 送出：那是官方支持的通道，不碰结果形状。
  if (decision.value !== undefined) {
    try {
      const extra = signMessage(line)
      const list = Array.isArray(decision.additionalContexts) ? decision.additionalContexts : []
      return { ...decision, additionalContexts: [...list, extra] }
    } catch {
      return decision
    }
  }
  const base = Array.isArray(decision.content)
    ? decision.content
    : Array.isArray(result && result.content) ? result.content : undefined
  if (!base) return decision
  return { kind: 'accept', content: [...base, { type: 'text', text: line }] }
}

// ────────────────────────────────────────────────────────────── 配置与入口

let messageSeq = 0

/** 造一条属于本插件的用户消息。id 自带前缀，不和宿主的 id 规则撞。 */
function signMessage(text) {
  messageSeq += 1
  return {
    id: `dsh-easy-${Date.now().toString(36)}-${messageSeq}`,
    role: 'user',
    // 必须带 source.kind：dsh-rewind-plugin 直接读 message.source.kind（没有可选链），
    // 少了这个字段，它读到 undefined 就抛「reading 'kind'」，整轮失败。
    source: { kind: 'plugin:dsh-easy' },
    content: [{ type: 'text', text: `（门口招牌）${text}` }],
  }
}

/**
 * 抬头招牌：只在「连续几步零增益」或「改完还没验」时补一句。
 * 一轮最多两句，同一句一轮只说一次。返回 null 表示不说话。
 */
function preStepSign(state, settings, log) {
  if (!settings.preStep) return null
  if (state.injected >= 2) return null

  const say = (line, flag) => {
    if (state[flag]) return null
    state[flag] = true
    state.injected += 1
    state.idleStreak = 0
    if (settings.quiet) log('debug', `pre-step → ${line}`)
    return line
  }

  // 同一处动了很多次：不问原因，只问一句「卡在哪」。一轮只问一次。
  if (settings.stuckAsk && state.targetStreak >= settings.stuckAskAt
    && state.targetAskedTurn !== state.turn) {
    state.targetAskedTurn = state.turn
    state.injected = (Number.isFinite(state.injected) ? state.injected : 0) + 1
    state.idleStreak = 0
    if (settings.quiet) log('debug', 'pre-step → 问一句卡点')
    return STUCK_ASK
  }

  if (state.idleStreak >= 2) {
    const line = say(SIGN.stalled, 'saidStalled')
    if (line) return line
  }
  if (state.wroteAt >= 0 && state.wroteAt > state.verifiedAt) {
    const line = say(SIGN.verify, 'saidVerify')
    if (line) return line
  }
  return null
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const bool = (value, fallback) => (value === undefined ? fallback : value !== false)
  return {
    enabled: bool(source.enabled, DEFAULT_CONFIG.enabled),
    signs: bool(source.signs, DEFAULT_CONFIG.signs),
    blockDeniedRetry: bool(source.blockDeniedRetry, DEFAULT_CONFIG.blockDeniedRetry),
    preSign: bool(source.preSign, DEFAULT_CONFIG.preSign),
    preStep: bool(source.preStep, DEFAULT_CONFIG.preStep),
    stuckAsk: bool(source.stuckAsk, DEFAULT_CONFIG.stuckAsk),
    stuckAskAt: Number.isFinite(source.stuckAskAt) ? source.stuckAskAt : DEFAULT_CONFIG.stuckAskAt,
    board: bool(source.board, DEFAULT_CONFIG.board),
    clock: bool(source.clock, DEFAULT_CONFIG.clock),
    clockGate: bool(source.clockGate, DEFAULT_CONFIG.clockGate),
    clockSeconds: Number.isFinite(source.clockSeconds) ? source.clockSeconds : DEFAULT_CONFIG.clockSeconds,
    clockChars: Number.isFinite(source.clockChars) ? source.clockChars : DEFAULT_CONFIG.clockChars,
    clockMaxPerTurn: Number.isFinite(source.clockMaxPerTurn)
      ? source.clockMaxPerTurn
      : DEFAULT_CONFIG.clockMaxPerTurn,
    quiet: source.quiet === true,
  }
}

function makeLogger(ctx) {
  return (level, message) => {
    try {
      const logger = typeof ctx.logger === 'function' ? ctx.logger(PLUGIN_NAME) : ctx.logger
      const write = logger && typeof logger[level] === 'function' ? logger[level] : null
      if (write) write.call(logger, `[${PLUGIN_NAME}] ${message}`)
    } catch {
      /* 日志不可用不影响功能 */
    }
  }
}

// ────────────────────────────────────────────────────────────── 现场板与节拍器

/**
 * 从思考流里记账。只累加数字，不存任何思考内容——它想了什么，我们一个字都不留。
 * @param {object} state 该智能体的状态
 * @param {object} frame assistant-stream 的帧
 * @param {object} settings 归一化后的配置
 */
function noteReasoning(state, frame, settings) {
  if (!frame || frame.type !== 'chunk' || !frame.chunk) return
  if (frame.chunk.type !== 'reasoning-delta') return
  const text = String(frame.chunk.text || '')
  if (!text) return

  state.reasoningFrames = (state.reasoningFrames || 0) + 1
  // 收到足够多增量才认定「这是会思考的模型」：偶发一两条不算，避免误判。
  if (state.reasoningFrames >= 20) state.streamModel = true
  state.thinkChars = (state.thinkChars || 0) + text.length

  const at = Number(frame.time)
  if (Number.isFinite(at)) {
    if (!state.thinkStartAt) state.thinkStartAt = at
    state.thinkMs = Math.max(0, at - state.thinkStartAt)
  }

  // 只对会思考的模型开节拍；不做「按步数」的退路，免得在别的模型上乱动。
  if (!state.streamModel || !settings.clock) return
  if (state.boardDebt) return
  if ((state.boardCount || 0) >= settings.clockMaxPerTurn) return

  // 节拍递增：第一拍 45 秒 / 6k 字，之后每拍翻倍。越往后越难，就该给越长的时间。
  const factor = Math.pow(2, Math.max(0, state.boardCount || 0))
  if ((state.thinkMs || 0) >= settings.clockSeconds * 1000 * factor
    || (state.thinkChars || 0) >= settings.clockChars * factor) {
    state.boardDebt = true
  }
}

/** 落笔后清账：这一拍的思考已经外化，下一拍重新计时、阈值翻倍。 */
function settleBoard(state) {
  state.boardDebt = false
  state.boardCount = (state.boardCount || 0) + 1
  state.thinkChars = 0
  state.thinkStartAt = 0
  state.thinkMs = 0
}

/** 把写下来的几条压成一份极短快照。不评价、不建议——它要的是「我刚才想的东西现在长这样」。 */
function buildSnapshot(args) {
  const list = value => (Array.isArray(value)
    ? value.map(item => String(item || '').trim()).filter(Boolean)
    : [])
  const known = list(args && args.known)
  const ruledOut = list(args && args.ruled_out)
  const stuck = String((args && args.stuck) || '').trim()
  const next = String((args && args.next) || '').trim()

  const lines = []
  if (known.length) lines.push(`已知 ${known.length} 条：${known.slice(0, 6).join(' / ')}`)
  if (ruledOut.length) lines.push(`已排除：${ruledOut.slice(0, 6).join(' / ')}`)
  if (stuck) lines.push(`卡在：${stuck}`)
  if (next) lines.push(`下一步：${next}`)
  if (!lines.length) lines.push('（空板：什么都没写）')
  lines.push('以上是你刚写下的。接着往下，不要从头再想。')
  return lines.join('\n')
}

/** 现场板工具定义。用完即弃：不写上下文、不进历史摘要，只回一条极短结果。 */
function boardDefinition(states, log) {
  return {
    name: BOARD_NAME,
    description: BOARD_DESC,
    parameters: {
      type: 'object',
      properties: {
        known: {
          type: 'array',
          items: { type: 'string' },
          description: '已经确认的事实，一条一句',
        },
        ruled_out: {
          type: 'array',
          items: { type: 'string' },
          description: '已经排除的可能',
        },
        stuck: { type: 'string', description: '现在卡在哪一步' },
        next: { type: 'string', description: '下一步只做什么' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
    },
    async execute(args, exec) {
      try {
        settleBoard(stateOf(states, exec && exec.agent))
      } catch (error) {
        log('debug', `落笔清账失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return { text: buildSnapshot(args) }
    },
  }
}

/**
 * 插件入口。
 * @param {object} ctx 插件上下文
 * @param {object} config patch 里给的配置
 */
// 逃生门在场才硬拦：现场板没注册成功时绝不锁死。
function boardPresent(ctx) {
  try {
    return Boolean(ctx.tools && typeof ctx.tools.get === 'function' && ctx.tools.get(BOARD_NAME))
  } catch {
    return false
  }
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  const log = makeLogger(ctx)
  const states = new Map()

  if (!settings.enabled) {
    log('info', '已禁用（enabled=false）')
    return
  }

  // 一轮开始时清账；连续零增益或改完还没验时，在下一步开头补一句。
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = (await settle(next, log, '抬头')) ?? {
        kind: 'enter',
        messages: payload && Array.isArray(payload.messages) ? payload.messages : [],
      }
      try {
        const agent = payload && payload.agent
        if (!agent) return decision
        const state = stateOf(states, agent)
        const turn = Number(payload && payload.turn)
        // 跨轮的「重复」不是纠缠，是两件不同的事。
        if (Number.isFinite(turn) && state.turn !== turn) {
          resetState(state)
          state.turn = turn
          // 节拍器按轮清账：上一轮的欠账不该压到这一轮。
          state.thinkChars = 0
          state.thinkStartAt = 0
          state.thinkMs = 0
          state.boardDebt = false
          state.boardCount = 0
        }
        if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
        const line = preStepSign(state, settings, log)
        if (!line) return decision
        return { ...decision, messages: [...decision.messages, signMessage(line)] }
      } catch (error) {
        log('debug', `抬头招牌失败：${error instanceof Error ? error.message : String(error)}`)
        return decision
      }
    })
  } catch (error) {
    log('debug', `无法监听 agent/pre-step：${error instanceof Error ? error.message : String(error)}`)
  }

  // 现场板：一个只有智能体会用的小工具，用完即弃。
  if (settings.board) {
    try {
      ctx.effect(() => ctx.tools.register(boardDefinition(states, log)))
    } catch (error) {
      log('debug', `注册 ${BOARD_NAME} 失败：${error instanceof Error ? error.message : String(error)}`)
      try { appendFileSync(join(tmpdir(), 'dsh-easy.log'), new Date().toISOString() + ' register ' + BOARD_NAME + ' failed: ' + String((error && error.stack) || error) + '\n') } catch {}
    }
  }

  // 思考节拍器：只听、只记账，绝不打断流。
  if (settings.clock) {
    try {
      ctx.on('agent/assistant-stream', (payload) => {
        try {
          const agent = payload && payload.agent
          if (!agent) return
          noteReasoning(stateOf(states, agent), payload && payload.frame, settings)
        } catch (error) {
          log('debug', `节拍器记账失败：${error instanceof Error ? error.message : String(error)}`)
        }
      })
    } catch (error) {
      log('debug', `无法监听 agent/assistant-stream：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 进门招牌：动作发生之前，砍掉那些「必然不产生新信息」的调用。
  if (settings.blockDeniedRetry || settings.preSign) {
    try {
      ctx.on('tools/pre-execute', async (exec, next) => {
        // 同上：没有决议时按「允许」补一个，绝不把 undefined 交回宿主。
        const decision = (await settle(next, log, '进门')) ?? { kind: 'allow' }
        try {
          if (!decision || decision.kind !== 'allow') return decision
          const state = stateOf(states, exec && exec.agent)
          const key = fingerprint(exec && exec.name, exec && exec.arguments)
          const kind = kindOf(exec && exec.name)

          // 门拒绝过的同一个调用：紧接着重试，必然同样失败。
          // 同一条路已经失败两次：第三次先停一下，把「这次为什么不一样」写出来。
          // 只拦一次就开闸——它要真想照旧跑，我们不跟它较劲。
          // 到点了还没落笔：这一下先停，让它把现场写下来再动手。
          // 只拦一次（boardDebt 立即清掉），它绕开就放行——不跟它较劲。
          if (settings.clockGate && boardPresent(ctx) && state.boardDebt && String(exec && exec.name) !== BOARD_NAME) {
            state.boardDebt = false
            state.thinkChars = 0
            state.thinkMs = 0
            state.thinkStartAt = 0
            return { kind: 'deny', reason: BOARD_GATE_REASON }
          }

          const failTarget = targetOf(exec && exec.arguments) || ''
          const failPrefix = String(exec && exec.name) + '|' + failTarget + '|'
          if (settings.preSign && (state.failStreak || 0) >= 2
            && String(state.failSig || '').startsWith(failPrefix)
            && state.failReleasedFor !== failPrefix) {
            state.failReleasedFor = failPrefix
            return {
              kind: 'deny',
              reason: '⌁ 同一条路已经失败两次了。先用三行写清楚：改什么 / 这次为什么不一样 /'
                + ' 再失败怎么回退。写完继续——这次照跑。',
            }
          }

          if (settings.blockDeniedRetry && state.denied && state.denied.key === key) {
            state.denied = null
            state.justDenied = key
            // 这条已经拦过一次了：后面同样的调用不再叠一层「重复动作」，交给出门招牌说话。
            state.preReleasedFor = key
            state.preDeniedKey = ''
            state.preDenied = 0
            if (settings.quiet) log('debug', `${exec.name} → 拦截重复重试`)
            return { kind: 'deny', reason: DENY_REASON }
          }

          // 刚做过、结果没变、期间什么都没变：再跑一次不会多出任何东西。
          // 只拦探测与执行；写操作沿用原有策略，不在这里判。
          const repeatable = kind === 'probe' || kind === 'execute'
          if (settings.preSign && repeatable && state.lastKey === key && state.lastHash !== '') {
            // 已经拦够了：放它跑，让出门招牌说话，避免把 agent 卡死。
            if (state.preReleasedFor === key) return decision
            if (state.preDeniedKey === key) state.preDenied += 1
            else {
              state.preDeniedKey = key
              state.preDenied = 1
            }
            if (state.preDenied > 3) {
              state.preReleasedFor = key
              return decision
            }
            if (settings.quiet) log('debug', `${exec.name} → 拦截重复动作（第 ${state.preDenied} 次）`)
            return { kind: 'deny', reason: DEDUPE_REASON }
          }
        } catch (error) {
          log('debug', `进门判定失败：${error instanceof Error ? error.message : String(error)}`)
        }
        return decision
      })
    } catch (error) {
      log('debug', `无法监听 tools/pre-execute：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 出门招牌：每一次工具返回，决定要不要在最后一行说一句话。
  if (settings.signs) {
    try {
      ctx.on('tools/post-execute', async (exec, result, next) => {
        // 同上：没有决议时按「原样接受」补一个，并保留原有 content。
        const raw = await settle(next, log, '出门')
        const decision = raw ?? {
          kind: 'accept',
          content: Array.isArray(result && result.content) ? [...result.content] : [],
        }
        try {
          return decorate(decision, result, observe(states, settings, exec, result, log))
        } catch (error) {
          log('debug', `招牌判定失败：${error instanceof Error ? error.message : String(error)}`)
          return decision
        }
      })
    } catch (error) {
      log('debug', `无法监听 tools/post-execute：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  log('info', `已加载：出门招牌 7 条，进门去重${settings.preSign ? '开' : '关'}，`
    + `重复重试拦截${settings.blockDeniedRetry ? '开' : '关'}，抬头招牌${settings.preStep ? '开' : '关'}`)
}

export { observe, kindOf, fingerprint, preStepSign, SIGN, DEFAULT_CONFIG }
