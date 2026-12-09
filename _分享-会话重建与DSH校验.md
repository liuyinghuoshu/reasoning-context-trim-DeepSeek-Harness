# DSH 会话文件手动重建手册

> 给 agent 看的操作手册。不是给人看的介绍文章，建议将此文件一次性完全读取。
> 每一条都是真实踩坑换来的，按顺序做，别跳步。
> 适用范围：DeepSeek Harness 的 `session.v4.jsonl.zstd` 会话文件。

---

## 0. 文件是什么（先搞清楚对象再动手）

### 0.1 位置

```
~/.dsh/sessions/<工作区转义名>/<session-id>/session.v4.jsonl.zstd
```

工作区路径会被转义：`D:\21187\AAI` → `--D-21187-AAI--`，`D:\小鱼` → `--D-~5C0F~9C7C--`（中文转 unicode 码点）。

### 0.2 容器结构

**多帧 zstd 容器**，不是单个压缩流：

- `frame[0]` = header 一行（`{"type":"session","version":4,"id":"session-xxx","createdAt":...,"cwd":"...","isSeeded":false,"delegationDepth":0,"agentPreset":"..."}`）
- `frame[1..]` = 每帧一批事件（每行一个 JSON）

帧起点魔数 **`0xFD2FB528`**（小端读作 `4247762216`）。注意不是 `0x184D2A50`——那是 skippable frame。

### 0.3 切帧必须分块喂（否则会假死）

```python
import zstandard as zstd

def scan_frames(path):
    data = open(path, 'rb').read()
    pos = 0
    frames = []
    while pos < len(data):
        d = zstd.ZstdDecompressor().decompressobj()
        out = []
        chunk = 1 << 20
        p = pos
        while p < len(data):
            out.append(d.decompress(data[p:p + chunk]))   # 分块喂
            p += chunk
            if d.eof:
                break
        tail = d.unused_data           # 剩下的不是本帧
        flen = (p - pos) - len(tail) if tail else (p - pos)
        frames.append((pos, flen, b''.join(out)))
        pos += flen
    return frames
```

**⚠️ 绝对不能一次性 `decompress(data[pos:])`** —— 那是 O(n²)，37 MB 文件会卡几分钟到假死。2026-11-19 实测踩过。分块版扫完 33,658 帧只要 18.5 秒。

### 0.4 重写必须逐帧「解压 → 改 → 重压 → 拼接」

**整包压成单帧，DSH 会认不出 header，会话直接从侧边栏消失。** 这是最容易犯的错，而且不报错。

---

## 1. 两种手法怎么选

| | 部分重建（瘦身） | 完全重建 |
|---|---|---|
| 适用 | 文件大，但结构健康、能正常加载 | 结构已坏 / 想彻底重来 / 旧内容大部分没用 |
| 做法 | 在原来的事件流上「改值、删整类」 | 从零搭一条新事件流 |
| 效果 | 体积降 60~90% | 降 98%+ |
| 风险 | 低（结构不动，改了值也不影响引用） | 高（要同时满足四层校验） |
| 前提 | 校验能过 | 必须过全部四层 |

**选择判据**：先把文件解出来，跑一遍**第一层**校验（单条 envelope）。能过就走部分重建；不能过就说明结构已经断了，只能完全重建。

**先量，别猜**。每次「哪个最大」的直觉都会错一次。必须按事件类型统计体积，再决定砍哪。

---

# 第一部分：部分重建（瘦身：省略思维链 / 工具 / 注入消息）

## 2.0 先做体积剖面

统计三个维度，缺一个就会砍错地方：

```python
# 维度一：按事件类型
# 维度二：按 content 块类型（text / reasoning / tool-call / image）
# 维度三：按消息来源（source.kind）
```

**一个真实的剖面**（14.7 MB 文件 / 36.87 MB 明文 / 15,686 行）：

| 事件类型 | 条数 | 体积 | 占比 |
|---|---|---|---|
| `assistant/message` | 2407 | 11.83 MB | 46.6% |
| `request/header` | 43 | 3.68 MB | 14.5% |
| `agent/inbox/spliced` | 1275 | 2.86 MB | 11.3% |
| `user/message` | 960 | 2.33 MB | 9.2% |
| `tool/result` | 2082 | 2.13 MB | 8.4% |
| `tool/call` | 2082 | 1.08 MB | 4.3% |
| 其余（step/turn/job/system 等） | ~6000 | 1.5 MB | 5.7% |

**关键**：`assistant/message` 的 11.83 MB 里，`stream` 占 **8.75 MB（74%）**、`message` 正文只占 2.57 MB、`replayState` 0.59 MB、`usage` 0.19 MB。

