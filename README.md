# reasoning-context-trim

DSH 插件。**按上下文窗口的水位阶梯式省略**过老的思维链与工具输出，只保留最近 N 轮的原文和**所有正文**。附带一个推理循环护栏。

解决的问题：长会话跑着跑着请求体就爆了（8 MiB 上限直接 422），而会话文件本身可能才几 MB。炸点在请求组装阶段——尤其图片转 base64 内联，一张 2 MB 的图就是 **70 万 token**。

---

## 它到底在哪儿动手

```
① 磁盘会话文件  session.v4.jsonl.zstd        ← 一个字节都不动
       ↓ 重放事件流
② deriveMessages()  推导出 messages[]        ← ★ 插件在这里改写
       ↓
③ 请求组装  转成 API 格式（图片转 base64）    ← 体积在这里才膨胀
       ↓ HTTP POST
④ 网关（如果你用了 billion-context 之类）      ← 另一道闸，管 HTTP 请求体
       ↓
⑤ 上游 API
```

**本地精简，不是上传后拦截。** 改的是内存里那份 `messages`，请求还没序列化成 JSON 就已经瘦下来了。

三个直接后果：

1. **会话文件永远不动。** 历史、原图、工具输出全在。改配置或 `/api/rebuild` 随时能回去。
2. **每次请求重新算一遍。** 无状态，不缓存"上次压到哪"，所以裁多少永远跟"当下第几轮"走。
3. **早于图片转 base64。** 标记 `offloaded` 时图还没变成大字符串，字节压根不进请求体。

---

## 安装

### 1. 放到插件目录

```bash
# Windows
cp -r reasoning-context-trim C:/Users/<你>/.dsh/plugins/

# macOS / Linux
cp -r reasoning-context-trim ~/.dsh/plugins/
```

### 2. 注册进 profile

找到你的 profile 目录（`~/.dsh/profiles/desktop/` 或 `web/` 或 `headless/`），编辑 `package.json`：

**a）加依赖**

```json
"dependencies": {
  "reasoning-context-trim": "link:<换成你的绝对路径>/.dsh/plugins/reasoning-context-trim"
}
```

`link:` 后面必须是**绝对路径**，Windows 上正斜杠和反斜杠都行。

**b）加进 bundles**

```json
"dsh": {
  "profile": {
    "bundles": [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "reasoning-context-trim"
    ]
  }
}
```

### 3. 重启 DSH

`dryRun` 默认已关（见 `cordis.patch.yml`）。想先旁观不生效，把它改成 `true`，日志里只会出现统计行、不会有改动。

### 4. 确认装上了

重启后看日志，应该有这两行：

```
[包装] session=... deriveMessages 已接管
[生效] session=... 原始=N 条 → 返回=M 条 changed=true
```

**没有 `[包装]` 就说明插件根本没加载**，先查 profile 的 bundles 数组，别急着调参数。

设置里会出现「上下文裁剪」页，数据接口 `/reasoning-trim/api/state`。

---

## 触发方式：阶梯水位

这是 1.1.0 的核心改动。**只有体积能触发裁剪**，判据是「真实 token 占模型窗口的比例」：

```
第一次：涨到窗口 20%  → 动刀
压完后：下次触发线 = 压完实际占比 + 20%
再压完：下次触发线 = 实际占比 + 20%
...
触发线最多抬到 ladderCeil（默认 100%）
```

**没有「压到多少」这个参数。** 省略就是省略保护区外的工具和思维链，省略完剩多少就是多少，然后拿这个实际值 + 20% 当下次的线。

为什么这么设计：

- **低频粗粒度**。动一次刀 = KV 前缀失效 = 整段按原价重算。所以宁可等水位涨上来一次压掉一半，也不要每轮动一点。
- **切点固定**。切点就是保护区边界，不随体积浮动。旧版按体积倒扫找切点，导致前缀永远不稳定，每轮都在破缓存。
- **只升不降**。防止在低水位反复动刀。唯一例外是「用真实 token 校正」时允许下调——否则水位被估错的系数抬上去就永远降不下来。

