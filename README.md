# dsh-easy-signs · 门口招牌 (Doorway Signs)

> A DSH plugin that puts the "how to act" hint **next to the step the model is taking**, not at the top of a 10k-token system prompt.

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件。把「该怎么行动」从上下文开头的长规则，搬到**模型正在走的那一步旁边**：工具结果末尾、动作发生之前、下一步开头。三处都只在判定成立时才出声，正常探测一个字都不加。

零 npm 依赖 · 不写上下文 · 不改历史 · 不碰压缩与记忆 · 不新增工具 · 不产生审批。

## 安装

```bash
npm i dsh-easy-signs        # 或 pnpm add dsh-easy-signs
```

在 `~/.dsh/profiles/<你的 profile>/package.json` 里加两处：

```jsonc
{
  "dependencies": { "dsh-easy-signs": "^0.5.2" },
  "dsh": { "profile": { "bundles": ["dsh-easy-signs"] } }
}
```

然后**重启 DSH**。Host 插件不会热加载，装完不重启等于没装。

## 它解决什么

系统提示词开头的规则，跑到第几十步时已经在注意力边缘；工具结果的最后一行，是模型**此刻正在读**的那一行。同样是「这条路不通」，写在第 40 步的开头它看不见，写在它刚拿到的那条错误后面它就看得见。

| 位置 | 挂点 | 说什么 | 成本 |
| --- | --- | --- | --- |
| 出门招牌 | `tools/post-execute` | 追加在工具结果最后一行 | 触发时 10–20 字，其余为零 |
| 进门招牌 | `tools/pre-execute` | 动作前砍掉必然零信息的调用 | 只在真重复时触发 |
| 抬头招牌 | `agent/pre-step` | 连续零增益 / 改完没验时，下一步开头补一句 | 一轮最多两句 |

## 七条出门招牌

| 触发 | 招牌 |
| --- | --- |
| 同动作同结果第 2 次 | `⌁ 结果没变。换参数，或跳到下一步。` |
| 交替循环 A→B→A | `⌁ 两条路的结果都拿到了。选一个，往下走。` |
| 本地检索零命中 | `⌁ 本地没有。联网再查一次，或直接问。` |
| 沙箱/权限拒绝 | `⌁ 门锁着，不是墙。换路、换工具，或一句话请用户开锁。` |
| 缺凭据/缺网络/缺依赖 | `⌁ 差用户一步：一句话说清要什么，然后停。` |
| 验证类命令跑通（test/lint/build/tsc） | `⌁ 节点达成。一行报告，继续。` |
| 同一错误第 2 次 | `⌁ 这条路不通。换方案，或上报。` |

## 配置

默认全部开启，写进 `cordis.patch.yml` 的 `config` 即可覆盖：

```yaml
- insert:
    - id: dsh-easy
      name: "dsh-easy"
      config:
        enabled: true          # 总开关
        signs: true            # 出门招牌
        blockDeniedRetry: true # 被门拒绝过的同一调用，紧接着重试不执行
        preSign: true          # 进门招牌（连拦三次开闸）
        preStep: true          # 抬头招牌
        stuckAsk: true         # 同一处动到第 stuckAskAt 次时替用户问一句
        stuckAskAt: 3
        board: true            # easy_board 现场板工具
        clock: true            # 思考节拍器（只对 reasoning 流生效）
        clockGate: true
        clockSeconds: 45
        clockChars: 6000
        clockMaxPerTurn: 3
        quiet: false           # 调试：把每次判定打到日志
```

## 自测

```bash
node test/harness.mjs    # 52 条，纯本地，无网络
```

## 限制（诚实版）

- **判定是启发式的**：靠工具名、退出码、错误文本的关键词。宁可少说话，也会偶尔说错话。
- **写文件不再报「节点达成」**：写成只是过程，只有 `test`/`lint`/`build`/`tsc` 这类验证命令跑通才报。
- **判读前会去掉宿主页脚**（`File sandbox: …`、`enforcement: …`）：这些是元信息，不是错误内容；`sandbox-unavailable` 也不算「门锁着」——那是运行器挂了，换路没用。
- **思考节拍器只对暴露 reasoning 流的模型生效**；思考不可见的模型只拿到招牌与前置拦截。
- **作用域是单个 turn**：换轮即清账，跨轮不累计。
- **抬头招牌**以一条普通用户消息注入，id 前缀 `dsh-easy-`，`source.kind` 为 `plugin:dsh-easy`（读 `message.source.kind` 的插件——例如 dsh-rewind——需要这个字段，缺失会崩）。
- 不判断写操作权限，一律沿用 DSH 原有策略。

## License

MIT