**再看「正文」这一层**：整个旧区 10.87 MB 里，真正有意义的文字（user 真人消息 + assistant 文本 + 图片）只有约 **679 KB** —— **97% 都是可以丢的壳**。

> **结论：先删 `stream`，收益最大且风险最低。这是第一刀。**

---

## 2.1 删什么、留什么

### ✅ 可以整类删（不留任何结构）

| 项 | 位置 | 理由 |
|---|---|---|
| `stream` | `assistant/message.data.stream` | 流式原始分片，内容与 `message.content` 重复。**最大头，清掉最安全** |
| `replayState` | `assistant/message.data.replayState` | 重放用，删了不影响 |
| `request/header` | 整条事件 | 请求头快照，体积第二大户 |
| `agent/inbox/spliced` | 整条事件 | 队列投影的中转副本，正文大量重复 |
| `job/registered` / `job/settled` | 整条事件 | 后台任务账本，跟对话无关 |
| `assistant/attempt` / `llm/retry` / `llm/retry-started` | 整条事件 | 重试流水 |
| `workspace/changes` | 整条事件 | 文件变更记录 |
| `reasoning` 块**的内容** | `assistant/message.content[]` | 换成占位符，**块本身必须留**（见 2.2） |

### ⚠️ 有条件删

| 项 | 条件 |
|---|---|
| `tool/result` + `tool/call` | **必须成对删**。只删一头 → 下一轮请求 400（`tool result has no matching call` / `tool calls need immediate results`） |
| 注入消息 | 按 `source.kind` 判，见 2.4 |
| `developer/message` | 如果有事件通过 `headerSeq` 引用 `request/header`，删 `request/header` 前要一并处理 |

### ❌ 绝对不能删

| 项 | 理由 |
|---|---|
| `system/message` | 系统提示词，且必须是 surface 上第一个事件（见 3.3） |
| `session/title` | 丢了侧栏标题消失 |
| `turn/start` / `step/start` / `step/end` / `turn/end` | 状态机骨架，缺一条就校验失败 |
| `user/message`（真人） | 这是「发生了什么」的唯一记录 |
| `assistant/message` 的整条 | 可以清内容，不能删整条——它是 surface 序列的一部分 |

---

## 2.2 省略思维链：替换，不是删除

**把历史 `reasoning` / `thinking` 块的内容换成一个固定占位符（如 `（略）`），块本身、`role`、位置全部保留。**

```python
PLACEHOLDER = '（略）'

def slim_reasoning(content):
    out = []
    for b in content:
        if isinstance(b, dict) and b.get('type') in ('reasoning', 'thinking'):
            nb = {k: v for k, v in b.items() if k != 'thinking'}   # 有些 provider 用 thinking 字段
            nb['text'] = PLACEHOLDER
            out.append(nb)
        else:
            out.append(b)
    return out
```

**为什么必须保留块结构，不能整块移除：**

后续事件可能引用它（工具调用配对、队列投影重建、surface 序列），删了会在别处报错。**改值最安全，删结构最容易崩**——这是通用规律，不只适用这里。

**效果实测**：清理生效后到次日凌晨 **13 小时零护栏触发**。机理是从上下文里抹掉重复样本，自回归找不到可复制的路。

**分层原则（部分重建时）**：

| 区间 | 处理 |
|---|---|
| 最近 N 轮（实测 60） | **全原文，一个字节都不改** |
| 中段（60~200 轮） | 正文保留（当「过程记忆」），只清 reasoning + 工具输出 |
| 远端（200 轮外） | 全占位 |

**踩过的坑**：压缩逻辑写在了「是否在近端窗口内」的判断之前，结果**正在执行的那一轮被压掉了**。模型收到 37 个字，不知道自己要干什么，没报错，只是开始瞎猜然后进入循环。**看起来像模型的问题，其实是自己的 bug。**

---

## 2.3 省略工具调用：两种做法

### 做法 A：温和（保留骨架，清参数）

```python
def slim_tool_call(block):
    # 保留 id / name / type，把 arguments 清成 {}
    nb = dict(block)
    if 'arguments' in nb: nb['arguments'] = '{}'
    if 'input' in nb: nb['input'] = {}
    return nb
```

**工具调用块必须留**：它的 `id` 是后续 `tool` 消息 `toolCallId` 的唯一配对依据，整个丢掉会让下一轮报 `tool result has no matching call`。

`tool/result` 的 `message.content` 可以清成 `[{"type":"text","text":"（略）"}]`，但**事件本身要留**（有配对）。

### 做法 B：彻底（成对整类删）

