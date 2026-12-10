/**
 * dsh-easy 行为自测：不启动 DSH，用最小的假 ctx 把真实的监听器跑一遍。
 * 断言的是「模型最终看到的那条结果的最后一行」，而不是内部变量。
 *
 *   node test/harness.mjs
 */

import { apply } from '../index.js'

// ────────────────────────────────────────────────── 假 ctx（只实现用到的面）

function makeCtx() {
  const listeners = new Map()
  const logs = []
  return {
    logs,
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    logger() {
      return {
        info: message => logs.push(['info', message]),
        debug: message => logs.push(['debug', message]),
        warn: message => logs.push(['warn', message]),
        error: message => logs.push(['error', message]),
      }
    },
    tools: {
      registered: [],
      register(definition) {
        this.registered.push(definition)
        return () => {}
      },
      get(name) {
        return this.registered.find(item => item.name === name)
      },
    },
    effect(fn) {
      try {
        return fn()
      } catch {
        return undefined
      }
    },
    /** emit 型事件：按注册顺序通知，返回值没人看。 */
    emit(event, payload) {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
    /** 按注册顺序跑一次 waterfall，terminal 是「没人再改」时的默认决议。 */
    async waterfall(event, args, terminal) {
      const list = [...(listeners.get(event) ?? [])]
      let index = 0
      const next = async () => {
        const listener = list[index]
        index += 1
        if (!listener) return terminal()
        return listener(...args, next)
      }
      return next()
    },
  }
}

// ────────────────────────────────────────────────── 造一次工具调用/结果

let callCounter = 0
function call(ctx, name, args, result, agentId = 's1') {
  const exec = { name, arguments: args, agent: { id: agentId }, callId: 'c' + (callCounter += 1) }
  return ctx.waterfall('tools/post-execute', [exec, result], () => ({ kind: 'accept' }))
}

function ok(text, value) {
  return { isError: false, content: [{ type: 'text', text }], value }
}

function fail(code, message) {
  return { isError: true, error: { message, info: { name: 'ToolError', code } }, content: [{ type: 'text', text: message }] }
}

/** 取出决议里的纯文本（模型看到的内容）。 */
function textOf(decision) {
  if (!decision || !Array.isArray(decision.content)) return ''
  return decision.content.map(block => (block && block.type === 'text' ? block.text : '')).join('\n')
}

/** 除最后一行外，原有内容必须原样保留。 */
function keptOriginal(decision, original) {
  if (!decision || !Array.isArray(decision.content)) return false
  if (!original) return decision.content.length === 0
  return decision.content[0] === original
}

// ────────────────────────────────────────────────── 断言

const results = []
function check(label, pass, detail) {
  results.push({ label, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
}

async function main() {
  // ① 同动作同结果：第二次起说话
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const read = () => ({ path: 'a.js' })
    const first = await call(ctx, 'read', read(), ok('line1'))
    const second = await call(ctx, 'read', read(), ok('line1'))
    check('① 同结果第一次不出声', !textOf(first).includes('⌁'), textOf(first) || '(空)')
    check('① 同结果第二次说「结果没变」', textOf(second).includes('结果没变'), textOf(second))
    check('① 原有内容原样保留', keptOriginal(second, second.content?.[0]), '')
  }

  // ② 交替循环 A → B → A
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const a = { file: 'a.js' }
    const b = { file: 'b.js' }
    await call(ctx, 'read', a, ok('A1'))
    await call(ctx, 'read', b, ok('B1'))
    const third = await call(ctx, 'read', a, ok('A2'))
    check('② 交替第三次说「两条路」', textOf(third).includes('两条路'), textOf(third))
  }

  // ③ 门锁着 → 紧接着重试被拦下一次
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const args = { path: 'C:/Windows/x.txt' }
    const first = await call(ctx, 'read', args, fail('PATH_RESTRICTED', 'denied by sandbox'))
    check('③ 拒绝时说「门锁着」', textOf(first).includes('门锁着'), textOf(first))

    const pre = await ctx.waterfall('tools/pre-execute', [{ name: 'read', arguments: args, agent: { id: 's1' } }], () => ({ kind: 'allow' }))
    check('③ 紧接着重试被拦下', pre.kind === 'deny', JSON.stringify(pre))

    // 拦截本身也会产生一次结果，不能把它记成新的拒绝
    const afterDeny = await call(ctx, 'read', args, fail('PATH_RESTRICTED', 'denied by sandbox'))
    const pre2 = await ctx.waterfall('tools/pre-execute', [{ name: 'read', arguments: args, agent: { id: 's1' } }], () => ({ kind: 'allow' }))
    check('③ 拦截不会被记成新拒绝（不会无限拦）', pre2.kind === 'allow', JSON.stringify(pre2))

    // 换一条路：读工作区内的文件，照常放行
    const other = await ctx.waterfall('tools/pre-execute', [{ name: 'read', arguments: { path: 'b.js' }, agent: { id: 's1' } }], () => ({ kind: 'allow' }))
    check('③ 换条路照常放行', other.kind === 'allow', JSON.stringify(other))
    void afterDeny
  }

  // ④ 本地没有：检索零命中
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const miss = await call(ctx, 'ops_grep', { pattern: 'zzz' }, ok('0 matches in 0 files'))
    check('④ 零命中说「本地没有」', textOf(miss).includes('本地没有'), textOf(miss))
  }

  // ⑤ 节点达成：只有验证类命令跑通才报，写文件不报
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const write = await call(ctx, 'edit', { file: 'a.js' }, ok('patched'))
    check('⑤ 写成功不再报「节点达成」（降噪）', !textOf(write).includes('节点达成'), textOf(write) || '(空)')
    const bash = await call(ctx, 'ops_bash', { command: 'npm test' }, ok('12 passing'))
    check('⑤ 测试通过说「节点达成」', textOf(bash).includes('节点达成'), textOf(bash))
    const quiet = await call(ctx, 'ops_bash', { command: 'ls' }, ok('a.js b.js'))
    check('⑤ 普通命令不出声', !textOf(quiet).includes('⌁'), JSON.stringify(textOf(quiet)))
  }

  // ⑤b 宿主页脚里的 sandbox 不是「门锁着」
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const footer = '\n\nFile sandbox: workspace-write; enforcement: partial'
    const bad = await call(ctx, 'read', { path: 'a.js' }, fail('INVALID_OUTPUT', 'output was not valid json' + footer))
    check('⑤b 页脚带 sandbox 不算门锁着', !textOf(bad).includes('门锁着'), textOf(bad) || '(空)')
    const down = await call(ctx, 'ops_bash', { command: 'x' },
      fail('', 'code run failed (sandbox-unavailable): Node process exited (127)' + footer))
    check('⑤b sandbox-unavailable 不算门锁着', !textOf(down).includes('门锁着'), textOf(down) || '(空)')
  }

  // ⑥ 新的一轮清账
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const args = { path: 'a.js' }
    await call(ctx, 'read', args, ok('same'))
    await ctx.waterfall('agent/pre-step', [{ agent: { id: 's1' }, turn: 2, step: 1 }], () => ({ kind: 'enter', messages: [] }))
    const fresh = await call(ctx, 'read', args, ok('same'))
    check('⑥ 新一轮不继承上一轮的重复', !textOf(fresh).includes('⌁'), textOf(fresh) || '(空)')
  }

  // ⑦ 差用户一步
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const blocked = await call(ctx, 'ops_bash', { command: 'x' }, fail('ENOTFOUND', 'getaddrinfo ENOTFOUND registry.npmjs.org'))
    check('⑦ 缺网络说「差用户一步」', textOf(blocked).includes('差用户一步'), textOf(blocked))
  }

  // ⑧ 同一错误重复：第二次说「这条路不通」
  {
    const ctx = makeCtx()
    apply(ctx, {})
    await call(ctx, 'mssql_query', { sql: 'x' }, fail('SQL_ERROR', 'invalid column'))
    const second = await call(ctx, 'mssql_query', { sql: 'x2' }, fail('SQL_ERROR', 'invalid column again'))
    check('⑧ 同错误第二次说「这条路不通」', textOf(second).includes('这条路不通'), textOf(second))
  }

  // ⑨ 进门招牌：刚做过、结果没变的探测，再跑一次不执行
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const args = { path: 'a.js' }
    const pre = exec => ctx.waterfall('tools/pre-execute', [exec], () => ({ kind: 'allow' }))
    await call(ctx, 'read', args, ok('same'))

    const first = await pre({ name: 'read', arguments: args, agent: { id: 's1' } })
    check('⑨ 重复动作被进门拦下', first.kind === 'deny' && String(first.reason).includes('刚做过'), JSON.stringify(first))

    const second = await pre({ name: 'read', arguments: args, agent: { id: 's1' } })
    const third = await pre({ name: 'read', arguments: args, agent: { id: 's1' } })
    const fourth = await pre({ name: 'read', arguments: args, agent: { id: 's1' } })
    check('⑨ 拦到第三次就开闸（不会死锁）',
      second.kind === 'deny' && third.kind === 'deny' && fourth.kind === 'allow',
      `${second.kind},${third.kind},${fourth.kind}`)

    // 写操作沿用原有策略，进门招牌不判
    await call(ctx, 'edit', { file: 'a.js' }, ok('patched'))
    const write = await pre({ name: 'edit', arguments: { file: 'a.js' }, agent: { id: 's1' } })
    check('⑨ 写操作不进门招牌', write.kind === 'allow', JSON.stringify(write))
  }

  // ⑩ 抬头招牌：连续零增益、改完还没验，在下一步开头补一句
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const step = (turn, messages = []) => ctx.waterfall(
      'agent/pre-step',
      [{ agent: { id: 's1' }, turn, step: 1 }],
      () => ({ kind: 'enter', messages }),
    )

    await step(1)
    const args = { path: 'a.js' }
    await call(ctx, 'read', args, ok('same'))
    await call(ctx, 'read', args, ok('same'))
    await call(ctx, 'read', args, ok('same'))

    const original = { id: 'u1', role: 'user', content: [{ type: 'text', text: '原始指令' }] }
    const decision = await step(1, [original])
    const added = (decision.messages ?? []).slice(1)
    check('⑩ 连续零增益补一句', JSON.stringify(added).includes('没有新东西'), JSON.stringify(added))
    check('⑩ 补的是合法用户消息',
      added.length > 0 && added.every(m => m.role === 'user' && typeof m.id === 'string' && m.id.startsWith('dsh-easy-')),
      JSON.stringify(added.map(m => m.id)))
    check('⑩ 原有消息原样保留', (decision.messages ?? [])[0] === original, '')

    const again = await step(1)
    check('⑩ 同一句话一轮只说一次', (again.messages ?? []).length === 0, JSON.stringify(again.messages))

    // 改完还没验
    const ctx2 = makeCtx()
    apply(ctx2, {})
    const step2 = (turn, messages = []) => ctx2.waterfall(
      'agent/pre-step',
      [{ agent: { id: 's1' }, turn, step: 1 }],
      () => ({ kind: 'enter', messages }),
    )
    await step2(1)
    await call(ctx2, 'edit', { file: 'b.js' }, ok('patched'))
    const before = await step2(1)
    check('⑩ 改完没验就提醒先验', JSON.stringify(before.messages ?? []).includes('最短的验证'), JSON.stringify(before.messages))

    await call(ctx2, 'ops_bash', { command: 'npm test' }, ok('12 passing'))
    const after = await step2(1)
    check('⑩ 验过就不再提', (after.messages ?? []).length === 0, JSON.stringify(after.messages))
  }

  // ⑪ 命令级失败：工具报成功，但 exit code 非 0
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const denied = await call(ctx, 'ops_bash', { command: 'echo x > C:/Windows/y.txt' },
      ok('niu: line 1: Permission denied\n\n[sandbox: file access denied]\n[exit code: 1]'))
    check('⑪ 命令级权限失败也说「门锁着」', textOf(denied).includes('门锁着'), textOf(denied))

    const pre = await ctx.waterfall('tools/pre-execute',
      [{ name: 'ops_bash', arguments: { command: 'echo x > C:/Windows/y.txt' }, agent: { id: 's1' } }],
      () => ({ kind: 'allow' }))
    check('⑪ 命令级拒绝也会拦紧接着的重试', pre.kind === 'deny', JSON.stringify(pre))
  }

  // ⑫ 普通命令失败：第二次说「这条路不通」
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const first = await call(ctx, 'ops_bash', { command: 'a' }, ok('boom\n\n[exit code: 2]'))
    check('⑫ 第一次命令失败不出声', !textOf(first).includes('⌁'), textOf(first) || '(空)')
    const second = await call(ctx, 'ops_bash', { command: 'b' }, ok('boom\n\n[exit code: 2]'))
    check('⑫ 连续命令失败第二次说「这条路不通」', textOf(second).includes('这条路不通'), textOf(second))
  }

  // ⑬ 真实链路里 next() 可能什么都不返回：交回去的必须是确定决议，不能是 undefined
  {
    const ctx = makeCtx()
    apply(ctx, {})

    const post = await ctx.waterfall('tools/post-execute',
      [{ name: 'read', arguments: { path: 'a' }, agent: { id: 's1' } }, ok('hello')],
      () => undefined)
    check('⑬ 出门：next 为空也要交出 accept', post && post.kind === 'accept', JSON.stringify(post))
    check('⑬ 出门：不丢原有内容', textOf(post) === 'hello', textOf(post))

    const pre = await ctx.waterfall('tools/pre-execute',
      [{ name: 'read_file', arguments: { path: 'a' }, agent: { id: 's1' } }],
      () => undefined)
    check('⑬ 进门：next 为空也要交出 allow', pre && pre.kind === 'allow', JSON.stringify(pre))

    const step = await ctx.waterfall('agent/pre-step',
      [{ agent: { id: 's1' }, turn: 1, step: 1 }],
      () => undefined)
    check('⑬ 抬头：next 为空也要交出 enter', step && step.kind === 'enter', JSON.stringify(step))

    const thrown = await ctx.waterfall('agent/pre-step',
      [{ agent: { id: 's1' }, turn: 2, step: 1 }],
      () => { throw new Error('downstream boom') })
    check('⑬ 抬头：下游抛错也不能炸整轮', thrown && thrown.kind === 'enter', JSON.stringify(thrown))
  }

  // ⑭ 同一处反复：参数不同也要被抓到（参数级去重抓不到的那种）
  {
    const ctx = makeCtx()
    apply(ctx, {})
    // 先走一次 pre-step，把本轮账目立起来（真机上每步都会先派发它）。
    await ctx.waterfall('agent/pre-step',
      [{ agent: { id: 's1' }, turn: 1, step: 1 }],
      () => ({ kind: 'enter', messages: [] }))
    await call(ctx, 'edit', { path: 'app.ts', old: 'a' }, ok('patched'))
    const second = await call(ctx, 'edit', { path: 'app.ts', old: 'b' }, ok('patched'))
    check('⑭ 同一处第 2 次说「同一处」', textOf(second).includes('同一处第 2 次'), textOf(second))
    const third = await call(ctx, 'edit', { path: 'app.ts', old: 'c' }, ok('patched'))
    check('⑭ 第 3 次不再贴「同一处」', !textOf(third).includes('同一处'), textOf(third) || '(空)')

    const asked = await ctx.waterfall('agent/pre-step',
      [{ agent: { id: 's1' }, turn: 1, step: 2 }],
      () => ({ kind: 'enter', messages: [] }))
    const said = JSON.stringify(asked.messages ?? [])
    check('⑭ 第 3 次后抬头替用户问一句', said.includes('卡在哪'), said)
    const injected = (asked.messages ?? []).find(m => String(m?.content?.[0]?.text ?? '').includes('卡在哪'))
    check('⑭ 注入的消息必须带 source.kind（否则别的插件会崩）',
      injected?.source?.kind === 'plugin:dsh-easy', JSON.stringify(injected?.source))

    const again = await ctx.waterfall('agent/pre-step',
      [{ agent: { id: 's1' }, turn: 1, step: 3 }],
      () => ({ kind: 'enter', messages: [] }))
    check('⑭ 同一轮只问一次', !JSON.stringify(again.messages ?? []).includes('卡在哪'), JSON.stringify(again.messages))
  }

  // ⑮ 换了目标就不算同一处
  {
    const ctx = makeCtx()
    apply(ctx, {})
    await call(ctx, 'edit', { path: 'a.ts', old: '1' }, ok('patched'))
    const other = await call(ctx, 'edit', { path: 'b.ts', old: '2' }, ok('patched'))
    check('⑮ 换目标不说「同一处」', !textOf(other).includes('同一处'), textOf(other))
  }

  // ⑯ 带 value 的 accept 必须原样交回：改写成 content 会丢掉结构化结果
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const exec = { name: 'ops_bash', arguments: { command: 'npm test' }, agent: { id: 's1' }, callId: 'cv1' }
    const result = ok('12 passing', { kind: 'diff', files: 1 })
    const decision = await ctx.waterfall('tools/post-execute', [exec, result],
      () => ({ kind: 'accept', value: { kind: 'diff', files: 1 } }))
    check('⑯ 带 value 的决议原样交回（不改成 content）',
      decision.value !== undefined && decision.content === undefined,
      JSON.stringify(decision).slice(0, 140))
    check('⑯ 带 value 的反馈走 additionalContexts，不碰 content',
      decision.value !== undefined && decision.content === undefined
        && JSON.stringify(decision.additionalContexts ?? []).includes('节点达成'),
      JSON.stringify(decision).slice(0, 180))
  }

  // ⑰ 同一条路失败两次：第三次先停一下，只拦一次
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const pre = exec => ctx.waterfall('tools/pre-execute', [exec], () => ({ kind: 'allow' }))

    await call(ctx, 'mssql_query', { sql: 'select nope' }, fail('SQL_ERROR', 'invalid column'))
    await call(ctx, 'mssql_query', { sql: 'select nope again' }, fail('SQL_ERROR', 'invalid column again'))

    const gate = await pre({ name: 'mssql_query', arguments: { sql: 'select nope third' }, agent: { id: 's1' } })
    check('⑰ 同一条路失败两次后，第三次被拦下',
      gate.kind === 'deny' && String(gate.reason).includes('失败两次'), JSON.stringify(gate))

    const released = await pre({ name: 'mssql_query', arguments: { sql: 'select nope fourth' }, agent: { id: 's1' } })
    check('⑰ 只拦一次，随后放行（不会死锁）', released.kind === 'allow', JSON.stringify(released))

    const other = await pre({ name: 'ops_bash', arguments: { command: 'npm test' }, agent: { id: 's1' } })
    check('⑰ 换条路不拦', other.kind === 'allow', JSON.stringify(other))

    const ctx2 = makeCtx()
    apply(ctx2, {})
    const pre2 = exec => ctx2.waterfall('tools/pre-execute', [exec], () => ({ kind: 'allow' }))
    await call(ctx2, 'mssql_query', { sql: 'x1' }, fail('SQL_ERROR', 'boom'))
    await call(ctx2, 'mssql_query', { sql: 'x2' }, ok('ok rows'))
    await call(ctx2, 'mssql_query', { sql: 'x3' }, fail('SQL_ERROR', 'boom'))
    const clean = await pre2({ name: 'mssql_query', arguments: { sql: 'x4' }, agent: { id: 's1' } })
    check('⑰ 中间成功一次就重新计数', clean.kind === 'allow', JSON.stringify(clean))
  }

  // ⑱ 思考节拍器：会思考的模型想够了，下一次动手先被拦
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const fire = (count, chars, stepMs) => {
      for (let i = 0; i < count; i += 1) {
        ctx.emit('agent/assistant-stream', {
          agent: { id: 's1' },
          frame: {
            type: 'chunk',
            turn: 1,
            step: 1,
            time: 1000 + i * stepMs,
            chunk: { type: 'reasoning-delta', index: 0, text: 'x'.repeat(chars) },
          },
        })
      }
    }
    // 24 帧 × 300 字 = 7200 字，超过第一拍 6000；时长只有 23 秒，不到 45 秒。
    fire(24, 300, 1000)
    const pre = exec => ctx.waterfall('tools/pre-execute', [exec], () => ({ kind: 'allow' }))
    const gated = await pre({ name: 'read', arguments: { path: 'a.js' }, agent: { id: 's1' } })
    check('⑱ 想够了就拦一次工具调用',
      gated.kind === 'deny' && String(gated.reason).includes('easy_board'), JSON.stringify(gated))

    const bypass = await pre({ name: 'read', arguments: { path: 'b.js' }, agent: { id: 's1' } })
    check('⑱ 只拦一次，绕开就放行', bypass.kind === 'allow', JSON.stringify(bypass))

    const board = ctx.tools.registered.find(item => item.name === 'easy_board')
    check('⑱ 现场板已注册', Boolean(board), JSON.stringify(ctx.tools.registered.map(item => item.name)))
    const value = await board.execute(
      { known: ['users 表没有 phone 列'], stuck: '找不到鉴权在哪' },
      { agent: { id: 's1' } },
    )
    check('⑱ 落笔返回极短快照',
      String(value.text).includes('已知 1 条') && String(value.text).includes('接着往下'), value.text)
  }

  // ⑲ 落笔后清账、阈值翻倍，不会立刻再拦
  {
    const ctx = makeCtx()
    apply(ctx, {})
    const fire = () => {
      for (let i = 0; i < 24; i += 1) {
        ctx.emit('agent/assistant-stream', {
          agent: { id: 's1' },
          frame: { type: 'chunk', time: 1000 + i * 1000, chunk: { type: 'reasoning-delta', index: 0, text: 'x'.repeat(300) } },
        })
      }
    }
    const pre = exec => ctx.waterfall('tools/pre-execute', [exec], () => ({ kind: 'allow' }))
    fire()
    await pre({ name: 'read', arguments: { path: 'a.js' }, agent: { id: 's1' } })
    const board = ctx.tools.registered.find(item => item.name === 'easy_board')
    await board.execute({ known: ['a'] }, { agent: { id: 's1' } })
    fire()
    const after = await pre({ name: 'read', arguments: { path: 'c.js' }, agent: { id: 's1' } })
    check('⑲ 落笔后阈值翻倍，不会立刻再拦', after.kind === 'allow', JSON.stringify(after))
  }

  // ⑳ 不是思考流模型：一条都不拦
  {
    const ctx = makeCtx()
    apply(ctx, {})
    for (let i = 0; i < 10; i += 1) {
      ctx.emit('agent/assistant-stream', {
        agent: { id: 's1' },
        frame: { type: 'chunk', time: 1000 + i * 10000, chunk: { type: 'reasoning-delta', index: 0, text: 'x'.repeat(2000) } },
      })
    }
    const pre = await ctx.waterfall('tools/pre-execute',
      [{ name: 'read', arguments: { path: 'a.js' }, agent: { id: 's1' } }], () => ({ kind: 'allow' }))
    check('⑳ 不是思考流模型就完全不触发', pre.kind === 'allow', JSON.stringify(pre))
  }

  // ㉑ 现场板没注册成功时，闸门绝不硬拦（没有逃生门就不锁死）
  {
    const ctx = makeCtx()
    ctx.tools.register = () => { throw new Error('boom') }
    apply(ctx, {})
    for (let i = 0; i < 24; i += 1) {
      ctx.emit('agent/assistant-stream', { agent: { id: 's1' }, frame: { type: 'chunk', time: 1000 + i * 1000, chunk: { type: 'reasoning-delta', index: 0, text: 'x'.repeat(300) } } })
    }
    const gated = await ctx.waterfall('tools/pre-execute', [{ name: 'read', arguments: { path: 'a.js' }, agent: { id: 's1' } }], () => ({ kind: 'allow' }))
    check('㉑ 现场板不在就不硬拦（无逃生门不锁死）', gated.kind === 'allow', JSON.stringify(gated))
  }

  const failed = results.filter(item => !item.pass)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
