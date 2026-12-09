# reasoning-context-trim

DSH 插件。把过老的**思维链 / 工具调用参数 / 工具输出 / 图片**从发给模型的历史里清掉，只保留最近 N 轮的原文和**所有正文**。附带一个推理循环护栏。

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

## 默认行为

不做任何配置，装完就是这样：

| 什么 | 怎么处理 |
|---|---|
| **最近 30 轮** | 原文，一个字不动 |
| 30 轮外的工具输出 | 换 `…` |
| 30 轮外的工具参数 | 换成 `{}` |
| 30 轮外的思维链 | 换 `…`（块保留） |
| 30 轮外的图片 | 标 `offloaded`，请求组装时换占位文本 |
| 130 轮外的正文 | 也换 `…`（`deepTurns` 自动 = 30+100） |
| 超出预算 | 从最旧的开始往前清 |

**正文的保护比思维链长得多**：思维链 30 轮就清，正文能留到 130 轮。这是刻意的——正事记不住比过程记不住严重。

---

## 配置

改 `cordis.patch.yml` 的 `config:` 段，重启生效（大部分字段也支持设置面板里改，会写到 `~/.dsh/reasoning-trim-mode.json`，优先级高于 yml）。

### 最常调的四个

```yaml
keepTurns: 30     # 多少轮内的内容整体保留
nearTurns: 30     # 多少轮内连工具输出和图片都保留原文
deepTurns: 0      # 多少轮外连正文也清；0 = 自动 = keepTurns+100
budgetChars: 600000   # 手设预算（token）
```

`keepTurns` 和 `nearTurns` 一般设成一样。`nearTurns < keepTurns` 时会出现"中间档"：30~60 轮正文留着、工具明细清掉。

### 全部字段

见 `cordis.patch.yml` 里的注释，每一个都有说明和默认值。

几个容易踩的：

- **`batchTurns`**（默认 30）：攒够 30 轮才动一次刀。**别调成 1**——每次动刀都让 KV 前缀失效，整段按原价重算，调小了账单会难看。
- **`autoBudget`**（默认开）：预算自动跟随模型窗口。切到小窗口模型时自动收紧，避免"插件还没介入，请求已被上游拒"。
- **`budgetRatio`**（默认 0.85）：窗口的 85% 当预算，留 15% 给系统提示和回复。
- **`trimImages`**：如果你用的模型不看图，或者经常贴大截图，这项是救命稻草。

---

## 按会话单独配置

设置页里能选具体会话，覆盖全局值。底层是 `~/.dsh/reasoning-trim-mode.json` 的 `sessionOverrides`：

```json
{
  "sessionOverrides": {
    "<session-id>": { "keepTurns": 400, "nearTurns": 100, "budgetChars": 900000 }
  }
}
```

**只写要覆盖的字段**，其余跟随全局。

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

**保留 30 天**（v1.0.1 从 24 小时改长）。原来 24 小时的假设错在这两处：

1. **重新生成 ≠ 无损**。老摘要里的细节（谁说过什么、当时为什么那么定）丢了，新摘要只能从还会被保留的那部分原文里重新抽，**抽不回来的就是永久丢失**。
2. **插件只在动刀时生成摘要**。如果隔天打开会话、水位还没到触发线，根本没有重新生成的机会——直接就是「没有摘要」状态。

所以 TTL 不是缓存有效期，是**记忆保质期**。设太短 = 主动遗忘。

⚠️ 一个已知小缺口：`prev`（上一版摘要）存的是纯字符串、没有时间戳，所以**它不受 TTL 保护**，会一直留在磁盘上。这不影响正确性（`prev` 只用于下一代合并），只是文件会比预期大一点。

---

## 常见问题

**Q：日志里 `[包装]` 有，但体积没降？**
看 `[生效]` 那行。`changed=false` 说明它算完认为不用动——通常是还没到触发线（`triggerRatio`）。真到了还不降，看是不是 `dryRun: true` 没关。

**Q：面板显示才占 10%，请求体却 8 MB？**
旧版本的 `msgChars()` 不计算图片，所以预算看不见图。**1.0.1 已修**：现在算 `text + image`。如果你用旧版，这个数字必然对不上。

**Q：装了之后感觉模型变笨了？**
先看 `deepTurns`。设得太小会把正文也清掉——**"记不住事"通常是正文被清了，不是裁剪本身的问题**。把 `deepTurns` 调大，或者 `keepTurns` 调大。

**Q：裁剪后摘要呢？**
`summaryEnabled: true`（默认）时，每次动刀会写一条摘要消息插在正文里。`summaryUseModel: true` 会后台调模型生成（不阻塞本轮）。

**Q：摘要生成太慢 / 卡住了怎么办？**
摘要走**两段式超时**，都是硬编码、没有配置项：

| 阶段 | 时长 | 行为 |
|---|---|---|
| 单次尝试 `SUMMARY_ATTEMPT_MS` | **2 分钟** | 到点先查有没有真实内容：有就继续，没有就换下一个模型 |
| 总上限 `SUMMARY_TOTAL_MS` | **5 分钟** | 到点无论有没有内容都收尾 |

**判据来自实际观察**：正常情况下 2~5 分钟内必然出结果。**超过 2 分钟还没出，多半是模型本身有问题，直接换模型**比继续等有效。所以这两段时长故意不开放配置——改了会破坏这个判据。

超时后会退回本地规则摘要（不调模型，瞬间出），所以**永远不会因为摘要超时导致本轮失败**。

**Q：和 billion-context 之类冲突吗？**
不冲突，是**串联的两道闸**：本插件管近端窗口和图片（改内容），网关管整体折叠（管 HTTP 请求体）。trim 改写历史会让百炼那边报 `mid-history-rewrite` 的 warn，这是两道闸互相作用的表现，不是故障。

**Q：能保证不丢信息吗？**
不能，这是**有损压缩**——有损的是体积，尽量无损的是含义。所以正文的保护范围比思维链长得多。真要一字不差，把 `keepTurns` 调到比整个会话还大，等于关掉它。

---

## 卸载

1. 从 profile 的 `dsh.profile.bundles` 里删掉 `reasoning-context-trim`
2. 从 `dependencies` 里删掉那行
3. 重启

`~/.dsh/reasoning-trim-mode.json` 可以留着，也可以删。

---

## License

MIT