```python
# 第一遍：收集所有要删的 toolCallId
drop_ids = set()
for ev in events:
    if ev['type'] == 'tool/call':
        drop_ids.add(ev['data'].get('toolCallId') or ev['data']['message']['id'])

# 第二遍：call 和 result 一起删
events = [ev for ev in events
          if not (ev['type'] in ('tool/call', 'tool/result')
                  and (ev['data'].get('toolCallId') in drop_ids
                       or ev['data']['message'].get('toolCallId') in drop_ids
                       or ev['data'].get('message', {}).get('id') in drop_ids))]
```

**同时要删 `assistant/message.content` 里对应的 `tool-call` 块**，否则会留下「有调用没结果」。

### 两种做法的适用范围（重要）

| 操作 | `tool/call` + `tool/result` | `agent/inbox/spliced.inserted` | `request/header.header.tools` |
|---|---|---|---|
| **部分重建**（后续事件还在引用） | 只能成对删，且要同步清 assistant 里的块 | **不能清空**，只能瘦身文本块 | **不能清空**，`developer/message` 要反查工具表 |
| **完全重建**（重建整条流） | 整类删掉 | 整类删掉 | 整类删掉 |

**判据一句话：问「我删掉这个之后，还有谁会引用它？」**
没人引用 → 整类删；有引用 → 保留结构、只瘦身内容。

> 踩过的具体错误：清空 `agent/inbox/spliced.inserted` 后，后续 `{start:0, removedCount:1}` 在空队列上取值，报 **997 处** `range invalid start=0 removed=1 len=0`。清空 `request/header.header.tools` 后报 `tool-addition "calendar_add" must name exactly one tool in headerSeq N`。

---

## 2.4 省略注入消息：按 source.kind 判

**注入消息是体积的第二大来源**（不含 stream、header 这类纯壳的话，它可能就是第一）。它们不是用户说的、也不是模型说的，是运行时拼进去的。

### 识别

看 `message.source.kind`。一个真实分布：

| source.kind | 条数 | 是什么 | 能删吗 |
|---|---|---|---|
| `user` | 247 | 真人发言 | ❌ 绝不能 |
| `time-context` | 147 | 每轮的报时探针 | ✅ 可删（**性价比最高的一类**） |
| `plugin:meow-memory` | 32 | 记忆注入 | ✅ 可删（已入本地库，留着一无是处） |
| `runtime-context` | 18 | 运行时环境说明 | ✅ 可删 |
| `schedule` | 5 | 定时任务唤醒 | ✅ 可删（一次性任务指令，跑完就没用） |
| `agent-instructions` | 1 | 工作区指令 | ⚠️ 保留（是「规则」，不是「上下文」） |
| `skill-catalog` | 1 | 技能清单 | ⚠️ 保留（但可以只留最新的一份） |
| `system-prompt` | — | `system/message` 专用 | ❌ 绝不能 |

### 判据

```python
KEEP_KINDS = {'user', 'system-prompt', 'agent-instructions'}

def is_injectable(msg):
    kind = (msg.get('source') or {}).get('kind') or ''
    if kind in KEEP_KINDS:
        return False
    # 插件注入、运行时注入、报时、定时任务 —— 都可丢
    return kind.startswith('plugin:') or kind in {
        'time-context', 'runtime-context', 'schedule', 'user-approval'
    }
```

### 三条注意

1. **报时探针（`time-context`）是纯噪音，一删就是几百条，体积立竿见影。** 它只是告诉模型「现在几点」，旧的值没有任何意义。
2. **一次性任务的指令消息**（`[meow-memory-dream] ...`、`[schedule] ...`）跑完就没用。压缩时可以直接压成「首行 + （略）」。别设计「保留 id 清单 + 指令骨架」的精细压法——那是过度设计，记忆条目本来就在库里，下次会重新生成完整清单。
3. **不能因为「是注入」就一律删**。注入里有一类是「你本轮要回答什么」的锚点，全删会让会话失去上下文。判断方法：删完最后看「重建后第一条 user 消息是什么」，如果它没有清晰的问题，就要保留那条锚点。

---

## 2.5 部分重建的完整检查单

- [ ] 体积剖面已出（按事件类型 / 按块类型 / 按 source.kind）
- [ ] `stream` 已清空（`[]`，不是删字段）
- [ ] `replayState` 已删
- [ ] `request/header` / `job/*` / `retry` 已删，且检查过有谁引用
- [ ] `agent/inbox/spliced` 只瘦身了文本、没清空 `inserted` 结构
- [ ] reasoning 块：内容换成「（略）」，**块还在**
- [ ] tool/call 与 tool/result **成对**处理
- [ ] assistant 里的 tool-call 块与留下的 tool/result 一一对应
- [ ] 注入消息按 `source.kind` 过滤，`user` / `system-prompt` 一条没动
- [ ] 近端窗口（最近 60 轮）**一个字节都没改**
- [ ] `seq` 重排为 0..N-1 连续
- [ ] 校验四层全过（见第四部分）
- [ ] **备份在前，替换在后**