三个参数：

```yaml
ladderStart: 0.2    # 首次触发水位
ladderStep: 0.2     # 每次压完后的抬升步长
ladderCeil: 1.0     # 触发线封顶
```

---

## 真实 token 从哪来

插件不靠估算判断水位。它 hook 了 `llm/stream`，从流里读上游返回的真实用量：

```js
if (chunk.type === 'usage' && chunk.usage != null) {
  usage = chunk.usage   // inputTokens / cacheReadTokens / ...
}
```

**为什么要这个**：字符数和 token 数的比值随内容剧烈波动（英文工具输出约 0.25，中文占位符约 1~2）。实测同一时刻「字符估算」比「真实 token」高 **3.4 倍**。如果直接拿字符数比窗口，触发点会偏早 3 倍以上。

所以插件会自动学习一个校准系数：

```
系数 = 真实 token ÷ 当次估算体积
滑动平均（0.3 权重），单次波动不会打飞触发线
```

日志里能看到：

```
[校准] session=... 实测 134300 token / 估算 456773 = 0.294 → 系数 0.294（第 1 次）
[阶梯水位] session=... 压完占窗口 8.2%（省 55%）→ 下次动刀线 28.2%（窗口 1000000，系数 0.29）
```

**前 1~2 次请求时系数还是 1，触发线会偏保守（实际偏早）。** 跑过一两轮就有校准数据了。

---

## 默认行为

不做任何配置，装完就是这样：

| 什么 | 怎么处理 |
|---|---|
| **最近 30 轮** | 原文，一个字不动 |
| 30 轮外的工具输出 | 换 `…` |
| 30 轮外的工具参数 | 换成 `{}` |
| 30 轮外的思维链 | 换 `…`（块保留） |
| 30 轮外的图片 | 标 `offloaded`，请求组装时换占位文本 |
| 30 轮外的**正文** | **不动**（`deepTrim: false`） |
| 过时的环境快照 | 每种只留最新一份，旧的换占位 |

### 为什么正文默认不动

KV 缓存：**只要改动最老的历史，它后面所有新输入都要重算**。正文有信息量，删了要重算，得不偿失。真正该省的是工具输出和思维链——它们删了不影响语义，模型仍然知道「我调过什么工具、拿到了什么结果」。

真要连正文也压，显式设 `deepTrim: true`，再用 `deepTurns` 控制多少轮外才动正文。

### 环境快照去重

DSH 每轮都注入「当前环境快照」，而且注入文本自己就写着会取代旧的：

> `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.`

实测某个 20 MB 会话里 `Current runtime context` 有 **78 条 / 84,499 字符**，全是历史快照。插件按种类分组，每种只留**最后一条**：

| 种类 | 识别前缀 |
|---|---|
| 运行时环境 | `Current runtime context.` |
| 会话元信息 | `<system-reminder> The following information describes your current session` |
| 技能目录 | `<system-reminder> A skill is a reusable` / `The available skill catalog changed` |
| 工作区指令 | `<system-reminder> The following workspace instructions` / `Additional instructions from:` |

**按种类而不按内容比对**：快照内容每轮都在变（GUI 端口会换），按内容哈希会全部判成不同，等于不压。

---

## 配置

改 `cordis.patch.yml` 的 `config:` 段，重启生效（大部分字段也支持设置面板里改，会写到 `~/.dsh/reasoning-trim-mode.json`，优先级高于 yml）。

### 最常调的三个

```yaml
ladderStart: 0.2      # 首次在窗口多少比例时动刀
ladderStep: 0.2       # 每次压完后的抬升步长
keepTurns: 30         # 多少轮内的内容整体保留
```

### 全部字段

见 `cordis.patch.yml` 里的注释，每一个都有说明和默认值。

几个容易踩的：

