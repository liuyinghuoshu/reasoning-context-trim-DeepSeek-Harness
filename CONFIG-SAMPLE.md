# 我实际在跑的配置（参考用，可直接抄）

这份是 `~/.dsh/reasoning-trim-mode.json` 的当前内容。**设置面板写的值优先级高于 `cordis.patch.yml`**，所以装完之后如果你想用我这套，直接照抄下面这段到那个文件，重启即可。

```json
{
  "mode": "trim",
  "targetSessions": [],
  "budgetChars": 1800000,
  "keepTurns": 100,
  "nearTurns": 80,
  "deepTurns": 300,
  "triggerRatio": 0.8,
  "lowWater": 0.4,
  "autoBudget": false,
  "budgetRatio": 0.95,
  "sessionOverrides": {}
}
```

---

## 为什么这么设

**`budgetChars: 1800000` + `autoBudget: false`**

我用的是 1M 上下文的模型，所以把预算钉死在 180 万 token（= 8 MiB 硬线留余量），不让它自动跟随窗口。如果你的模型是 200K 那种，**必须把 `autoBudget` 打开**，否则这个数会直接把上游撑爆。

**`triggerRatio: 0.8` + `lowWater: 0.4`**

涨到 80% 才动刀，一次压到 40%。这样约 40% 的余量能撑很久，不会每轮都动刀。**动一次刀 = KV 前缀失效 = 整段按原价重算**，所以低频粗粒度比高频细粒度省钱。

**`keepTurns: 100` / `nearTurns: 80`**

100 轮内整体保留，80 轮内连工具明细和图片都保留。中间 20 轮是"记得做过什么、不记得细节"的过渡带。

**`deepTurns: 300`**

300 轮外的正文才换成占位。**正文的保护是思维链的 3 倍多**——正事忘不得，过程可以忘。

---

## 按会话覆盖的写法

```json
"sessionOverrides": {
  "<session-id>": {
    "budgetChars": 800000,
    "keepTurns": 50,
    "nearTurns": 30,
    "deepTurns": 100
  }
}
```

**只写要覆盖的字段**，没写的跟随全局。清掉某个会话的覆盖，面板上点「恢复跟随全局」，或者把这个 key 删掉。

⚠️ **清理旧覆盖很重要**：如果你之前给某个会话设过超大预算（比如 200 万），它会一直压过全局值，让你以为新配置没生效。

---

## 两个标记文件

```bash
touch ~/.dsh/reasoning-trim-dry.flag     # 裁剪变旁观：只统计、不改
touch ~/.dsh/reasoning-guard-off.flag    # 护栏关闭
```

删掉即恢复。不走 yml，因为 DSH 启动/退出时会重写配置文件。

⚠️ `reasoning-trim-dry.flag` 要是放着超过 7 天，启动日志会提醒一次——**别让旁观模式忘了关**。