---

# 第二部分：完全重建（从零搭一条合法事件流）

## 3.1 最小可行骨架 = 11 + 2 种事件

**最初以为 11 种就够**（`session/title`、`permission/preset`、`sandbox/mode`、`approval/policy`、`model/selection`、`turn/start`、`step/start`、`user/message`、`assistant/message`、`step/end`、`turn/end`），能过第一层校验。

**但它不完整。还必须加两种：**

1. **`system/message`** —— 系统提示词。必须是 surface 上第一个事件，充当 `protectedHead`。**缺它会在第二次重启时炸**（详见 4.5）
2. **`session/title`** —— 标题。重建时最容易丢，丢了侧栏标题就消失

**共 13 种。**

---

## 3.2 每个事件的精确 schema

```jsonc
// ── 事件通用外壳（顶层键只能有这些）
{
  "type": "turn/start",
  "seq": 0,              // 必须等于在数组里的下标，0 起连续
  "time": 1792739492763, // 毫秒时间戳，必须单调不倒流
  "data": { },           // 必须存在（可以是 {}）
  "surfaceOp": "append", // 可选；system/message 必须带
  "sourceEventSeqs": [], // 可选；成员严格递增且全都 < 本条 seq
  "ignorable": true      // 可选；只能是 true 或不存在
}
```

> **除这 7 个键之外，任何顶层键都会被 `assertSessionEventEnvelope` 拒绝。**

```jsonc
// ── session/title
{ "type":"session/title", "seq":1, "time":<ts>, "data":{"title":"会话名"} }

// ── 状态四件套（各一条即可）
{ "type":"permission/preset", "seq":2, "time":<ts>, "data":{...} }
{ "type":"sandbox/mode",      "seq":3, "time":<ts>, "data":{...} }
{ "type":"approval/policy",   "seq":4, "time":<ts>, "data":{...} }
{ "type":"model/selection",   "seq":5, "time":<ts>, "data":{...} }

// ── ★ system/message（必须是第一个 surface 事件）
{
  "type": "system/message",
  "surfaceOp": "append",                    // 必须带
  "seq": 6, "time": <ts>,
  "data": {
    "turn": 1, "step": 1,
    "message": {
      "id": "<uuid>",
      "role": "system",
      "content": [{"type":"text","text":"<系统提示词全文>"}],
      "source": {"kind":"system-prompt"}    // 必须是这个值
    }
  }
}

// ── turn 骨架
{ "type":"turn/start", "seq":7, "time":<ts>, "data":{"turn":1} }        // turn 在 data.turn
{ "type":"step/start", "seq":8, "time":<ts>, "data":{"turn":1,"step":1} } // turn 和 step 都要

// ── user/message（message 直接在 data 顶层，不套 message 键）
{
  "type": "user/message", "surfaceOp": "append", "seq": 9, "time": <ts>,
  "data": {
    "id": "<uuid>", "role": "user",
    "content": [{"type":"text","text":"..."}],
    "source": {"kind":"user"}
  }
}

// ── assistant/message
{
  "type": "assistant/message", "surfaceOp": "append", "seq": 10, "time": <ts>,
  "data": {
    "turn": 1, "step": 1,
    "message": {
      "id": "<uuid>", "role": "assistant",
      "content": [{"type":"text","text":"..."}],
      "source": {"kind":"model","provider":"...","model":"..."}
    },
    "usage": { },          // 可以填 0
    "stream": []           // ★必须存在且是数组，空数组是唯一安全解
  }
}

// ── tool/result（如果要留工具调用）
{
  "type": "tool/result", "surfaceOp": "append", "seq": 11, "time": <ts>,
  "data": {
    "turn": 1, "step": 1,
    "toolCallId": "<与 assistant 里的 call id 一致>",
    "message": {
      "id": "<uuid>", "role": "tool",
      "content": [{"type":"text","text":"..."}],
      "source": {"kind":"tool","callId":"<必须等于 data.toolCallId>"}
    }
  }
}

// ── turn 收尾
{ "type":"step/end", "seq":12, "time":<ts>, "data":{"turn":1,"step":1} }
{ "type":"turn/end", "seq":13, "time":<ts>, "data":{"turn":1,"reason":{"kind":"completed"}} }
```

### 字段位置的两个陷阱

- **`user/message` 的 message 字段在 `data` 顶层**（`data.content` / `data.source` / `data.id` / `data.role`），**不套 `message` 键**
- **所有其它类型的 message 在 `data.message` 里面**

这是 `assertMessageEventShape` 的硬要求，写错了直接抛。