- **`budgetChars`**：**不参与触发判断**，只当硬线兜底（`min(budgetChars, 窗口×0.95)`）。调它不会改变触发时机。旧版靠调大它来压频率，实际效果是把触发线推到窗口之上，等于永不触发。
- **`autoBudget`**（默认开）：预算自动跟随模型窗口。切到小窗口模型时自动收紧，避免"插件还没介入，请求已被上游拒"。
- **`budgetRatio`**（默认 0.85）：窗口的 85% 当预算，留 15% 给系统提示和回复。
- **`trimImages`**：如果你用的模型不看图，或者经常贴大截图，这项是救命稻草。
- **`deepTrim`**（默认 **false**）：连旧正文也换占位。开了之后 `deepTurns` 才生效。

---

## 按会话单独配置

设置页里能选具体会话，覆盖全局值。底层是 `~/.dsh/reasoning-trim-mode.json` 的 `sessionOverrides`：

```json
{
  "sessionOverrides": {
    "<session-id>": { "keepTurns": 400, "nearTurns": 100, "ladderStart": 0.3 }
  }
}
```

**只写要覆盖的字段**，其余跟随全局。

阶梯水位三项也支持按会话覆盖，用的是独立的 Map（不是全局临时变量），所以多个会话同时渲染时不会互相污染。

---

## 面板上能看到什么

设置页的「上下文裁剪」里，每个会话都会显示：

```
当前水位          24.3%（243k / 1.00M token）
下次裁剪水位      20%（200k token 处动刀）
        ████████████▓░░░░░░░░░░░░
```

那条橙色竖线就是下次动刀的位置。当前水位超过它时，蓝色填充会变成橙色——说明下一次请求就会动刀。

会话列表里也简化成 `24.3% → 20%`（当前水位 → 下次动刀线）。窗口未知时自动退回条数显示，不会出现 `NaN%`。

---

## 护栏（第二个功能）

除了裁剪，还会观察流式推理输出：同一个短单元连续重复 N 次就中断本轮（防止模型卡在循环里烧钱）；单条思考链过长也会拦一下（弹窗给 30 秒机会）。

```yaml
warnTimes: 8          # 重复几次开始警告
abortTimes: 12        # 重复几次直接中断
maxUnit: 24           # 判重的最长重复单元（字）
window: 600           # 只看尾部多少字
action: 'abort'       # abort = 直接断；warn = 只记日志
thinkWarnChars: 12000 # 单条思考链多长开始提示
thinkAbortChars: 18000 # 多长就中断
thinkGraceMs: 30000   # 中断前给的操作时间（能弹窗点"继续"）
popup: true           # 是否弹窗
```

不需要可以关：建一个空的标记文件

```bash
touch ~/.dsh/reasoning-guard-off.flag     # 关护栏
touch ~/.dsh/reasoning-trim-dry.flag      # 裁剪变旁观（只统计不改）
```

删掉文件即恢复。这两个 flag 不走 yml，因为 DSH 启动/退出时会重写配置文件。

---

## 摘要文件在哪

```
C:\Users\<你>\.dsh\reasoning-trim-summary.json
```

（macOS / Linux 是 `~/.dsh/reasoning-trim-summary.json`）

摘要**不进会话文件**——它单独存这个 JSON，不写进 `session.v4.jsonl.zstd`。所以会话文件永远干净可重放，代价是摘要丢了没法从会话文件恢复。

**保留 30 天**。TTL 不是缓存有效期，是**记忆保质期**：老摘要里的细节（谁说过什么、当时为什么那么定）丢了，新摘要只能从还会被保留的那部分原文里重新抽，抽不回来的就是永久丢失。

⚠️ 摘要默认**关闭**（`summaryEnabled: false`）。压缩代理（billion-context）已经做了摘要，而且它不破坏 KV。如果你没装压缩代理，可以打开它来省重算费用。

---

## 常见问题

**Q：日志里 `[包装]` 有，但体积没降？**
看 `[生效]` 那行。`changed=false` 说明它算完认为不用动——通常是还没到阶梯水位。面板上看「当前水位 vs 下次裁剪水位」最直观。