### `stream: []` 为什么是唯一安全解

`assertCurrentAssistantStreams` 里有这么一行：

```js
if (event.type === "assistant/attempt" || timed.length === 0) continue;
```

空流直接跳过 content / usage / replayState 三者的一致性比对。

**千万不要填假 stream** —— 那会触发 `content disagrees with its embedded stream`。原件里的 `assistant/message` 100% 都带真实 stream（流式分片记录），重建时不带内容、只留空数组就行。

---

## 3.3 生成顺序（伪代码）

```python
events = []
T = start_time_ms()

def push(type_, data, surface_op=None, ts=None):
    ev = {"type": type_, "seq": len(events), "time": ts or T, "data": data}
    if surface_op: ev["surfaceOp"] = surface_op
    events.append(ev)

push("session/title", {"title": "会话名"})
push("permission/preset", {...})
push("sandbox/mode", {...})
push("approval/policy", {...})
push("model/selection", {...})

turn_no = 0
for turn in rebuilt_turns:          # 你从旧文件里提取出来的（或摘要+保留段）
    turn_no += 1
    push("turn/start", {"turn": turn_no})

    step_no = 0
    for step in turn.steps:
        step_no += 1
        push("step/start", {"turn": turn_no, "step": step_no})

        # ★★ system/message 必须在第一个 surface 位置
        if turn_no == 1 and step_no == 1:
            push("system/message", {
                "turn": 1, "step": 1,
                "message": {"id": uuid(), "role": "system",
                            "content": [{"type": "text", "text": SYSTEM_PROMPT}],
                            "source": {"kind": "system-prompt"}}
            }, surface_op="append")

        for msg in step.messages:
            if msg.role == "user":
                push("user/message", {"id": uuid(), "role": "user",
                                      "content": msg.content,
                                      "source": {"kind": "user"}}, surface_op="append")
            elif msg.role == "assistant":
                push("assistant/message", {
                    "turn": turn_no, "step": step_no,
                    "message": {"id": uuid(), "role": "assistant",
                                "content": msg.content,
                                "source": {"kind": "model", "provider": P, "model": M}},
                    "usage": {}, "stream": []          # ★空的
                }, surface_op="append")

        push("step/end", {"turn": turn_no, "step": step_no})

    push("turn/end", {"turn": turn_no, "reason": {"kind": "completed"}})
```

### ⚠️ 三个顺序硬约束

1. **`system/message` 必须在 turn 1 / step 1 内、任何 `user/message` 之前**。它的 `seq` 在原件里通常是 4~6 这个位置。
2. **`step/start` 的 `data` 必须同时带 `turn` 和 `step`**，`step` 每个 turn 从 1 重新计。
3. **`turn/end` 之前所有 step 必须已闭合，且没有未闭合的工具调用。**

---

## 3.4 摘要怎么交接（旧内容不能直接扔）

完全重建的目的是「只留重要的」。但「重要的」要保留**含义**，不是保留原文。

**做法**：把旧区按时间窗（比如每 5~7 天一段）压成回顾摘要，作为 `user/message` 插在保留段之前。

**摘要要写什么**（按重要性排序）：

1. **做过什么** —— 动作台账，一行一个：`· 动作 参数 → 结果`
2. **结论** —— 当时定了什么方案、改成了什么值
3. **没做完的** —— 待办和阻塞
4. **踩过的坑** —— 一句话一条

**不要写**：推理过程、工具调用的细节、当时想了什么。

> 用户对这件事的定义很明确：「有损的是体积，无损的是含义」「整篇上下文中最重要的是结果和实现方法，以及自己有没有做过，其中的推演还有工具调用和思维大部分都是没有用的」。

**摘要消息要不要标记？** 建议标记（比如 `content` 里加一句「【历史摘要，非用户发言】」），但 `source.kind` 保持 `user`——因为它在语义上就是「给模型的上一段记忆」，用别的 kind 可能被下游过滤。

---

## 3.5 zstd 打包：header 必须独占第一帧

```python
def pack(frames_out_path, header_line, event_lines, batch=130):
    with open(frames_out_path, 'wb') as f:
        # ★ 第一帧只装 header 一行
        f.write(zstd.ZstdCompressor(level=19).compress((header_line + '\n').encode()))
        # 之后每 batch 条事件一帧
        for i in range(0, len(event_lines), batch):
            chunk = '\n'.join(event_lines[i:i + batch]) + '\n'
            f.write(zstd.ZstdCompressor(level=19).compress(chunk.encode()))
```

### ⚠️ 这条是**静默失败**，最危险

如果整包压成单帧（或者第一帧里混了事件），DSH 的 `listArtifacts` 会捕获异常然后：

```js
metadata: void 0
continue      // 静默跳过
```

**结果：会话从侧边栏消失，一片空白，不报任何错。**

> 实测踩过：重建后 158 KB 文件、四层校验全过，但侧栏看不到——原因就是压成了单帧。必须「header 独占帧 1 + 事件每 ~130 条一帧」。

---

# 第三部分：操作流程（顺序不能改）

```
① 确认文件静止
      ↓
② 备份
      ↓
③ 生成 .candidate 新文件（新名字，不覆盖原件）
      ↓
④ 四层校验（全过才继续）
      ↓
⑤ 替换（os.replace，原子操作）
      ↓
⑥ 重启 DSH 并实际打开会话
      ↓
⑦ 观察是否正常增长
```

## ① 确认文件静止

**判据：连续两次看 mtime 是否变化（间隔 20 秒）。**

如果文件还在增长、进程还没退，说明有写者持有它。**必须先停写者再做任何修改，否则改完立刻被覆盖。**

## ② 备份

- 备份文件名带时间戳和用途：`bak-20261209-before-rebuild`
- **多层存储时要备份每一层**（会话文件 / 各种索引 / 快照）
- **备份后核对字节数**，确认不是 0 字节

> **「备份了」不等于「没丢东西」。** 备份只保证能回退，不保证你备份的是最新版。曾经备份了、也覆盖了，但备份的是「我即将覆盖的那版」，而系统在这期间又追加了两轮——拿到的是陈旧快照。
> **正确做法：判据要贴着写走，不要贴着读走。** 写盘前重新确认 Length + LastWriteTime + 事件数三者一致。

## ③ 生成候选文件

**用新名字**：`session.v4.jsonl.zstd.candidate`

**为什么必须先写候选**：万一校验不过，原件完好无损，直接删候选重来。

## ④ 四层校验（见第四部分）

**跑完整四层，缺一层都不算过。**

## ⑤ 替换

```powershell
# PowerShell 的 Move-Item -Force 覆盖是原子的
Move-Item -Path $candidate -Destination $target -Force
```

或者 Python 的 `os.replace(candidate, target)`。

## ⑥ 重启并实际打开

**校验全绿 ≠ DSH 能加载。** 校验器只覆盖「格式对不对」，不覆盖「运行时能不能用」。

必须真的重启 DSH、真的在侧栏点开这个会话、真的发一条消息看它回不回。

**有些问题是延迟触发的**（见 4.5），第一次重启可能正常、第二次才炸。所以：

- 重启一次能用 ≠ 好了
- **重启两次都能用** 才算差不多
- 最好再看一眼日志有没有 `SessionFormatError`

## ⑦ 观察增长

判据三条同时成立：

- 文件体积在长大
- `seq` 连续无断层
- 新长出来的内容是真实对话（不是垃圾）

---

# 第四部分：DSH 校验机制（重点，必须理解）

## 4.0 四层，缺一层都不算过

| 层 | 校验什么 | 对应函数 | 能查出什么 | 查不出什么 |
|---|---|---|---|---|
| **① 单条形状** | 每条事件的字段、类型、seq | `assertSessionEventEnvelope` + `assertMessageEventShape` | 字段缺失、类型错、多余键、seq 不连续 | 事件之间的关系 |
| **② surface 关系** | 事件之间的状态机 | `Relationships.foldSurface`（在 `Session.fromRestore` 里） | 缺 system head、配对断裂、turn/step 错乱 | 文件能不能被读 |
| **③ 安装态** | header、deliveryId、artifact 完整性 | `restoreReleasedV4Artifact` + `validateInstalledCurrentSessionArtifact` | header 版本/id 不符、zstd 帧结构错 | surface 内容对不对 |
| **④ stream 一致性** | assistant 的 content 与 stream 对不对得上 | `assertCurrentAssistantStreams` | 填了假 stream | 前两层的问题 |

**验证脚本要有能力跑全四层**。如果只有第一层，会给你「全绿」的假象。

---

## 4.1 层一：单条 envelope 形状

### `assertSessionEventEnvelope` 的要求

```js
// 允许的顶层键只有这 7 个
type, seq, time, data, surfaceOp, sourceEventSeqs, ignorable
// 其它任何键 → 抛
```

- `seq` **必须等于在数组里的下标**（0 起连续，dense）
- `data` 必须存在
- `ignorable` 只能是 `true` 或不存在（`false` 也拒）

### `assertMessageEventShape` 的要求

| 类型 | `role` 必须精确等于 | `source.kind` | `content` |
|---|---|---|---|
| `user/message` | `user` | 非空字符串（不能是 `plugin`） | 数组 |
| `assistant/message` | `assistant` | **必须是 `model`**，且带 `provider` / `model` | 数组 |
| `tool/result` | `tool` | **必须是 `tool`**，且 `callId === data.toolCallId` | 数组 |
| `system/message` | `system` | **必须是 `system-prompt`** | 数组 |