**Q：面板显示才占 10%，请求体却 8 MB？**
旧版本（1.0.1 之前）的 `msgChars()` 不计算图片，所以预算看不见图。1.0.1 已修：现在算 `text + image`。

**Q：为什么水位和 DSH 面板的百分比对不上？**
1.1.0 之前对不上是因为**拿字符数当 token 数**比窗口（差 3.4 倍）。现在接了 `usage` 真实用量并自动校准，两边应该一致。如果还有偏差，看日志里的 `[校准]` 系数是否已收敛。

**Q：装了之后感觉模型变笨了？**
先确认 `deepTrim` 是不是被打开了。默认 `false` 时正文永不动，不该变笨。如果开了，把 `deepTurns` 调大。

**Q：会不会裁掉系统提示词？**
不会。系统提示词受硬保护——`applyBudget` 和 `rebuildContext` 都先把 system 抽出来单独保留，裁剪主循环也根本不碰 `role !== 'assistant'` 之外的分支。六种极端场景（极小预算 / `keepTurns=1` / `deepTrim` / `purge` / 硬线重建）都验过，逐字节相同。

**Q：会不会把工具调用和结果拆散？**
不会。工具消息按 `toolCallId` 配对处理，配对链不断。孤儿 call / 孤儿 result 都是 0——这正是上游 11148 报错的成因，插件不会制造它。

**Q：裁剪后本轮的工具调用还完整吗？**
完整。`nearTurns`（默认 30）以内的工具调用参数、工具结果全是原文。实测三个 10~20 MB 会话：本轮 79 / 38 / 0 个工具调用，参数清空 0 个、结果占位 0 条。

**Q：摘要生成太慢 / 卡住了怎么办？**
摘要走**两段式超时**，都是硬编码、没有配置项：

| 阶段 | 时长 | 行为 |
|---|---|---|
| 单次尝试 `SUMMARY_ATTEMPT_MS` | **2 分钟** | 到点先查有没有真实内容：有就继续，没有就换下一个模型 |
| 总上限 `SUMMARY_TOTAL_MS` | **5 分钟** | 到点无论有没有内容都收尾 |

超时后会退回本地规则摘要（不调模型，瞬间出），所以**永远不会因为摘要超时导致本轮失败**。

**Q：和 billion-context 之类冲突吗？**
不冲突，是**串联的两道闸**：本插件管近端窗口和图片（改内容），网关管整体折叠（管 HTTP 请求体）。trim 改写历史会让百炼那边报 `mid-history-rewrite` 的 warn，这是两道闸互相作用的表现，不是故障。

**Q：能保证不丢信息吗？**
不能，这是**有损压缩**——有损的是体积，尽量无损的是含义。所以正文的保护范围比思维链长得多（默认干脆不动正文）。真要一字不差，把 `keepTurns` 调到比整个会话还大，等于关掉它。

---

## 版本历史

| 版本 | 主要变化 |
|---|---|
| **1.1.1** | 锚点守卫：出站前修正中段 system/developer 更新失去 user/tool 锚的问题（修复 purge/占位清理/预算收敛后报 `UNSUPPORTED_CONTENT`）；applyBudget 不再把中段更新搬到头部 |
| 1.1.0 | 阶梯水位触发（替代预算/轮次触发）；接真实 `usage` 自动校准；正文替换默认关；摘要默认关；过时环境快照去重；面板显示水位与下次动刀线；删除 `batchTurns`、`lowWater`、`prefixAllowance` 三个失效旋钮 |
| 1.0.1 | `msgChars()` 计入图片；摘要 TTL 改 30 天 |
| 1.0.0 | 首个发布版 |

---

## 卸载

1. 从 profile 的 `dsh.profile.bundles` 里删掉 `reasoning-context-trim`
2. 从 `dependencies` 里删掉那行
3. 重启

`~/.dsh/reasoning-trim-mode.json` 可以留着，也可以删。

---

## License

MIT