- `message.id` 必须是非空字符串
- `message.role` 必须精确匹配上表

### 这一层查不出什么

**它只看单条，不看上下文。** 所以「第一层全过」完全不代表文件是好的。

---

## 4.2 层二：surface 跨事件关系（真正的难关）

### `Relationships` 状态机

它维护这些字段，逐个校验事件之间的因果：

```
turn, step, nextTurn, nextStep, provider, surface, protectedHead,
compaction, tools, dispatches, retries, startedRetries, commands, orphanCompactions
```

### 四条最容易踩的规则

**① `system/message` 必须是 surface 上的第一个事件**

```js
// worker.cjs:12361  Relationshps.foldSurface
if (event.type === "system/message" && this.surface.length > 0
    && this.protectedHead === void 0) throw new Error("system/message requires a protected first surface head")
```

`SURFACE_TYPES = { user/message, assistant/message, tool/result }` —— 这三个会往 `surface` 里压。`system/message` 必须在**这三个里面一个都还没出现时**进来，才能成功设为 `protectedHead`。

**② tool-call ↔ tool-result 必须严格一一对应**

`Relationships.tools` 里记录每条 assistant 消息的 call id。如果：

- tool 消息的 `toolCallId` 在表里找不到 → **孤儿结果**
- `turn/end` 时表里还有没消掉的 call → **孤儿调用**

两种情况都会让整轮请求 400（`tool result has no matching call` / `tool calls need immediate results`）。

**③ turn 必须严格递增，从 1 开始**

```js
// worker.cjs:9738
if (data.turn !== rel.nextTurn) throw ...
```

不是「递增」，是「必须等于期望值」。跳号、重号、从 0 开始，都拒。

**④ `step/start` 的 turn 和 step 都要有**

```json
{"turn": 1, "step": 1}   // 两个都要，缺一个就查不到
```

`step` 每个 turn 从 1 重新计。`turn/end` 时 `step` 必须已闭合。

### 还有一些容易忽略的

- **`compaction/start` 的 `turn` 必须等于当前 open turn**，且 `turn/end` 前不能有未闭合的 compaction
- **`developer/message.headerSeq` 必须指向更早的 `request/header`** —— 删 `request/header` 时要一并处理
- **`subagent/catalog` 的 `childId` 不能重复**
- **`assistant/message` / `tool/call` / `tool/result` 都受 `requireStep`**，不能脱离 step 存在

---

## 4.3 层三：安装态一致性

### `restoreReleasedV4Artifact` 链路

```
restoreReleasedV4Artifact(artifact, knownEventTypes)
  → assertReleasedV4Header            // version===4, id 合法
  → 逐事件 assertV4DeveloperData / assertV4MessageSources / validateDeliveryAccepted
  → assertV4LifecycleRelationships    // 调 Relationships 状态机
```

### 三条硬要求

1. **`header.version` 必须是 4**
2. **`deliveryId` 必须等于 `header.id`** —— 从别的会话复制事件过来会在这里挂
3. **`header.type` 是 `"session"`** —— 但某些校验器的调用方会先 `delete header.type` 再传，注意别传错形态

### zstd 帧结构也在这里查

第一帧必须只含 header（见 3.5）。这个检查失败的表现是**静默跳过**，不是抛错——所以最容易漏。

---

## 4.4 层四：stream 一致性

```js
// worker.cjs:13847  assertCurrentAssistantStreams
if (event.type === "assistant/attempt" || timed.length === 0) continue;
// ... 比对 content / usage / replayState 三者是否与 stream 一致
```

**`stream: []` 会直接 `continue` 跳过**，这是唯一的安全解。

填假 stream（比如拿 content 拼一个）会触发 `content disagrees with its embedded stream`。

---

## 4.5 ⚠️ 最需要提醒的一点：校验错误会「延迟触发」

### 现象

```
修好问题 → 四层校验全过 → 重启后一切正常，能正常聊天 → 宣布完成
                                          ↓
                              用户第二次重启 → 报错
```

### 机制

`foldSurface` 里那个 `throw` 有一个前置条件：

```js
if (event.type === "system/message" && this.surface.length > 0 && this.protectedHead === void 0)
```

**注意 `this.surface.length > 0`。**

如果重建版的第一条 surface 事件是 `assistant/message`（surface 从空开始增长），`protectedHead` 一直赋不上值，但**加载时没有任何代码检查它是否为空**。

直到运行中**再 append 一条 `system/message`**，`surface.length > 0` 成立了，才炸。

### 怎么防

**不要靠「重启一次能用」来判断。** 三个做法：

1. **跑 `Session.fromRestore(...)`** —— 它内部会走 `foldSurface`，能提前暴露
2. **模拟 append 一条事件**，看会不会炸
3. **至少重启两次**，第二次也正常才算过

### 通用推论

**「一次通过」不是成功判据。** 有一类错误是**延迟触发**的：加载时查不出，运行中新写入某个事件才炸。区分「状态校验」和「转换校验」，后者要主动造触发条件去验。

---

## 4.6 静默失败比报错更危险

| 失败方式 | 表现 | 危险度 |
|---|---|---|
| 抛 `SessionFormatError` | 明确的堆栈、明确的错因 | 低（能看见） |
| 校验返回 `ok: false` | 有返回值可查 | 低 |
| **`listArtifacts` 捕获异常后跳过** | **会话从侧栏消失，无任何报错** | **极高** |
| **`metadata: void 0` 静默** | 同上 | 极高 |

**第一帧只装 header** 这条规则就是防最后两种。写完之后，**别只看校验输出，还要看侧栏能不能看到这个会话。**

---

## 4.7 四层校验的适用范围（别只信它）

| 它保证 | 它不保证 |
|---|---|
| 格式合法，DSH 能解析 | 内容正确（摘要写错了它也不管） |
| surface 序列符合状态机 | 出站请求能发出去 |
| header / deliveryId 一致 | 运行时行为正常 |
| stream 与 content 自洽 | 其他层（索引、缓存、快照）也一致 |

**「事件层配对没问题 ≠ 出站请求没问题」** —— 中间可能还隔着压缩、折叠、重写。

**「校验全绿 ≠ DSH 能加载」** —— 真正验收标准是 DSH 能打开这个会话，而且**两次重启都正常**。

---

# 第五部分：检查清单（动手前照着看）

## 开始前

- [ ] 文件已静止（两次 mtime 一致，间隔 20 秒）
- [ ] 已备份，且备份字节数对得上
- [ ] 已确认要写的是**新名字**，不是原件
- [ ] 已解压、已数清总行数、已确认第一行是 header
- [ ] 已按事件类型统计体积（不是靠猜）

## 生成时

- [ ] 第一帧只装 header 一行
- [ ] 事件每 ~130 条一帧（不要全部塞一帧）
- [ ] `seq` 从 0 连续到最后
- [ ] `time` 单调不倒流（`session/title` 别用 `Date.now()`，会排到正文后面）
- [ ] `turn` 从 1 起连号递增
- [ ] 每个 `turn/end` 前所有 step 已闭合
- [ ] `system/message` 在 turn 1 / step 1 内、任何 user 之前
- [ ] `assistant/message.data.stream` 存在且是 `[]`
- [ ] `user/message` 的 message 字段在 `data` 顶层
- [ ] 其它类型的 message 在 `data.message`
- [ ] tool/call 与 tool/result **成对存在或成对删除**
- [ ] 没有任何多余的顶层键（只能那 7 个）

## 校验时

- [ ] 层一：单条 envelope 全过
- [ ] 层二：`Session.fromRestore` 过（**这条最关键**）
- [ ] 层三：`restoreReleasedV4Artifact` + `validateInstalledCurrentSessionArtifact` 过
- [ ] 层四：`assertCurrentAssistantStreams` 过
- [ ] 额外：按 surfaceOp 重放一遍，逐 toolCallId 校验配对

## 替换后

- [ ] 重启一次，侧栏能看到会话，能打开
- [ ] **重启第二次，仍然正常**（防延迟触发）
- [ ] 发一条消息，能正常回复
- [ ] 文件在长大，`seq` 无断层
- [ ] 日志里没有 `SessionFormatError`

---

# 附：几条跨项目通用的判断原则

1. **「我加了 X」≠「X 生效了」。** 验证生效要看出口数、调用点、接口字段、日志数字，不是看自己改了哪里。
2. **先量，别猜。** 每次「哪个最大」的直觉都错过一次。先按类别量出体积表，再决定砍哪。
3. **删结构最容易崩，改字段值最安全。** 遇到「这个字段能不能删」的犹豫，先改成占位值；能跑就说明不依赖内容，再考虑删。
4. **一次通过不是成功判据。** 有些错误延迟触发：加载时查不出，运行中新写入才炸。
5. **「备份了」≠「没丢东西」。** 备份只保证能回退，要确认备份的是最新版。
6. **不要为了「顺手」改已经能跑的东西。** 每多改一处就多一个失败点。改之前先问「不改它行不行」。
7. **自己写下的判据是给未来的自己用的。写了不执行，比不写更糟。**
