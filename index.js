/**
 * reasoning-context-trim — DSH 插件（裁剪 + 循环护栏 二合一）
 *
 * A. 上下文裁剪：把过老的思维链、工具调用参数、工具输出从发给模型的历史里清掉，
 *    只保留最近 N 轮的原文和所有正文。挂在 agent/pre-step，包装 session.deriveMessages()。
 *
 * B. 循环护栏：逐块观察 reasoning-delta，同一短单元连续重复到 abortTimes 就中断本轮；
 *    单条思考过长也拦（弹窗给 30 秒机会）。挂在 llm/stream。
 *
 * 两个开关都用标记文件控制，不读 cordis.yml（DSH 启动/退出时会重写它）：
 *   裁剪暂停 → ~/.dsh/reasoning-trim-dry.flag  存在即只统计
 *   护栏暂停 → ~/.dsh/reasoning-guard-off.flag 存在即不检测
 *
 * 设置页：设置 → 上下文裁剪（数据接口 /reasoning-trim/api/state）
 */

import { appendFileSync, mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { zstdDecompressSync } from 'node:zlib'
import { detectRepeat } from './detector.js'

export const name = 'reasoning-context-trim'
export const inject = ['webServer']

const LOG_DIR = join(homedir(), '.dsh', 'logs')
const LOG_FILE = join(LOG_DIR, 'reasoning-context-trim.log')
const GUARD_LOG = join(LOG_DIR, 'reasoning-loop-guard.log')
const TRIM_OFF_FLAG = join(homedir(), '.dsh', 'reasoning-trim-dry.flag')

// 【2026-11-29】请求体硬线：绕过所有配置的最后一道保险。
// 背景：billion-context 的 422 门槛是 8 MiB 请求体（bili_gate_oversize_refusal）。
// 8 MiB ≈ 200 万 token（按 1 token ≈ 4 字节粗算，中文更紧）。
// 取 1,800,000 token 留余量。**不管 trimOff、不管手设预算**，超了就强制裁。
const HARD_LIMIT_TOKENS = 1800000
const HARD_LIMIT_TARGET = 900000   // 超线后压到这里（约为硬线的一半）
// 【2026-11-29】提到模块级：rebuildContext 也要用（原本是 trimMessages 内的局部常量）
// 注：真正的定义在下方 trimMessages 之前（L1316 附近），此处不再重复
const GUARD_OFF_FLAG = join(homedir(), '.dsh', 'reasoning-guard-off.flag')
// 模式 / 会话 / 预算存这里（不写 cordis.yml，DSH 会在启动退出时把它冲掉）
const MODE_FILE = join(homedir(), '.dsh', 'reasoning-trim-mode.json')

// 预算硬下限（单位 token）：低于此值等于把上下文砍空，模型会立刻「失忆」变成傻子。
// 2026-11-19 事故：为了强制触发动刀把 budgetChars 改成 30000，结果日志出现
// 「349870 > 预算 30000 → 删最旧 154 条，剩 1 条 / 12239」，会话直接报废。
// 两个入口（读配置文件 / 设置页 POST /api/config）都必须拦。
// 注意：它在 autoBudget 之前生效，只是防手滑；真正的小窗口收窄靠 effectiveBudget 的 min()。
const MIN_BUDGET_CHARS = 200000

function clampBudget(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  if (n === 0) return 0 // 0 = 显式关闭预算限制，允许
  if (n < MIN_BUDGET_CHARS) return MIN_BUDGET_CHARS
  return Math.floor(n)
}

function readModeFile() {
  try {
    const j = JSON.parse(readFileSync(MODE_FILE, 'utf8'))
    const out = {}
    if (j.mode === 'trim' || j.mode === 'purge') out.mode = j.mode
    if (Array.isArray(j.targetSessions)) out.targetSessions = j.targetSessions.filter((x) => typeof x === 'string')
    if (Number.isFinite(j.budgetChars) && j.budgetChars >= 0) out.budgetChars = clampBudget(j.budgetChars) ?? j.budgetChars
    if (Number.isFinite(j.keepTurns) && j.keepTurns >= 1) out.keepTurns = j.keepTurns
    if (Number.isFinite(j.nearTurns) && j.nearTurns >= 1) out.nearTurns = j.nearTurns
    // 深度替换分界轮数（2026-11-20 新增）：留 0 = 自动（keepTurns+100）
    if (Number.isFinite(j.deepTurns) && j.deepTurns >= 0) out.deepTurns = j.deepTurns
  // 【2026-11-29】新方案开关：无意义内容直接删、有意义内容用模型压
  if (typeof j.aggressiveMode === 'boolean') out.aggressiveMode = j.aggressiveMode
  if (Number.isFinite(j.aggressiveKeepTurns) && j.aggressiveKeepTurns >= 0) out.aggressiveKeepTurns = j.aggressiveKeepTurns
    if (Number.isFinite(j.triggerRatio) && j.triggerRatio > 0 && j.triggerRatio <= 1) out.triggerRatio = j.triggerRatio
    if (Number.isFinite(j.lowWater) && j.lowWater > 0 && j.lowWater <= 1) out.lowWater = j.lowWater
    if (typeof j.autoBudget === 'boolean') out.autoBudget = j.autoBudget
    if (Number.isFinite(j.budgetRatio) && j.budgetRatio >= 0.2 && j.budgetRatio <= 1) out.budgetRatio = j.budgetRatio
    if (typeof j.summaryEnabled === 'boolean') out.summaryEnabled = j.summaryEnabled
    if (typeof j.summaryUseModel === 'boolean') out.summaryUseModel = j.summaryUseModel
    // 【2026-12-10】原来只写在 cordis.patch.yml 里，面板改不了、也不落盘。
    // 现在收进 mode 文件，面板可调、按会话可覆盖。
    // 【2026-12-12】允许 0：0 = 关闭例行整理，只由阶梯水位触发。
    // 之前下限写 >= 1，导致面板/配置文件都没法把 30 改回 0。
    if (Number.isFinite(j.noiseRatio) && j.noiseRatio >= 0.1 && j.noiseRatio <= 0.95) out.noiseRatio = j.noiseRatio
    // 【2026-12-12】阶梯水位三项：首次水位 / 每次步长 / 封顶
    if (Number.isFinite(j.ladderStart) && j.ladderStart >= 0.05 && j.ladderStart <= 1) out.ladderStart = j.ladderStart
    if (Number.isFinite(j.ladderStep) && j.ladderStep >= 0.02 && j.ladderStep <= 1) out.ladderStep = j.ladderStep
    if (Number.isFinite(j.ladderCeil) && j.ladderCeil >= 0.1 && j.ladderCeil <= 1) out.ladderCeil = j.ladderCeil
    if (Number.isFinite(j.prefixAllowance) && j.prefixAllowance >= 0.02 && j.prefixAllowance <= 0.5) out.prefixAllowance = j.prefixAllowance
    if (typeof j.trimImages === 'boolean') out.trimImages = j.trimImages
    if (Number.isFinite(j.summaryAttemptMs) && j.summaryAttemptMs >= 30000) out.summaryAttemptMs = Math.floor(j.summaryAttemptMs)
    if (Number.isFinite(j.summaryTotalMs) && j.summaryTotalMs >= 60000) out.summaryTotalMs = Math.floor(j.summaryTotalMs)
    // 【2026-12-10】占位文案：原来只能改 cordis.patch.yml，面板改不了。
    // 空串会让「这里被压掉了」这个信号消失（模型会以为真没内容），所以不允许空。
    if (typeof j.placeholder === 'string' && j.placeholder.length >= 1 && j.placeholder.length <= 40) {
      out.placeholder = j.placeholder
    }
    // 【2026-12-10】「压什么」的四个开关也收进 mode 文件：原来只能改 cordis.patch.yml。
    if (typeof j.trimReasoning === 'boolean') out.trimReasoning = j.trimReasoning
    if (typeof j.trimToolCalls === 'boolean') out.trimToolCalls = j.trimToolCalls
    if (typeof j.trimToolResults === 'boolean') out.trimToolResults = j.trimToolResults
    if (typeof j.deepTrim === 'boolean') out.deepTrim = j.deepTrim
    // 【2026-12-10】护栏阈值。原来只在 cordis.patch.yml 的 config 里，面板只能看不能改。
    if (Number.isFinite(j.warnTimes) && j.warnTimes >= 1) out.warnTimes = Math.floor(j.warnTimes)
    if (Number.isFinite(j.abortTimes) && j.abortTimes >= 1) out.abortTimes = Math.floor(j.abortTimes)
    if (Number.isFinite(j.thinkWarnChars) && j.thinkWarnChars >= 1000) out.thinkWarnChars = Math.floor(j.thinkWarnChars)
    if (Number.isFinite(j.thinkAbortChars) && j.thinkAbortChars >= 1000) out.thinkAbortChars = Math.floor(j.thinkAbortChars)
    if (Number.isFinite(j.thinkGraceMs) && j.thinkGraceMs >= 3000) out.thinkGraceMs = Math.floor(j.thinkGraceMs)
    if (typeof j.popup === 'boolean') out.popup = j.popup
    // 【2026-11-26 新增】按会话（回话）覆盖配置。
    // 结构：{ "<sessionKey>": { budgetChars?, autoBudget?, keepTurns?, nearTurns?, deepTurns?,
    //                          triggerRatio?, lowWater?, budgetRatio?, disabled? } }
    // 用途：同一 profile 下不同会话的压缩路径可能不同——有的 provider 走 billion 压缩代理、
    // 有的直连上游不压缩，一套全局参数照顾不到两边。
    if (j.sessionOverrides && typeof j.sessionOverrides === 'object' && !Array.isArray(j.sessionOverrides)) {
      const ov = {}
      for (const k2 of Object.keys(j.sessionOverrides)) {
        const v = j.sessionOverrides[k2]
        if (!k2 || !v || typeof v !== 'object' || Array.isArray(v)) continue
        const one = {}
        if (typeof v.disabled === 'boolean') one.disabled = v.disabled
        if (Number.isFinite(v.budgetChars) && v.budgetChars >= 0) one.budgetChars = clampBudget(v.budgetChars) ?? v.budgetChars
        if (typeof v.autoBudget === 'boolean') one.autoBudget = v.autoBudget
        if (Number.isFinite(v.keepTurns) && v.keepTurns >= 1) one.keepTurns = v.keepTurns
        if (Number.isFinite(v.nearTurns) && v.nearTurns >= 1) one.nearTurns = v.nearTurns
        if (Number.isFinite(v.deepTurns) && v.deepTurns >= 0) one.deepTurns = v.deepTurns
        if (Number.isFinite(v.triggerRatio) && v.triggerRatio > 0 && v.triggerRatio <= 1) one.triggerRatio = v.triggerRatio
        if (Number.isFinite(v.lowWater) && v.lowWater > 0 && v.lowWater <= 1) one.lowWater = v.lowWater
        if (Number.isFinite(v.budgetRatio) && v.budgetRatio >= 0.2 && v.budgetRatio <= 1) one.budgetRatio = v.budgetRatio
        if (typeof v.trimImages === 'boolean') one.trimImages = v.trimImages
        // 【2026-12-10】摘要两项与会话覆盖补齐（原来只有全局能改，会话作用域点了无效）
        if (typeof v.summaryEnabled === 'boolean') one.summaryEnabled = v.summaryEnabled
        if (typeof v.summaryUseModel === 'boolean') one.summaryUseModel = v.summaryUseModel
        if (Number.isFinite(v.noiseRatio) && v.noiseRatio >= 0.1 && v.noiseRatio <= 0.95) one.noiseRatio = v.noiseRatio
        // 【2026-12-12】阶梯三项也允许按会话覆盖（每个会话可以有不同的水位节奏）
        if (Number.isFinite(v.ladderStart) && v.ladderStart >= 0.05 && v.ladderStart <= 1) one.ladderStart = v.ladderStart
        if (Number.isFinite(v.ladderStep) && v.ladderStep >= 0.02 && v.ladderStep <= 1) one.ladderStep = v.ladderStep
        if (Number.isFinite(v.ladderCeil) && v.ladderCeil >= 0.1 && v.ladderCeil <= 1) one.ladderCeil = v.ladderCeil
        if (Number.isFinite(v.prefixAllowance) && v.prefixAllowance >= 0.02 && v.prefixAllowance <= 0.5) one.prefixAllowance = v.prefixAllowance
        // 【2026-12-10】「压什么」四个开关也允许按会话覆盖
        if (typeof v.trimReasoning === 'boolean') one.trimReasoning = v.trimReasoning
        if (typeof v.trimToolCalls === 'boolean') one.trimToolCalls = v.trimToolCalls
        if (typeof v.trimToolResults === 'boolean') one.trimToolResults = v.trimToolResults
        if (typeof v.deepTrim === 'boolean') one.deepTrim = v.deepTrim
        if (Object.keys(one).length > 0) ov[k2] = one
      }
      out.sessionOverrides = ov
    }
    return out
  } catch {
    return {}
  }
}

function saveModeFile(cfg) {
  try {
    mkdirSync(join(homedir(), '.dsh'), { recursive: true })
    writeFileSync(MODE_FILE, JSON.stringify(cfg, null, 2), 'utf8')
  } catch {
    /* 写不进也不影响运行 */
  }
}

// 【2026-11-26】会话标题：DSH 自己会把标题写进会话文件，事件类型 session/title。
// 形如 {"type":"session/title","data":{"title":"修复损坏的会话日志","messageSeqs":[11],"source":{...}}}
// 取「最后一个」session/title 的 title（后面的是 LLM 生成的，比 fallback 准）。
// 成本：每个会话要解几帧 zstd，所以做 10 分钟缓存。
const TITLE_CACHE = new Map()
const TITLE_TTL_MS = 10 * 60 * 1000
const TITLE_MAX_FRAMES = 12

// 二进制里找「完整解出这一帧所需的最短前缀长度」
// 单帧解压上限：1MB 压缩体积。
// 实测某些会话含 15MB 的巨型帧（解压后 78MB），不设限时读一次标题要 3.8 秒。
// 设限后超限的帧直接放弃，继续找后面的小帧 —— 标题几乎都在前 12 帧内。
const TITLE_MAX_FRAME_BYTES = 1024 * 1024

function _zstdFrameAt(buf, off) {
  const rest = buf.subarray(off)
  if (rest.length < 8) return null
  // 帧魔数 0xFD2FB528（小端）
  if (rest[0] !== 0x28 || rest[1] !== 0xb5 || rest[2] !== 0x2f || rest[3] !== 0xfd) return null
  let lo = 1
  let hi = Math.min(rest.length, TITLE_MAX_FRAME_BYTES)
  let best = -1
  let bestText = null
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    let ok = false
    try {
      const d = zstdDecompressSync(rest.subarray(0, mid))
      if (d && d.length) {
        ok = true
        best = mid
        bestText = d.toString('utf8')
      }
    } catch {
      ok = false
    }
    if (ok) hi = mid - 1
    else lo = mid + 1
  }
  return best > 0 ? { text: bestText, len: best } : null
}

function readSessionTitle(proj, key) {
  const ck = proj + '/' + key
  const now = Date.now()
  const hit = TITLE_CACHE.get(ck)
  if (hit && now - hit.at < TITLE_TTL_MS) return hit.title

  let title = null
  try {
    const f = join(homedir(), '.dsh', 'sessions', proj, key, 'session.v4.jsonl.zstd')
    const buf = readFileSync(f)
    let off = 0
    let n = 0
    while (off < buf.length && n < TITLE_MAX_FRAMES) {
      const fr = _zstdFrameAt(buf, off)
      if (!fr) break
      off += fr.len
      n += 1
      for (const ln of fr.text.split('\n')) {
        if (!ln.trim()) continue
        let o
        try {
          o = JSON.parse(ln)
        } catch {
          continue
        }
        if (!o || o.type !== 'session/title') continue
        const t = (o.data && o.data.title) || null
        if (typeof t !== 'string' || !t.trim()) continue
        const src = (o.data && o.data.source && o.data.source.kind) || ''
        // 优先取「非 fallback」的标题：fallback 是首条消息的截断，
        // 后面 LLM 生成的才是侧栏真正显示的（如「修复损坏的会话日志」）。
        if (src !== 'fallback') title = t.trim()
        else if (!title) title = t.trim()
      }
    }
  } catch {
    title = null
  }
  TITLE_CACHE.set(ck, { title, at: now })
  return title
}

// 侧栏登记过的会话集合（workspace.json）
function registeredSessionIds() {
  const set = new Set()
  try {
    const f = join(homedir(), '.dsh', 'storages', 'workspace.json')
    const j = JSON.parse(readFileSync(f, 'utf8'))
    const ws = (j && j.tables && j.tables.workspaces) || {}
    for (const id of Object.keys(ws)) {
      const ids = (ws[id] && ws[id].sessionIds) || []
      for (const s of ids) set.add(s)
    }
  } catch {
    /* 读不到就当空 */
  }
  return set
}

function listSessions() {
  const out = []
  const reg = registeredSessionIds()
  try {
    const root = join(homedir(), '.dsh', 'sessions')
    for (const proj of readdirSync(root)) {
      const p = join(root, proj)
      try {
        if (!statSync(p).isDirectory()) continue
      } catch {
        continue
      }
      let names = []
      try {
        names = readdirSync(p).filter((s) => s.startsWith('session-'))
      } catch {
        continue
      }
      for (const s of names) {
        let sizeKB = 0
        let mtime = null
        try {
          const st = statSync(join(p, s, 'session.v4.jsonl.zstd'))
          sizeKB = Math.round(st.size / 1024)
          mtime = st.mtimeMs ? new Date(st.mtimeMs).toISOString() : null
        } catch {
          /* 没会话文件 */
        }
        out.push({
          key: s,
          project: proj,
          registered: reg.has(s),
          sizeKB,
          mtime,
          title: readSessionTitle(proj, s),
        })
      }
    }
  } catch {
    /* 没有 sessions 目录 */
  }
  // 登记的在前，其余按体积降序
  out.sort((a, b) => {
    if (a.registered !== b.registered) return a.registered ? -1 : 1
    return b.sizeKB - a.sizeKB
  })
  return out
}

function log(line) {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
  } catch {
    /* 日志失败不能影响主流程 */
  }
}

function alarm(line, level = 'WARN') {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(GUARD_LOG, `[${new Date().toISOString()}] ${level} ${line}\n`, 'utf8')
  } catch {
    /* 日志失败不能影响主流程 */
  }
  console.error(`[reasoning-loop-guard] ${line}`)
}

function tailLog(file, n) {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-n)
  } catch {
    return []
  }
}

// 【2026-11-29】UI 日志只留「真正做过的事」。
// 原 tailLog 取最后 N 行，但 [结构]/[样本] 每轮都刷，实测 30 行里 30 行全是它们，
// 真正的裁剪/摘要事件一条看不到。这里先多读再筛。
// 注意：必须定义在模块作用域。曾经误写在 tailLog 内部、且位于 return 之后，
// 成了不可达死代码，buildState 调用时直接 ReferenceError → 设置页 500。
const NOISE_TAGS = ['[结构]', '[样本]']
const KEEP_TAGS = [
  '[已清]', '[生效]', '[裁剪]', '[摘要]', '[窗口]', '[包装]',
  '[清除旧历史]', '[告警]', '[预算收敛]', '[护栏]', '[恢复]',
  '[错误]', '[失败]', '插件已加载', 'trimOff', '异常',
]
function tailLogFiltered(file, n) {
  let lines = []
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
  // 多读一些再筛，避免筛完不够 n 条
  const pool = lines.slice(-Math.max(n * 40, 400))
  const out = []
  for (const ln of pool) {
    if (NOISE_TAGS.some((t) => ln.includes(t))) continue
    if (!KEEP_TAGS.some((t) => ln.includes(t))) continue
    out.push(ln)
  }
  return out.slice(-n)
}

function cleanupFile(file) {
  try {
    if (file && existsSync(file)) unlinkSync(file)
  } catch {
    /* 忽略 */
  }
}

/**
 * 弹一个 CMD 窗口让用户决定。
 * 返回 Promise<'go' | 'stop'>。
 */
function askViaCmdWindow({ message, graceMs, abortSignal }) {
  return new Promise((resolve) => {
    const stamp = `${process.pid}-${Date.now()}`
    const batFile = join(tmpdir(), `rlg-${stamp}.bat`)
    const resultFile = join(tmpdir(), `rlg-${stamp}.txt`)
    const sec = Math.max(1, Math.round(graceMs / 1000))

    const bat = [
      '@echo off',
      'title reasoning-loop-guard',
      'echo.',
      `echo   ${message}`,
      'echo.',
      `choice /C YN /N /T ${sec} /D N /M "Continue (Y) / Stop (N)"`,
      `if errorlevel 2 (echo STOP>"${resultFile}") else (echo GO>"${resultFile}")`,
      'exit',
    ].join('\r\n')

    let settled = false
    let timer = null
    let child = null

    const finish = (verdict, why) => {
      if (settled) return
      settled = true
      if (timer) clearInterval(timer)
      cleanupFile(batFile)
      cleanupFile(resultFile)
      alarm(`LONG_THINK_DECISION verdict=${verdict} reason=${why}`, verdict === 'stop' ? 'ABORT' : 'INFO')
      resolve(verdict)
    }

    try {
      writeFileSync(batFile, bat, 'utf8')
      child = spawn('cmd.exe', ['/c', 'start', '', '/wait', batFile], {
        windowsHide: false,
        stdio: 'ignore',
        detached: false,
      })
      child.on('error', (e) => {
        alarm(`LONG_THINK_CMD_ERROR ${e && e.message}`, 'WARN')
        finish('stop', 'spawn-error')
      })
      child.on('exit', () => {
        setTimeout(() => {
          if (settled) return
          const v = existsSync(resultFile) ? readFileSync(resultFile, 'utf8') : ''
          finish(v.trim().startsWith('GO') ? 'go' : 'stop', 'window-closed')
        }, 300)
      })
    } catch (e) {
      alarm(`LONG_THINK_CMD_EXCEPTION ${e && e.message}`, 'WARN')
      finish('stop', 'exception')
      return
    }

    if (abortSignal) {
      if (abortSignal.aborted) return finish('go', 'aborted-before')
      abortSignal.addEventListener('abort', () => finish('go', 'user-aborted'), { once: true })
    }

    const deadline = Date.now() + graceMs + 5000
    timer = setInterval(() => {
      if (settled) return
      if (existsSync(resultFile)) {
        const v = readFileSync(resultFile, 'utf8')
        finish(v.trim().startsWith('GO') ? 'go' : 'stop', 'choice')
      } else if (Date.now() > deadline) {
        finish('stop', 'hard-timeout')
      }
    }, 200)
  })
}

/* ---------------- 裁剪 ---------------- */

const patched = new WeakSet()
const cleanedUpTo = new Map()
// 上次裁剪结果缓存：攒够轮次之前直接复用，保证前缀稳定、KV 缓存命中
const trimCache = new Map()
const sessionStats = new Map()
// 裁剪代价告警：裁剪是有滞后性的花销——一次动刀，整段保留窗口按原价重算，
// 账单要等十几分钟后才看得出来。所以这里当场记账，密了就喊。
const trimStamps = new Map()
const warnAt = new Map()
// 【2026-12-12 阶梯水位】每个会话「下一次该在窗口的百分之几动刀」。
//
// 用户定调：「在窗口 20% 以后时候就可以进行一次占位符，如果在占位符后体积仍然有 10% 以上，
// 水位上升 20%，也就是说下一次裁剪的水位是上一次裁剪的水位加 20%」。
//
// 存的是比例（0.2 = 窗口 20%），不是 token 数——窗口会随模型切换而变，
// 存比例才能跨模型复用。压完一次就按「实际压到的位置 + 20%」抬高，
// 于是压得狠的会话下次隔得久，压不动的会话下次来得快，不用人去猜该设多少。
const ladderWatermark = new Map()

/* 【2026-12-12】等 usage 回来时用真实 token 校正水位。
   抬水位发生在 usage 返回之前，只能拿旧系数估算；实测偏差能到 2 倍以上
   （用 1.16 算出 36.3%，真实只有 15.6%），所以必须留一次校正机会。 */
const pendingLadderRecal = new Map()

function noteTrimCost(sessionKey, outChars) {
  const now = Date.now()
  const arr = (trimStamps.get(sessionKey) || []).filter((t) => now - t < 10 * 60 * 1000)
  arr.push(now)
  trimStamps.set(sessionKey, arr)
  if (arr.length >= 5 && now - (warnAt.get(sessionKey) || 0) > 10 * 60 * 1000) {
    warnAt.set(sessionKey, now)
    log(`[告警] session=${sessionKey} 最近 10 分钟动了 ${arr.length} 次刀，每次都会让保留窗口（约 ${outChars} token）按原价重算 —— 非缓存输入正在变贵。要么调大 budgetChars（少动刀），要么调小 keepTurns（窗口本身更小）。`)
  }
}
let lastRun = null
// 【2026-12-10】按会话记录最后一次清理结果。
// 原来只有全局 lastRun，「上次清理」卡片显示的是**任意会话**的最后一次——
// 两个会话交替动刀时，面板上的数字会来回跳，看不出某个会话自己的情况。
// 用户要求：「可以点击打开这个会话独有数据」，所以每个会话各存一份。
const lastRunBySession = new Map()
let forceTrim = false
// 【2026-11-29】手动重建标记：比 forceTrim 更狠，一次性丢掉旧历史只留摘要。
let forceRebuild = false
const guardStats = { warns: 0, aborts: 0, longWarns: 0, longAborts: 0, last: null }
const seen = new Set()

function isReasoningBlock(b) {
  return b && typeof b === 'object' && (b.type === 'reasoning' || b.type === 'thinking')
}
function isToolCallBlock(b) {
  return b && typeof b === 'object' && (b.type === 'tool-call' || b.type === 'tool_use' || b.type === 'toolUse')
}
function isToolMessage(m) {
  return m && typeof m === 'object' && (m.role === 'tool' || m.role === 'function' || m.type === 'tool-result' || m.type === 'tool_result')
}

/**
 * 清空工具调用参数、保留块骨架（id/name）。
 * 块不能整块删：tool 消息只靠 toolCallId 与它配对，删了调用块，
 * DeepSeek 会拒绝整个请求（tool result has no matching call）。
 */
function clearCallArgs(b, stat) {
  if (stat) {
    if (typeof b.arguments === 'string') stat.saved += Math.max(0, b.arguments.length - 2)
    else if (b.input) stat.saved += JSON.stringify(b.input).length
    stat.toolCall++
  }
  const out = { ...b, arguments: '{}' }
  if (out.input !== undefined) out.input = {}
  if (out.args !== undefined) out.args = {}
  return out
}

/**
 * 【2026-11-29】近端窗口内的「就地截断」——不是压成占位，而是切掉尾巴。
 *
 * 为什么需要第三档：原来只有「原文保留」和「换占位」两种。近端窗口（nearTurns 内）
 * 整段原文，而实测实测某个长会话里占体积大头的是：
 *   工具调用参数 55.2% / reasoning 38.1% / 工具结果 727K 字符
 * 其中很大一部分正落在近端窗口内，于是「最近 N 轮」本身就撑满了预算。
 *
 * 截断与占位的区别：截断保留了「这次调用读了哪个文件、结果前 1200 字是什么」，
 * 丢掉的是长日志尾巴——模型仍能判断做过什么，但不至于把整篇 cat 进上下文。
 */
const NEAR_CAP_TEXT = 1200      // 近端工具结果保留上限（字符）
const NEAR_CAP_ARGS = 400       // 近端调用参数保留上限

// 已压缩的 dream/reflect 标记：条目行只剩「- 标签 id」且总字数很小。
// 用「存在压缩标记」或「条目行普遍极短」两种判据组合，避免误判原始消息。
const INJECT_SLIMMED_RE = /（\d+ 条已省略|条目已精简|记忆清单已压缩）/
const INJECT_SLIMMED_MARK = '\n（记忆清单已压缩：只保留条目 id，需要正文请用 memory_read）'
// 【2026-11-19 重写】原来的 JSON.stringify(m).length 有两个致命偏差：
//   ① 把 source / id / data / time 这些**根本不会发给上游**的元数据也算进去，实测膨胀 1.33 倍；
//   ② 算出来是「字符」，而模型窗口是「token」，中文 1 字≈1 token、英文 4 字符≈1 token。
// 两者叠加导致：面板显示 9.7% 时插件以为已经 33%，于是刚到 10% 就开砍。
// 现在只统计真正会序列化发出去的字段（role + content 里的文本），并直接按 token 计。
const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g

// 把一条消息里「会发给上游的文本」拼出来，跳过所有元数据
function msgText(m) {
  if (!m) return ''
  let s = ''
  const push = (v) => { if (typeof v === 'string' && v) s += v }
  if (typeof m.content === 'string') push(m.content)
  else if (Array.isArray(m.content)) {
    for (const b of m.content) {
      if (!b) continue
      push(b.text)
      push(b.thinking)
      // 工具调用的参数才是真正占体积的部分，name 很小但一并算上
      if (b.args && typeof b.args === 'object') {
        try { s += JSON.stringify(b.args) } catch {}
      }
      if (typeof b.input === 'string') push(b.input)
    }
  }
  return s
}

// 【2026-12-09】图片的体积怎么算。
//
// ImageBlock 本身只有 `attachment`（id/name/宽高/mediaType）和一个 `offloaded` 开关，
// **字节不在块里**：请求组装时才去读附件、base64 内联进请求体。
// 所以这里按「内联后的 base64 长度」估算——base64 = ceil(bytes/3)*4，
// 一张 2MB 的图 ≈ 2.7M 字符 ≈ 相当大一笔 token。
//
// 拿不到真实字节数时（附件服务没暴露），退化成按像素估：宽×高×3 字节（未压缩 RGB），
// 这是**上界**，宁可高估也不要低估——低估会让预算看不见图片，正是这次要修的病。
const IMAGE_BYTES_DEFAULT = 150000
function imageBlockBytes(b) {
  const a = b && b.attachment
  if (!a) return IMAGE_BYTES_DEFAULT
  // 有显式字节数就直接用
  const n = Number(a.bytes ?? a.byteSize ?? a.size)
  if (Number.isFinite(n) && n > 0) return n
  // 退化成像素估算（RGB 未压缩上界）
  const w = Number(a.width), h = Number(a.height)
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return w * h * 3
  return IMAGE_BYTES_DEFAULT
}

// 一张图内联进请求体后占的「token 数」。
// base64 全是 ASCII，按 textTokens 的算法每 4 字符 1 token，所以 chars/4。
function imageBlockChars(b) {
  return Math.ceil(imageBlockBytes(b) / 3) * 4
}
function imageTokensOf(b) {
  return Math.ceil(imageBlockChars(b) / 4)
}

// 这条消息里的图片块（不含已 offloaded 的）
function imageBlocksOf(m) {
  if (!m || !Array.isArray(m.content)) return []
  const out = []
  for (const b of m.content) {
    if (b && b.type === 'image' && b.offloaded !== true) out.push(b)
  }
  return out
}

// 这条消息里图片的总体积（token 数）——预算与面板要用它，否则看不见图片。
function imageTokensOfMsg(m) {
  let n = 0
  for (const b of imageBlocksOf(m)) n += imageTokensOf(b)
  return n
}

// 一条消息「如果里面有图片、全部标成 offloaded 之后」能省多少（token 数）。
// 不能拿「原体积」直接当省的量，要减去占位文本的量。
function imageOffloadSavedTokens(m) {
  let before = 0
  let n = 0
  for (const b of imageBlocksOf(m)) { before += imageTokensOf(b); n += 1 }
  if (n === 0) return 0
  // 每张图换一句占位（含 attachmentId / 只读路径），估 200 token 很宽裕了
  return Math.max(0, before - n * 200)
}
// 与 DSH 自己的估算器 defaultCountTokens 完全一致：CJK 逐字 1 token，其余 4 字符 1 token。
// （来源：billion-context/dist/index.js，实测用于面板「预计下次请求」那一栏。）
function textTokens(t) {
  if (!t) return 0
  const cjk = (t.match(CJK_RE) || []).length
  return cjk + Math.ceil((t.length - cjk) / 4)
}

// 保留原名：日志与噪声比都在用，语义改为「真实发送内容的 token 数」
// 【2026-12-09】把图片算进去：图片字节不在块里，`msgText` 看不见它，
// 于是预算永远偏小、面板永远显示得很宽裕 → 「为什么才 10% 却超了 8MB」。
function msgChars(m) {
  try { return textTokens(msgText(m)) + imageTokensOfMsg(m) } catch { return 0 }
}

function countChars(msgs) {
  let n = 0
  for (const m of msgs) n += msgChars(m)
  return n
}

/**
 * 预算收敛：不管前面怎么清，总量超过 budgetChars 就从最旧整段删掉。
 * 只删开头连续的若干条，保证剩下的仍是一段连续对话；切点落在 assistant/tool 上时继续往后推，直到 user 开头。
 */
function applyBudget(msgs, budget, stat, target, protectFrom) {
  if (!(budget > 0)) return { msgs, changed: false }
  const total = countChars(msgs)
  if (total <= budget) return { msgs, changed: false }

  const sys = []
  const body = []
  let leading = true
  for (const m of msgs) {
    const role = m && (m.role || m.type)
    // 只抽「开头连续」的 system/developer。中段更新必须留在原位——
    // 它们是挂在某条 user/tool 之后的锚定更新，搬到最前面会丢锚（UNSUPPORTED_CONTENT）。
    if (leading && (role === 'system' || role === 'developer')) sys.push(m)
    else { leading = false; body.push(m) }
  }

  // 删开头 = 请求的第一条消息变了 = 整段历史缓存作废（非缓存单价是缓存读取的 50 倍）。
  // 所以这一刀必须一次砍到位（target 低水位），而不是刚好压线，否则下一轮又要砍。
  const goal = target !== undefined && target > 0 ? Math.min(target, budget) : budget
  const sysChars = countChars(sys)
  let remain = countChars(body)

  // 【2026-11-29】近端窗口保护：protectFrom 之后的消息**一条都不许删**。
  // 用户明确要求「保留一定轮次后再省略，不影响窗口工作，和工具走一样的路径」。
  // 若预算紧到要吃掉近端窗口，宁可停在保护线上（让它超一点预算），也不破坏工作。
  // 换算成 body 下标：protectFrom 是 msgs 的下标，sys 已被抽走，需要减去 sys 的条数。
  let limit = body.length
  if (Number.isFinite(protectFrom) && protectFrom > 0) {
    const sysCount = msgs.length - body.length
    const idxInBody = Math.max(0, protectFrom - (sysCount > 0 ? sysCount : 0))
    // protectFrom 若本身就落在 sys 段（不太可能），退化为不删
    limit = Math.min(body.length, idxInBody)
  }

  let cut = 0
  while (cut < limit && remain + sysChars > goal) {
    remain -= msgChars(body[cut])
    cut++
  }
  // 切点不能落在 assistant / tool 上——那样剩下的第一句没有对应的 user
  while (cut < limit) {
    const role = body[cut] && (body[cut].role || body[cut].type)
    if (role === 'user' || role === 'system') break
    remain -= msgChars(body[cut])
    cut++
  }

  if (cut === 0) return { msgs, changed: false }
  if (stat) {
    stat.budgetDropped = cut
    stat.saved += total - (remain + sysChars)
  }
  return { msgs: sys.concat(body.slice(cut)), changed: true, dropped: cut }
}

// 【2026-11-29 v1】请求体硬线：最后一道保险，**不受任何配置影响**。
// 【2026-11-29 v2 改】超线时不再是「砍到 target」，而是**应急重建**——
// 因为砍到 target 只是把消息删掉，剩下的骨架仍然占体积；
// 真正压无可压时，唯一出路是「留摘要 + 最近 N 轮，其余全丢」。
function enforceHardLimit(msgs, sessionKey, optOverride) {
  try {
    const before = countChars(msgs)
    if (before <= HARD_LIMIT_TOKENS) return { msgs: msgs, trimmed: false }
    // 硬线已破：走重建（一次性，不保留骨架）
    const out = rebuildContext(msgs, sessionKey, { reason: `请求体 ${before} token 超过硬线 ${HARD_LIMIT_TOKENS}` }, optOverride)
    if (out && out.length < msgs.length) {
      const after = countChars(out)
      log(`[重建] session=${sessionKey} 请求体 ${before} → ${after} token，消息 ${msgs.length} → ${out.length} 条（超硬线，一次性重建）`)
      return { msgs: withAnchors(out), trimmed: true }
    }
    // 重建没成功（拿不到摘要/无可保留）：退回 applyBudget 兜底
    const stat = { reasoning: 0, toolCall: 0, toolResult: 0, dropped: 0, saved: 0, textKept: 0, budgetDropped: 0, injectTask: 0, injectTaskSaved: 0, injectGen: 0, injectGenSaved: 0, image: 0, imageSaved: 0 }
    const res = applyBudget(msgs, HARD_LIMIT_TARGET, stat, HARD_LIMIT_TARGET)
    const fallback = (res && Array.isArray(res.msgs)) ? res.msgs : msgs
    log(`[重建] session=${sessionKey} 重建未成功，退回 applyBudget（${before} → ${countChars(fallback)}）`)
    return { msgs: withAnchors(fallback), trimmed: !!(res && res.changed) }
  } catch (e) {
    log('[硬线] 检查失败: ' + (e && e.message ? e.message : e))
    return { msgs: withAnchors(msgs), trimmed: false }
  }
}

// 【2026-11-29】应急重建：丢掉旧历史，只留「摘要 + 最近 keepTurns 轮」。
// 这是压无可压时唯一有效的手段——占位替换只清内容、条数不减，重建才真降体积。
function rebuildContext(msgs, sessionKey, meta, optOverride) {
  try {
    // ① 先算保留点：最近 keepTurns 轮
    const assistantIdx = []
    msgs.forEach((m, i) => { if (m && m.role === 'assistant') assistantIdx.push(i) })
    const total = assistantIdx.length
    const baseOpt = optOverride || {}
    const ov = baseOpt.sessionOverrides && baseOpt.sessionOverrides[sessionKey]
    const opt2 = { ...baseOpt, ...(ov || {}) }
    const keepN = Math.max(MIN_KEEP_TURNS, Math.floor(Number(opt2.keepTurns) || 100))
    let keepFrom = total > keepN ? assistantIdx[total - keepN] : 0
    // 保留点必须落在 user 上（否则剩下的第一句没有对应提问）
    while (keepFrom < msgs.length) {
      const role = msgs[keepFrom] && (msgs[keepFrom].role || msgs[keepFrom].type)
      if (role === 'user' || role === 'system' || role === 'developer') break
      keepFrom++
    }
    if (keepFrom >= msgs.length) {
      log(`[重建] session=${sessionKey} 保留点越界，放弃重建`)
      return msgs
    }
    // ② 拿摘要：优先已生成的模型摘要，否则用本地摘要兜底
    let summaryText = ''
    const cached = modelSummary.get(sessionKey)
    if (cached && cached.text) summaryText = cached.text
    else if (prevSummaryText.get(sessionKey)) summaryText = prevSummaryText.get(sessionKey)
    else {
      // 现场生成一个本地摘要（快，不调模型）
      const harvest = { users: [], files: new Set(), conclusions: [], errors: [], msgs: 0, chars: 0, raw: [], rawChars: 0, ledger: [], pendingCalls: new Map() }
      for (let i = 0; i < keepFrom; i++) {
        const m = msgs[i]
        if (!m) continue
        if (isSummaryMessage(m)) continue
        harvestMessage(m, harvest)
      }
      summaryText = buildSummaryText(harvest, prevSummaryText.get(sessionKey) || '')
    }
    // ③ 拼新上下文：system 开头照留 + 摘要 + 最近段
    const sysMsgs = []
    let idx = 0
    while (idx < msgs.length && msgs[idx] && (msgs[idx].role === 'system' || msgs[idx].role === 'developer')) {
      sysMsgs.push(msgs[idx])
      idx++
    }
    const tail = msgs.slice(Math.max(keepFrom, idx))
    const summaryMsg = makeSummaryMessage(summaryText, {
      at: Date.now(),
      msgs: keepFrom,
      keepFrom: keepFrom,
      textKept: 0,
      saved: countChars(msgs) - countChars(tail),
    })
    // ④ 摘要之后必须紧跟 user（若 tail 开头是 assistant/tool，跳过它们）
    let t0 = 0
    while (t0 < tail.length) {
      const role = tail[t0] && (tail[t0].role || tail[t0].type)
      if (role === 'user') break
      t0++
    }
    const rebuilt = sysMsgs.concat([summaryMsg], tail.slice(t0))
    // ⑤ 配对修复
    const fixed = repairToolPairing(rebuilt)
    // repairToolPairing 返回 { msgs, orphanResults, orphanCalls }，不是裸数组
    const finalMsgs = withAnchors((fixed && Array.isArray(fixed.msgs)) ? fixed.msgs : rebuilt)
    log(`[重建] session=${sessionKey} 原因=${meta && meta.reason ? meta.reason : '手动'}，丢掉前 ${keepFrom} 条，保留 ${finalMsgs.length} 条，摘要 ${summaryText.length} 字符`)
    return finalMsgs
  } catch (e) {
    log('[重建] 失败: ' + (e && e.stack ? e.stack : e))
    return msgs
  }
}

/**
 * 配对兜底：DeepSeek 通道要求「助手 tool-call ↔ tool 消息 toolCallId」严格一一对应，
 * 任何一头落单都会让整轮请求 400（tool result has no matching call /
 * tool calls need immediate results）。裁剪、预算切头、整条删除都可能切出这种边角，
 * 所以在返回前统一扫一遍：孤儿工具结果直接丢弃，没有结果的调用块也剔掉。
 * 只影响本次请求，不动会话里存的原文。
 */
function repairToolPairing(msgs) {
  const out = []
  let pending = null
  let assistantAt = -1
  let orphanResults = 0
  let orphanCalls = 0

  const flush = () => {
    if (pending && pending.size > 0) {
      const msg = out[assistantAt]
      if (msg && Array.isArray(msg.content)) {
        const kept = msg.content.filter((b) => !(isToolCallBlock(b) && pending.has(b.id)))
        if (kept.length !== msg.content.length) {
          orphanCalls += msg.content.length - kept.length
          out[assistantAt] = { ...msg, content: kept }
        }
      }
    }
    pending = null
    assistantAt = -1
  }

  for (const msg of msgs) {
    if (!msg) continue
    if (isToolMessage(msg)) {
      const id = msg.toolCallId ?? msg.tool_call_id ?? msg.toolUseId
      if (pending && id !== undefined && pending.delete(id)) {
        out.push(msg)
        continue
      }
      orphanResults++
      continue
    }
    flush()
    out.push(msg)
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const ids = msg.content.filter(isToolCallBlock).map((b) => b && b.id).filter((x) => typeof x === 'string')
      if (ids.length > 0) {
        pending = new Set(ids)
        assistantAt = out.length - 1
      }
    }
  }
  flush()
  return { msgs: out, orphanResults, orphanCalls }
}

/**
 * 锚点守卫：DeepSeek Messages 把中段 system / developer 更新序列化成
 * 「必须挂在一条 user 或 tool-result turn 之后」的 system 消息。
 * 裁剪（purge / 占位骨架清理 / 预算收敛 / 重建）可能把某条 developer 前面的
 * 那条 user/tool 整条删掉，wire 里它前面就只剩 assistant → 上游直接拒整个请求：
 *   DeepSeek Messages cannot represent system update without a preceding user or tool-result turn
 * 这里在最终出站前扫一遍：凡是前面没有 user/tool 锚的更新一律推迟到下一个
 * user/tool 之后再发出（wire 里 system update 本来就排在最近一条 user 之后，
 * 所以等价；实在没有后续锚点的才丢弃）。
 */
function repairSystemAnchors(msgs) {
  if (!Array.isArray(msgs) || msgs.length === 0) return { msgs, moved: 0, dropped: 0 }
  const out = []
  let deferred = []
  let lastWire = null   // 'user' | 'assistant' | null —— 模拟 wire 里最后一条消息的角色
  let sawWire = false   // 是否已经产生过 wire 消息（决定 system 是否属于顶层）
  let moved = 0
  let dropped = 0

  const pushDeferred = () => {
    if (deferred.length === 0) return
    for (const d of deferred) out.push(d)
    deferred = []
  }

  for (const msg of msgs) {
    if (!msg) continue
    const role = msg.role || msg.type

    if (role === 'developer') {
      // tool-addition / tool-removal / text 投影为空时 serializer 不入队，无锚也合法
      const hasContent = Array.isArray(msg.content) && msg.content.some((b) => b && (
        (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) ||
        b.type === 'tool-addition' || b.type === 'tool-removal'))
      if (!hasContent) { out.push(msg); continue }
      if (lastWire === 'user') out.push(msg)
      else { deferred.push(msg); moved++ }
      continue
    }

    if (role === 'system') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : (Array.isArray(msg.content) ? msg.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n') : '')
      if (text.trim().length === 0) { out.push(msg); continue }   // 空 system 不进 wire
      // 顶层 system（还没有任何 wire 消息）留在头部即可：serializer 会把它并进顶层 system 字段，无需锚
      if (!sawWire) { out.push(msg); continue }
      if (lastWire === 'user') out.push(msg)
      else { deferred.push(msg); moved++ }
      continue
    }

    if (role === 'assistant') {
      const empty = !Array.isArray(msg.content) || msg.content.length === 0
      if (empty) { out.push(msg); continue }                       // serializer 会跳过它
      // assistant 会触发 flushSystemUpdates：此刻 deferred 仍挂不上（它是 assistant），继续等下一个 user
      out.push(msg)
      lastWire = 'assistant'
      sawWire = true
      continue
    }

    if (role === 'user') {
      const c = msg.content
      const projects = typeof c === 'string'
        ? c.length > 0
        : (Array.isArray(c) && c.some((b) => b && ((b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) || b.type === 'image')))
      if (!projects) { out.push(msg); continue }                    // 投影为空 → serializer 跳过，不能当锚
      out.push(msg)
      lastWire = 'user'
      sawWire = true
      pushDeferred()
      continue
    }

    if (isToolMessage(msg) || role === 'tool') {
      // tool 消息：投影成 user 侧 tool_result，是合法锚点
      out.push(msg)
      lastWire = 'user'
      sawWire = true
      pushDeferred()
      continue
    }

    // 未知角色：保守按 assistant 处理（无锚），不冒充 user
    out.push(msg)
    lastWire = 'assistant'
    sawWire = true
  }

  if (deferred.length > 0) {
    if (lastWire === 'user') pushDeferred()
    else { dropped += deferred.length; deferred = [] }
  }
  return { msgs: out, moved, dropped }
}

function withAnchors(msgs) {
  try {
    const r = repairSystemAnchors(msgs)
    if (r.moved > 0 || r.dropped > 0) {
      log(`[锚点守卫] 重定位 system/developer 更新 ${r.moved} 条${r.dropped ? `，丢弃 ${r.dropped} 条无法锚定的` : ''}`)
    }
    return r.msgs
  } catch (e) {
    log('[锚点守卫] 失败: ' + (e && e.message ? e.message : e))
    return msgs
  }
}

/**
 * 纯占位消息：正文/工具输出全部已被换成占位符，对模型没有任何信息量。
 * user / system 一律不算（它们承载任务本身）。
 */
function isNoiseMessage(m, p) {
  if (!m) return true
  const role = m.role || m.type
  if (role === 'user' || role === 'system' || role === 'developer') return false
  const c = m.content
  if (typeof c === 'string') return c === '' || c === p
  if (!Array.isArray(c)) return true
  return !c.some((b) => b && typeof b.text === 'string' && b.text !== p && b.text.trim() !== '')
}

/* ---------------- 裁剪摘要（可折叠卡片 + 正文） ---------------- */

const SUMMARY_KIND = 'plugin:reasoning-context-trim'

function isSummaryMessage(m) {
  return !!(m && m.source && m.source.kind === SUMMARY_KIND)
}

function textOfMessage(m) {
  const c = m && m.content
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

// 【2026-11-29】注入任务消息：meow-memory 的 dream / reflect。
// 这类消息单条 4~7 万 token，是 user 正文占爆的主因（实测占全量 44%），
// 但它们没有对话价值（下次 dream 会重新生成），压成占位是无损的。
const INJECTED_TASK_RE = /^\s*\[(meow-memory-dream|meow-memory-reflect)\]/i

function isInjectedTaskMessage(m) {
  if (!m || m.role !== 'user') return false
  const t = textOfMessage(m)
  return !!t && INJECTED_TASK_RE.test(t)
}

/* ---------------- 2026-11-29：按 dsh-context 面板的 7 类，补齐「任务完成后就没用」的注入 ----------------

   面板把 user 消息分 7 类：系统提示词 / 工具定义 / 用户消息 / 注入内容 / 技能注入 / 助手消息 / 工具结果。
   实测某个长会话 user 类里 98.7% 是注入、真人只 1.3%，而旧的 slimInjectedTask 只认 dream/reflect 两种。
   这里按「完成任务后基本没用」把注入细分为若干种，各自给压法：

   | 种类 | 特征 | 压法 | 为什么无损 |
   |---|---|---|---|
   | dream/reflect | `[meow-memory-dream]` 开头 | 首行 + 占位 | 下次任务重新生成 |
   | 报时 | `Time sampled while preparing turn` | 整条换极短占位 | 只有时间戳，无信息 |
   | 记忆注入 | `可能相关的记忆，仅供参考` | 保留 id 列表、砍正文 | 需要时能重新 memory_read |
   | 唤醒卡片 | `【定时唤醒` / `[SCHEDULE REMINDER` | 保留结论句、砍历史列表 | 历史列表是给当时的判断用的 |
   | 会话元信息 | `<system-reminder>` | 不动（体积小且必须） | cwd/权限/GUI URL 在此 |
   | 技能注入 | `<available_skills>` | 不动（体积小） | 决定能力边界 |

   全部走「保骨架换内容」，不删消息 → 不会破坏配对。                              */

const INJECT_CLOCK_RE = /^\s*Time sampled while preparing turn/i
const INJECT_MEMO_RE = /^\s*可能相关的记忆，仅供参考/
const INJECT_WAKE_RE = /^\s*(【定时唤醒|\[SCHEDULE REMINDER)/i

/* 【2026-12-12】过时快照去重。

   背景：DSH 每轮都会注入一份「当前环境快照」，而且**注入文本自己就写着会取代旧的**：
     · `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.`
     · `<system-reminder> The following information describes your current session.
        It replaces earlier versions of this context...`
   实测某个 20MB 会话里 `Current runtime context` 有 **78 条 / 84,499 字符**，
   全是历史快照——只有最后一份是当前有效的，前面 77 份纯属白占。

   为什么可以压旧的：文本自己声明了「supersedes earlier」。模型只需要当前状态，
   旧快照里的 cwd/权限/GUI URL 都是过期的，留着反而可能误导。

   判据：按「快照种类」分组，每组只保留**最后一条**，其余压成占位。
   种类由前缀决定，不按内容指纹——因为快照内容每轮都会变（GUI 端口会换），
   按内容比会全部判成不同，等于不压。

   近端保护区内的不受影响（trimOne 第一步就返回了），所以本轮永远是完整的。 */
const SNAPSHOT_KINDS = [
  { kind: 'runtime', re: /^\s*Current runtime context\./ },
  { kind: 'session-info', re: /^\s*<system-reminder>\s*The following information describes your current session/i },
  { kind: 'skill-catalog', re: /^\s*<system-reminder>\s*(A skill is a reusable|The available skill catalog changed)/i },
  { kind: 'workspace-instr', re: /^\s*<system-reminder>\s*(The following workspace instructions|Additional instructions from:)/i },
]

function snapshotKindOf(m) {
  if (!m || m.role !== 'user') return null
  const t = textOfMessage(m)
  if (!t) return null
  for (const k of SNAPSHOT_KINDS) {
    if (k.re.test(t)) return k.kind
  }
  return null
}

/** 旧快照压成占位：说明「这里曾有一份多大的什么快照，已被更晚的取代」。 */
function slimStaleSnapshot(m, placeholder, kind, totalLen) {
  const label = kind === 'runtime' ? '运行时环境快照'
    : kind === 'session-info' ? '会话元信息'
    : kind === 'skill-catalog' ? '技能目录'
    : '工作区指令'
  const brief = `（${totalLen} 字符的${label}，已被更晚一份取代，已省略）`
  return { ...m, content: [{ type: 'text', text: brief + placeholder }] }
}

/* 扫描「过时快照」：每种只留最后一条，返回需要压掉的下标。
   在 trimMessages 里预扫一遍，避免主循环做 O(n²)。 */
function collectStaleSnapshots(msgs, nearFrom) {
  const lastIdx = new Map()   // kind → 最后一条的下标
  const all = new Map()       // kind → [{i, len}]
  for (let i = 0; i < msgs.length; i++) {
    if (i >= nearFrom) break          // 近端保护区内一条都不动
    const m = msgs[i]
    const kind = snapshotKindOf(m)
    if (!kind) continue
    const t = textOfMessage(m) || ''
    if (!all.has(kind)) all.set(kind, [])
    all.get(kind).push({ i, len: t.length })
    lastIdx.set(kind, i)
  }
  const drop = new Map()
  let savedChars = 0
  for (const [kind, arr] of all.entries()) {
    if (arr.length < 2) continue
    const keep = lastIdx.get(kind)
    for (const x of arr) {
      if (x.i === keep) continue
      drop.set(x.i, { kind, len: x.len })
      savedChars += x.len
    }
  }
  return { drop, savedChars }
}

/** 报时行：整条丢掉几乎无损，但保留成一个极短标记便于回溯轮次。 */
function slimClockMessage(m) {
  const t = textOfMessage(m) || ''
  const m2 = t.match(/preparing turn (\d+)/i)
  const brief = m2 ? `（第 ${m2[1]} 轮的时间探针，已省略）` : '（时间探针，已省略）'
  return { ...m, content: [{ type: 'text', text: brief }] }
}

/** 记忆注入：只留「id + 层级」清单，正文砍掉——需要细节时可重新 memory_read。 */
function slimMemoMessage(m, placeholder) {
  const t = textOfMessage(m) || ''
  const ids = []
  // 形如：[会话 : fact] [0mw7jmc18-6223a84366c64afdb91ed2f73f] 2026-11-18 …
  // id 允许出现连字符，别漏——漏了就只能退回占位符，等于把可检索的线索全丢了。
  const re = /\[([^\]]{1,24})\]\s*\[([0-9a-zA-Z][0-9a-zA-Z-]{7,})\]/g
  let mm
  while ((mm = re.exec(t)) && ids.length < 40) ids.push(`${mm[1]} ${mm[2]}`)
  const head = '（记忆注入已精简，条目如下；需要全文可用 memory_read）'
  const body = ids.length ? head + '\n' + ids.join('\n') : head + '\n' + placeholder
  return { ...m, content: [{ type: 'text', text: body }] }
}

/** 唤醒卡片：保留「现在几点 + 最后一条消息时间」这类结论，砍掉「最近 10 条消息」清单。 */
function slimWakeMessage(m, placeholder) {
  const t = textOfMessage(m) || ''
  const keep = []
  for (const line of t.split('\n')) {
    const s = line.trim()
    if (!s) continue
    if (/^\d+\.\s*\[/.test(s)) continue            // 「1. [11/17 21:37 我] ...」这类历史条目
    if (/^最近的?\s*\d+\s*条消息/.test(s)) continue  // 清单表头
    keep.push(s)
    if (keep.length >= 12) break
  }
  const body = keep.join('\n') || placeholder
  return { ...m, content: [{ type: 'text', text: body }] }
}

/**
 * 统一入口：返回压缩后的消息；不需要压缩时返回 null。
 * 只处理 user 角色——注入全部以 user 身份进入，assistant/tool 另有各自路径。
 */
function slimInjectedGeneric(m, placeholder) {
  if (!m || m.role !== 'user') return null
  const t = textOfMessage(m)
  if (!t) return null
  if (INJECT_CLOCK_RE.test(t)) return slimClockMessage(m)
  if (INJECT_MEMO_RE.test(t)) return slimMemoMessage(m, placeholder)
  if (INJECT_WAKE_RE.test(t)) return slimWakeMessage(m, placeholder)
  return null
}

/* 【2026-12-12】扫描「过时快照」并按种类分组，
   返回需要压成占位的下标集合（每种只留最后一条）。
   在 trimMessages 里预扫一遍，避免在主循环里做 O(n²) 比较。 */
function collectDupBigSr(msgs, nearFrom) {
  return collectStaleSnapshots(msgs, nearFrom)
}

// 压成「首行摘要 + 占位」：保留可辨认性，又几乎不占体积。
// 【2026-11-29】改进：reflect 这类「纯指令、没有记忆清单」的消息，首行只有
// 压成「首行摘要 + 占位」。
// 【2026-11-29 定稿】用户明确要求：「这种消息它不是注入式的，不是没什么用吗？
// 超过轮次过后，直接深度压就行了」。所以**不再做任何形态区分**——
// 不管是 dream 的记忆清单还是 reflect 的纯指令，只要出了近端窗口就一律压成首行 + 占位。
// 理由：它们是一次性任务指令，任务跑完就没用了；记忆条目本来就在库里，
// 下次 dream 会重新生成完整清单，保留 id 列表纯属浪费。
// 近端窗口内的（i >= nearFrom）在主循环里直接原文跳过，所以正在执行的那轮永远是完整的。
function slimInjectedTask(m, placeholder) {
  const t = textOfMessage(m) || ''
  const head = t.split('\n').find((l) => l.trim()) || ''
  const brief = head.length > 120 ? head.slice(0, 120) + '…' : head
  return { ...m, content: [{ type: 'text', text: brief + '\n' + placeholder }] }
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

// 从工具参数里抓文件路径（只留文件名，太长反而占地方）
const FILE_RE = /(?:[A-Za-z]:)?[\\/]?[\w.@\- ]+\.(?:tsx?|jsx?|mjs|cjs|py|json|jsonl|md|ya?ml|ps1|bat|sh|css|html|vue|csv|xlsx?|docx?|pptx?|toml|ini|log)\b/gi

function grabFiles(argStr, into) {
  if (typeof argStr !== 'string' || argStr.length === 0) return
  const hits = argStr.match(FILE_RE)
  if (!hits) return
  for (const h of hits) {
    const base = String(h).split(/[\\/]/).pop()
    if (base && base.length > 2) into.add(base)
  }
}

const ERR_RE = /\b(?:Error|ERROR|Exception|ERR_[A-Z_]+|EACCES|ENOENT|ETIMEDOUT|failed|Failed|失败|错误|异常)\b/

function grabError(text, into) {
  if (typeof text !== 'string' || text.length === 0) return
  if (into.length >= 4) return
  for (const line of text.split('\n')) {
    if (line.length < 8 || line.length > 400) continue
    if (!ERR_RE.test(line)) continue
    if (into.some((x) => x.includes(line.slice(0, 40)))) continue
    into.push(clip(line, 120))
    return
  }
}

/**
 * 动作台账（action ledger）——「有损的是体积，无损的是含义」的核心实现。
 *
 * 旧做法把工具调用整块删掉，模型醒来后不知道 index.js 被改过、mode.json 被写过，
 * 于是每轮都从头再查一遍（用户说的"重复好多次"就是这个）。
 * 这里把一次工具调用压成一行：· Edit index.js "旧串" → "新串" → ✓
 * 块本身照样可以删，但这行永远留在摘要里，回答「做过什么 / 结果是什么 / 做没做过」。
 */
const LEDGER_ARG_KEYS = [
  'file_path', 'filePath', 'path', 'notebook_path',
  'pattern', 'command', 'query', 'url',
  'old_string', 'new_string', 'content', 'prompt',
]
const LEDGER_LONG_KEYS = new Set(['old_string', 'new_string', 'content'])

// 路径只留文件名：完整路径留给 summary 里的【涉及的文件】，台账里放全路径会吃掉大半行。
const baseName = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p)

function ledgerArg(b) {
  let o = b.arguments !== undefined ? b.arguments : (b.input !== undefined ? b.input : b.args)
  if (typeof o === 'string') {
    try { o = JSON.parse(o) } catch { return clip(String(o).replace(/\s+/g, ' '), 90) }
  }
  if (!o || typeof o !== 'object') return ''
  // 编辑类：最重要是「从什么改成什么」，优先给它两个位置
  const before = o.old_string ?? o.oldString ?? o.old_str
  const after = o.new_string ?? o.newString ?? o.new_str
  if (typeof before === 'string' && typeof after === 'string') {
    return clip(before.replace(/\s+/g, ' '), 40) + ' ⇒ ' + clip(after.replace(/\s+/g, ' '), 40)
  }
  if (typeof after === 'string' && after.trim()) return '写 ' + clip(after.replace(/\s+/g, ' '), 80)
  const picked = []
  for (const k of LEDGER_ARG_KEYS) {
    const v = o[k]
    if (typeof v !== 'string' || !v.trim()) continue
    const txt = k === 'file_path' || k === 'filePath' || k === 'path' || k === 'notebook_path'
      ? baseName(v)
      : clip(v.replace(/\s+/g, ' '), LEDGER_LONG_KEYS.has(k) ? 46 : 88)
    picked.push(txt)
    if (picked.length >= 2) break
  }
  return picked.join(' | ')
}

function ledgerResult(t) {
  if (!t) return ''
  const s = String(t).replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const bad = s.match(/(?:error|失败|错误|cannot|ENOENT|EACCES|not found|exit code [1-9])[^。；]{0,70}/i)
  if (bad) return clip('✗ ' + bad[0], 82)
  return clip('→ ' + s, 76)
}

function ledgerLine(name, argText, resultText) {
  const nm = clip(String(name || '?'), 24)
  const parts = ['·', nm]
  if (argText) parts.push(argText)
  const line = parts.join(' ')
  return resultText ? line + ' ' + resultText : line
}

function harvestMessage(m, h) {
  h.msgs++
  h.chars += msgChars(m)

  // 【2026-11-29】注入类消息不参与摘要素材采集。
  // 理由：它们不是「用户说过的话」，采集进来会把摘要的 users/raw 撑满
  // （dream 清单一条 6 万字，截 160 字也全是「请回顾你的聊天历史」这种废话）。
  // 它们本身会被 slimInjectedTask / slimInjectedGeneric 压掉，不需要进摘要。
  if (isInjectedTaskMessage(m) || INJECT_CLOCK_RE.test(textOfMessage(m) || '')
      || INJECT_MEMO_RE.test(textOfMessage(m) || '')
      || INJECT_WAKE_RE.test(textOfMessage(m) || '')) {
    return
  }

  // 原始片段：留给后台的模型总结做输入（本地规则用 h.users/files/... 那几样）
  // 上限从 9000 提到 30000：摘要要装下 1500~2500 字的含义，喂进去的原料不能只有碎渣。
  if (h.rawChars < 30000) {
    const t = textOfMessage(m)
    if (t) {
      const line = '[' + (m.role || '?') + '] ' + clip(t, 800)
      h.raw.push(line)
      h.rawChars += line.length
    }
  }
  const role = m.role
  if (role === 'user') {
    const t = textOfMessage(m)
    if (t && !isSummaryMessage(m)) {
      h.users.push(clip(t, 160))
      // 保留「最早那条」（原始任务）+ 最近几条；中间的旧诉求先丢
      if (h.users.length > 6) h.users.splice(1, 1)
    }
    return
  }
  if (role === 'assistant') {
    const content = Array.isArray(m.content) ? m.content : []
    for (const b of content) {
      if (!b) continue
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        const first = b.text.trim().split(/\n|。|！|？/)[0]
        if (first && first.length > 6) {
          const c = clip(first, 110)
          // 同一句话反复出现（助手每轮都写一样的过渡语）没有信息量，去重
          if (!h.conclusions.some((x) => x.slice(0, 30) === c.slice(0, 30))) h.conclusions.push(c)
          if (h.conclusions.length > 8) h.conclusions.shift()
        }
      } else if (isToolCallBlock(b)) {
        const raw = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.input || b.arguments || '')
        grabFiles(raw, h.files)
        // 记录一次调用，等对应的 tool 消息回来补结果
        if (b.id) h.pendingCalls.set(b.id, { name: b.name || b.toolName || (b.function && b.function.name) || '?', arg: ledgerArg(b) })
      }
    }
    return
  }
  if (isToolMessage(m)) {
    const t = textOfMessage(m)
    grabError(t, h.errors)
    grabFiles(t, h.files)
    // 把结果接到对应那一行台账上（找不到 id 就单独记一行，至少不丢「做过这件事」）
    const cid = m.toolCallId ?? m.tool_call_id ?? m.toolUseId
    const call = cid ? h.pendingCalls.get(cid) : null
    if (call) {
      h.pendingCalls.delete(cid)
      h.ledger.push(ledgerLine(call.name, call.arg, ledgerResult(t)))
    } else if (!cid) {
      h.ledger.push(ledgerLine(m.name || m.toolName || 'tool', '', ledgerResult(t)))
    }
    if (h.ledger.length > 60) h.ledger.shift()
  }
}

// 【2026-12-10】前瞻预总结进度：sessionKey -> 已经总结到哪个消息下标。
// 消息只追加，所以这个值是单调递增的；新边界超过它 30% 才再跑一次模型，
// 否则每轮 pre-step 都会重复提交同一段原文（一次几分钟、还烧钱）。
const prewarmedAt = new Map()

// ============================================================
// 【2026-12-10 分段滚动摘要】用户设计：既是递增式也是滚动式
// ============================================================
//
// 用户原话：
//   「既是递增式，也是滚动式，第一次裁剪的时候出现了 6 万字，就需要分两个窗口，
//     并且它会对第一次的内容标记说明它是第一轮的，他占 3 万字」
//   「第二次的时候，后面又出现了 9 万字，这时候会出现 3 个窗口。一个是有标记的老窗口，
//     两个新的，老窗口会开一个总结标记 2，两个新的标记 1」
//   「a 吧，同类合并简单一点……在进行 3 次、4 次、五六次合并过后，
//     最后留下的应该只有最简单的对话内容和用户消息」
//
// 结构（LSM 式）：
//   每 SEG_CHARS 字符原文 → 切成 1 节 → 模型写 1 段摘要 → 标 level=1
//   攒够 2 个 level=N → 合并成 1 个 level=N+1（**只剩一个就留着，不强行凑对**）
//   层级越高覆盖越广、文字越简；最终上下文里是这样排列的：
//
//     【第3级】覆盖最早 60 万字
//     【第2级】覆盖 20 万字
//     【第1级】覆盖 3 万字   ← 较新
//     【第1级】覆盖 3 万字   ← 最新
//     原文窗口（nearTurns 轮）
//
// 每节固定大小是这套设计的命门（用户：「需要让原先的窗口不大但也不小」）：
//   太小 → 节数爆炸，每轮要调好几次模型
//   太大 → 跟现在「拉一条长条」没区别，中间照样丢
//
// 【2026-12-10 用户给出实测建议】「合成摘要一次性输入模型的内容不建议超过 1 万字，
// 应该在 6000 字左右或以下，不然特别容易失真」。所以单节原文收到 8000 字
// （输入模型时还要带上提示词和旧摘要，留 2000 字余量）。
const SEG_CHARS = 8000

// 【合并扇出】等级越高，需要越多下级才能升上来。
// 用户原话：「两个一级摘要可以直接合并成二级摘要，三个二级摘要合成一个三级摘要，
//           四个三级摘要合成一个四级摘要，等级越高的摘要字数越少而且所含的信息量越多」
//
// FANOUT[N] = 需要几个 level N 才能升成 level N+1
//   L1 8000字 → L2 16000字 → L3 48000字 → L4 192000字 → L5 960000字 → L6 5.76M字
// 到 L5 已经能覆盖 96 万字，绝大多数会话根本用不到 L6。
const SEG_FANOUT = [0, 2, 3, 4, 5, 6, 7, 8]

// 【各级摘要的目标字数】用户原话：「等级越高的摘要字数越少而且所含的信息量越多，
// 需要多个摘要才能合并成一个正常摘要」。
//
// 递减的道理：覆盖范围越大，能留下的只有结论和脉络，细节必须舍掉。
// 同时它跟扇出相乘刚好把「合并输入」稳定在 3000~4400 字（实测），
// 既不超用户说的 1 万字上限，也不会因为扇出变大而线性膨胀。
const SEG_LEVEL_CHARS = [0, 1500, 1200, 1000, 850, 720, 620, 540, 480]
const SEG_MAX_LEVEL = 8          // 层级上限（理论够，实际远用不到）
const SEG_MAX_COUNT = 24         // 节数硬上限（防病态输入撑爆）
// sessionKey -> [{ level, from, to, text, at, msgs }]
// 数组按 from 升序（越靠前越老）。
const summarySegs = new Map()

// 【2026-12-11 新增】L1 粒度缓存：sessionKey -> Map("from:to" -> {level:1,from,to,text,at,msgs})
//
// 为什么必须单独存：summarySegs 存的是**合并之后**的结构（L2/L3/L5），
// 而每轮 rebuildSegments 切出来的是 **L1 粒度**的节。拿 L2 的 from:to 去匹配 L1 的 from:to，
// 永远匹配不上 → 每一轮都全量重算所有节。
//
// 实测证据：日志里累计 2167 次「L1 生成」，而落盘的摘要只有 6 个节；
// 「就绪 0/3 个」「就绪 0/6 个」反复出现。离线复现：bound 从 4000 涨到 4050 时，
// 缓存命中 0/600，600 节全部重新调模型。
//
// 有了这份 L1 缓存，实测命中率 99.7%（593 节里 592 节可复用，只有最后一节
// 因为 to 跟着 bound 走而要重算）。
// 【2026-12-11 修】合并阶段也要查缓存，否则 L1 复用白做。
//
// 实测：L1 缓存命中 592/600（98.7%）之后，第二轮模型调用仍有 438 次——
// 因为这些 L1 重新合并出来的 L2/L3 from:to 是完全一样的（由 L1 边界决定），
// 但代码没查它们，于是每个合并节点都重新调一次模型。
//
// 现在合并出节点后先查 cache：同一区间（from:to）的合并结果可以直接搬过来，
// 只有真正新增的尾巴才需要调模型。
const summaryL1 = new Map()

// 【切节】把 msgs[fromIdx, toIdx) 按 segChars 切成若干等份。
// 返回 [{ from, to, chars }]，每条都是「下标区间 + 原文字符数」。
//
// 为什么要按字符数而不是按条数：消息长度差异极大（一条 dream 注入 4~7 万 token，
// 一条 [user] 可能只有 3 个字）。按条数切会让节大小失控，按字符切才稳定。
//
// segChars 现在可由面板配置（opt.segChars），默认 SEG_CHARS=8000。
function sliceSegments(msgs, fromIdx, toIdx, segChars) {
  const lim = Math.max(1000, Math.min(30000, Math.floor(Number(segChars) || SEG_CHARS)))
  const segs = []
  let curFrom = fromIdx
  let acc = 0
  for (let i = fromIdx; i < toIdx; i++) {
    const m = msgs[i]
    if (!m) continue
    // 摘要消息本身不进新节（它是别处的产物）
    if (isSummaryMessage(m)) continue
    const n = msgChars(m)
    // 超过阈值就封口（允许最后一节略大，避免碎片）
    if (acc > 0 && acc + n > lim) {
      segs.push({ from: curFrom, to: i, chars: acc })
      curFrom = i
      acc = 0
    }
    acc += n
  }
  if (acc > 0 && curFrom < toIdx) segs.push({ from: curFrom, to: toIdx, chars: acc })
  return segs
}

// 【合并】把同级的节按扇出规则并成更高一级。
//
// 用户定调：
//   「同类合并简单一点，就算之后只剩一个同类，但它本身就是对以前消息的延伸」
//   「两个一级摘要可以直接合并成二级摘要，三个二级摘要合成一个三级摘要，
//     四个三级摘要合成一个四级摘要」
//   「直接用 2+1 这种合并方式的话感觉好像不太好」
//
// 规则：
//   ① **只并同 level 的**，不把 L3 和 L1 硬凑（那会把「极简」和「详细」压成不伦不类的东西）
//   ② 需要满 FANOUT[level] 个才合并；凑不够就原样留着，**不许凑数**
//   ③ 必须是数组里连续的若干节（summarySegs 按 from 升序）
//
// 合并需要模型参与（喂进去的是几段摘要文本，不是原文，成本递减但会失真，
// 所以扇出逐级加大的意义是：越高层越少动，避免反复有损压缩）。
function mergeSegs(segs) {
  // 【2026-12-11 修】原来这里是 while 一口气合并到收敛，出过大 bug。
  //
  // 病灶：合并出来的节 text 是空字符串（等模型来填），而 while 循环继续往下合并时
  // 拿的正是这些空 text 的节当子节点。结果 188 个 L1 一路合并到 L5，
  // 顶层节的 needMerge 里全是被掏空的节 → 后面生成时 `parts.length === 0` → 全部丢弃。
  // 实测日志「结构 188个1 → 5,4,4,4,3,2（6 个摘要）」紧跟「就绪 0/6 个」，
  // 六节里五节是空的，只有最后一节 L2 因为子节点是原始 L1、还带着 text 才成功。
  //
  // 现在改成：**一次只合并一层**，合并完立刻交回调用方去生成 text，
  // 生成好了再调一次。这样每次合并时子节点都已经有内容。
  // 判断条件也补上 `s.text`——没有内容的节不许往下合并，否则就是在制造空壳。
  for (let lv = 1; lv <= SEG_MAX_LEVEL; lv++) {
    const need = SEG_FANOUT[lv] || 2
    for (let i = 0; i + need <= segs.length; i++) {
      // 取连续 need 个，全部同级且都有内容才算数
      const group = segs.slice(i, i + need)
      if (!group.every((s) => s.level === lv)) continue
      if (!group.every((s) => s.text)) continue
      // 必须是首尾相接的一段（中间没别的节插进来）
      let contiguous = true
      for (let j = 1; j < group.length; j++) {
        if (group[j - 1].to !== group[j].from) { contiguous = false; break }
      }
      if (!contiguous) continue
      segs.splice(i, need, {
        level: lv + 1,
        from: group[0].from,
        to: group[group.length - 1].to,
        text: '',                 // 待模型合并
        at: Date.now(),
        msgs: group.reduce((n, s) => n + (s.msgs || 0), 0),
        needMerge: group,         // 原文暂存，算完清掉
      })
      return true                 // ★ 只合一处就交回，等生成完再继续
    }
  }
  return false
}

// 上一份摘要按会话记住：下一次裁剪重建摘要时把它带过来，
// 否则「摘要」是一次性的，每裁一次就把上一次记得的东西全丢掉（信息逐代归零）。
const prevSummaryText = new Map()
// 模型摘要（滚动压缩）：sessionKey -> { text, at }
const modelSummary = new Map()
// 【2026-12-09】摘要代数：sessionKey -> 已合并过几次。用于三级递减。
const summaryGen = new Map()

// 【2026-11-20 修复「模型摘要永远用不上」】
// 这两个 Map 原是纯内存，重启即清空。而模型摘要是「后台算 → 下次动刀才用」的两段式，
// 只要中间重启一次就归零；实测 11-19 八次裁剪全部「来源=local」，后台算出的
// 2555~5130 字符模型摘要一次都没被用上。故把两者落到磁盘，重启后读回。
const SUMMARY_STORE_FILE = join(homedir(), '.dsh', 'reasoning-trim-summary.json')
// 【2026-12-09 改】24 小时 → 30 天。用户原话：「过期时间延长，不然容易忘事，隔天就忘了」。
//
// 原来 24 小时的设计假设是「摘要隔天重新生成也无所谓」。这个假设错了两处：
//   ① 重新生成 ≠ 无损。老摘要里的细节（谁说过什么、当时为什么那么定）一旦丢了，
//      新摘要只能从**还会被保留的那部分原文**里重新抽，抽不回来的就是永久丢失。
//   ② 插件只在「动刀」时生成摘要。如果隔天打开会话、水位还没到触发线，
//      根本没有重新生成的机会 —— 直接就是「没有摘要」状态。
// 所以 TTL 不是缓存有效期，是「记忆保质期」。设太短 = 主动遗忘。
//
// 30 天：跨月的人工会话通常还在同一个大话题里，再长就是纯占空间了。
const SUMMARY_TTL_MS = 30 * 24 * 3600 * 1000
// 条数上限跟着放宽：原来 300 条 × 12KB ≈ 3.6MB，现在每条可能活 30 天，
// 但 sessions 数量不会暴涨（同一个会话反复覆盖同一条），300 仍够用。
// 真正需要防的是「不同会话各自累积」，那由 TTL 控制，不由条数控制。
const SUMMARY_MAX_ENTRIES = 300
// 【2026-12-09】摘要软上限：超过这个长度就要进入下一代（更精简的口径）。
// 1.2 万字符 ≈ 26 KB，是用户确认可接受的上限。
const SUMMARY_SOFT_CAP_CHARS = 12000
const SUMMARY_SHRINK_COOLDOWN_MS = 10 * 60 * 1000
const summaryShrinkAt = new Map()

function loadSummaryStore() {
  try {
    if (!existsSync(SUMMARY_STORE_FILE)) return
    const j = JSON.parse(readFileSync(SUMMARY_STORE_FILE, 'utf8'))
    const now = Date.now()
    if (j && typeof j === 'object') {
      for (const [k, v] of Object.entries(j.model || {})) {
        if (v && typeof v.text === 'string' && typeof v.at === 'number' && now - v.at < SUMMARY_TTL_MS) {
          modelSummary.set(k, v)
        }
      }
      for (const [k, v] of Object.entries(j.prev || {})) {
        // 兼容两种形态：纯字符串（旧）/ { text, gen }（新）
        if (typeof v === 'string' && v) prevSummaryText.set(k, v)
        else if (v && typeof v.text === 'string' && v.text) {
          prevSummaryText.set(k, v.text)
          if (typeof v.gen === 'number' && v.gen > 0) summaryGen.set(k, v.gen)
        }
      }
      for (const [k, v] of Object.entries(j.gen || {})) {
        if (typeof v === 'number' && v > 0) summaryGen.set(k, v)
      }
      // 【2026-12-10】分段摘要从磁盘恢复。
      // 不存的话每次重启都要从头切节、逐节重跑模型，几十节就是几十次请求。
      for (const [k, arr] of Object.entries(j.segs || {})) {
        if (!Array.isArray(arr) || arr.length === 0) continue
        const ok = arr.filter((s) => s && Number.isFinite(s.level) && Number.isFinite(s.from)
          && Number.isFinite(s.to) && typeof s.text === 'string' && s.text)
        if (ok.length > 0) summarySegs.set(k, ok)
      }
      // 【2026-12-11】L1 粒度缓存恢复（决定「重启后要不要全量重算」）。
      for (const [k, arr] of Object.entries(j.segsL1 || {})) {
        if (!Array.isArray(arr) || arr.length === 0) continue
        const m = new Map()
        for (const s of arr) {
          if (s && Number.isFinite(s.from) && Number.isFinite(s.to) && typeof s.text === 'string' && s.text) {
            m.set(s.from + ':' + s.to, { level: 1, from: s.from, to: s.to, text: s.text, at: s.at, msgs: s.msgs })
          }
        }
        if (m.size > 0) summaryL1.set(k, m)
      }
      let l1total = 0
      for (const m of summaryL1.values()) l1total += m.size
      log(`[摘要] 已恢复 ${summarySegs.size} 组分段摘要 / ${l1total} 条 L1 缓存`)
      // 迁移：旧数据没有 gen 字段，但摘要已经很长了（合并不止一两次）。
      // 按长度反推一个起始代数，否则这些超大摘要会一直用「完整版」提示词，永远不缩。
      for (const [k, v] of prevSummaryText.entries()) {
        if (summaryGen.has(k)) continue
        const n = v.length
        const guess = n >= 9000 ? 3 : (n >= 4000 ? 2 : 1)
        if (guess > 1) summaryGen.set(k, guess)
        log(`[摘要] ${k} 无代数记录，按长度 ${n} 推断为第 ${guess} 代`)
      }
    }
    log(`[摘要] 已从磁盘恢复 ${modelSummary.size} 条模型摘要 / ${prevSummaryText.size} 条上一版摘要`)
  } catch (e) {
    log('[摘要] 读取摘要存储失败（忽略，按空开始）：' + (e && e.message ? e.message : e))
  }
}

let summarySaveTimer = null
function scheduleSaveSummaryStore() {
  if (summarySaveTimer) return
  summarySaveTimer = setTimeout(() => {
    summarySaveTimer = null
    try {
      const now = Date.now()
      const model = {}
      // 只存未过期的，且限制条数（Map 是插入序，取尾部最新的 N 条）
      const keys = [...modelSummary.keys()]
      for (const k of keys.slice(-SUMMARY_MAX_ENTRIES)) {
        const v = modelSummary.get(k)
        if (v && typeof v.text === 'string' && typeof v.at === 'number' && now - v.at < SUMMARY_TTL_MS) {
          model[k] = v
        }
      }
      const prev = {}
      for (const k of [...prevSummaryText.keys()].slice(-SUMMARY_MAX_ENTRIES)) {
        const v = prevSummaryText.get(k)
        if (typeof v === 'string' && v) prev[k] = v
      }
      const gen = {}
      for (const k of [...summaryGen.keys()].slice(-SUMMARY_MAX_ENTRIES)) {
        const v = summaryGen.get(k)
        if (typeof v === 'number' && v > 0) gen[k] = v
      }
      // 【2026-12-10】分段摘要一起存。节数受 SEG_MAX_COUNT 限制，体积可控。
      const segs = {}
      for (const k of [...summarySegs.keys()].slice(-SUMMARY_MAX_ENTRIES)) {
        const arr = summarySegs.get(k)
        if (!Array.isArray(arr) || arr.length === 0) continue
        // 只存有正文的节（算失败的空节存了也没用）；needMerge 是临时状态，不存
        const keep = arr.filter((s) => s && typeof s.text === 'string' && s.text)
          .map((s) => ({ level: s.level, from: s.from, to: s.to, text: s.text, at: s.at, msgs: s.msgs }))
        if (keep.length > 0) segs[k] = keep
      }
      // 【2026-12-11】L1 粒度的缓存也要存——没有它，重启后第一轮必然全量重算。
      // 这是复用率的关键：summarySegs 是合并后的粗粒度，切节切出来的是 L1 细粒度，
      // 两者不通用的（详见 summaryL1 定义处的说明）。
      const segsL1 = {}
      for (const k of [...summaryL1.keys()].slice(-SUMMARY_MAX_ENTRIES)) {
        const m = summaryL1.get(k)
        if (!m || m.size === 0) continue
        const keep = []
        for (const v of m.values()) {
          if (v && typeof v.text === 'string' && v.text) {
            keep.push({ level: 1, from: v.from, to: v.to, text: v.text, at: v.at, msgs: v.msgs })
          }
        }
        if (keep.length > 0) segsL1[k] = keep
      }
      mkdirSync(dirname(SUMMARY_STORE_FILE), { recursive: true })
      writeFileSync(SUMMARY_STORE_FILE, JSON.stringify({ model, prev, gen, segs, segsL1 }), 'utf8')
    } catch (e) {
      log('[摘要] 写摘要存储失败：' + (e && e.message ? e.message : e))
    }
  }, 1500)
  if (summarySaveTimer.unref) summarySaveTimer.unref()
}
// 给后台模型总结用的上下文引用（trimMessages 是纯函数，拿不到 ctx / agent）
let pluginCtx = null
let lastAgent = null
let routeWarned = false

// ---- 自动预算：跟着当前模型的 contextWindow 走 ----
// 【2026-11-19 单位统一】budgetChars 现在与 contextWindow 同为 token 口径，
// 不再需要「中文 1:1 最坏上界」这种折算，直接 min(用户设定, 窗口×ratio)。
// 写死 850000 在 1M 窗口的模型上没问题，但切到 131072 窗口的模型（如 our-free-model）
// 就变成「一上来就超六倍」，插件还没来得及介入，请求已经被上游拒了。
// 所以这里记下「上一次实际请求用的模型窗口」，预算取 min(用户设定, 窗口×ratio)。
let liveWindow = { provider: null, model: null, value: 0, at: 0 }

function noteWindow(provider, model, value) {
  if (!Number.isFinite(value) || value <= 0) return
  const v = Math.floor(value)
  if (liveWindow.provider === provider && liveWindow.model === model && liveWindow.value === v) return
  liveWindow = { provider: provider ?? null, model: model ?? null, value: v, at: Date.now() }
}

// 实际生效的 token 预算。autoBudget 关掉、或还不知道窗口时，退回用户设定值。
function effectiveBudget(opt) {
  const base = Number(opt && opt.budgetChars)
  if (!Number.isFinite(base) || base === 0) return 0 // 0 = 显式关闭
  if (opt && opt.autoBudget === false) return base
  const win = liveWindow.value
  if (!Number.isFinite(win) || win <= 0) return base
  const ratio = Number.isFinite(opt && opt.budgetRatio) ? opt.budgetRatio : 0.85
  const auto = Math.floor(win * ratio)
  if (!Number.isFinite(auto) || auto <= 0) return base
  // 只收紧、不放大：窗口比手设预算大时保持用户原值，避免悄悄把预算抬到摸不清的数目。
  return auto < base ? auto : base
}

// 从一次实际请求的 provider/model 反查窗口大小（异步，结果缓存到 liveWindow）
// liveOpt 是 apply() 里那份 opt 的引用：llm/stream 每次请求只带 provider/model，
// 拿不到 budgetRatio / budgetChars，只能靠它判断「这次算出来的上限值不值得记日志」。
let liveOpt = null
let windowWarned = false

/* ---------------- 【2026-12-12】阶梯水位 ---------------- */

// 阶梯水位：把「什么时候动刀」从「预算的固定百分比」改成「窗口的逐级百分比」。
//
// 用户原话（2026-12-12）：
//   「dsh 原生有上下文窗口占比，在窗口 20% 以后时候就可以进行一次占位符，
//     如果在占位符后体积仍然有 10% 以上，水位上升 20%，也就是说下一次裁剪的水位
//     是上一次裁剪的水位加 20%，如果开了摘要就一起进行。」
//
// 为什么要这么改（他自己的推理，值得记下来）：
//   「因为不管怎样，只要更改最老的历史，它后面的新输入的内容全部都会进行重算，
//     我们不应该开摘要……正文删除替换这种事情默认关闭吧，如果真的特别大了，
//     还不如重建上下文。」
// 即：动刀的代价是「整段重算」，所以动刀的**频次**比**幅度**重要得多。
// 阶梯水位就是让频次随会话状态自适应——压得动就隔久点，压不动就来得快些。
//
// 口径：比例基于**模型上下文窗口**（= DSH 面板显示的那个百分比），不是 budgetChars。
// 【2026-12-12 改为可配置】三个比例都能从面板/配置文件改，也支持按会话覆盖。
// 默认值就是用户定调的那组：首次 20%、每次 +20%、封顶 100%。
const LADDER_START_DFLT = 0.20
const LADDER_STEP_DFLT = 0.20
const LADDER_CEIL_DFLT = 1.00

// 全局生效值（apply() 时从 opt 刷新）
let ladderStart = LADDER_START_DFLT
let ladderStep = LADDER_STEP_DFLT
let ladderCeil = LADDER_CEIL_DFLT

// 按会话的生效值：sessionKey -> { start, step, ceil }
// 为什么不用「一个全局变量 + 临时改写」：buildState() 会遍历所有会话，
// 若靠全局变量，每个会话都会看到最后一个设进去的值，面板就全错了。
const ladderParamsBySession = new Map()

function clampRatio(v, dflt, lo, hi) {
  const n = Number(v)
  if (!Number.isFinite(n) || n < lo || n > hi) return dflt
  return n
}

function ladderParamsOf(sessionKey) {
  const p = sessionKey ? ladderParamsBySession.get(sessionKey) : null
  if (p) return p
  return { start: ladderStart, step: ladderStep, ceil: ladderCeil }
}

// 把一个会话的阶梯参数写进 Map（opt 已合并过该会话的 override）
// 若该会话没有自己的覆盖值，就清掉 Map 里的记录、回落到全局——
// 否则全局改了之后，旧会话会一直用着陈旧的会话值。
function setLadderParams(sessionKey, opt) {
  if (!sessionKey) return { start: ladderStart, step: ladderStep, ceil: ladderCeil }
  const hasOwn = opt && (opt.ladderStart != null || opt.ladderStep != null || opt.ladderCeil != null)
  if (!hasOwn) {
    ladderParamsBySession.delete(sessionKey)
    return { start: ladderStart, step: ladderStep, ceil: ladderCeil }
  }
  const start = clampRatio(opt.ladderStart, ladderStart, 0.05, 1)
  const step = clampRatio(opt.ladderStep, ladderStep, 0.02, 1)
  const ceil = Math.max(start, clampRatio(opt.ladderCeil, ladderCeil, 0.1, 1))
  ladderParamsBySession.set(sessionKey, { start, step, ceil })
  if (ladderParamsBySession.size > 512) ladderParamsBySession.delete(ladderParamsBySession.keys().next().value)
  return { start, step, ceil }
}

// 全局默认值（apply 时调用一次）
function setLadderDefaults(opt) {
  ladderStart = clampRatio(opt && opt.ladderStart, LADDER_START_DFLT, 0.05, 1)
  ladderStep = clampRatio(opt && opt.ladderStep, LADDER_STEP_DFLT, 0.02, 1)
  ladderCeil = Math.max(ladderStart, clampRatio(opt && opt.ladderCeil, LADDER_CEIL_DFLT, 0.1, 1))
}

/* ---- 真实 token 校准 ---- */
//
// 【2026-12-12 为什么必须有这一节】
// 上面所有比例都按「窗口百分比」算，但插件手里只有**字符估算**（countChars），
// 而 DSH 面板显示的是**上游回报的真实 token**。两者不是一回事：
//
//   实测同一时刻：插件估算 456,773 → DSH 实际 134,300（约 3.4 倍偏差）
//   偏差大头是 reasoning：插件按原文字符全算进体积，实际请求里远小于此。
//
// 不校准就直接按「窗口 20%」触发，等于实际只在 DSH 的 6% 就动刀——
// 比旧逻辑还频繁，正好违背用户「低频、粗粒度」的初衷。
//
// 数据从哪来：`llm/stream` 的流里有一个 chunk.type === 'usage'，
// chunk.usage 就是上游回报的真实 token（与 dsh-context / dsh-cost-meter 同源）。
// 拿到它除以「那次请求前算出的体积」就是这一轮的校准系数。
//
// 为什么用滑动平均：单次会有波动（缓存命中、图片 offload 等），
// 取 0.3 权重让系数缓慢跟随，不会因为一次异常值把触发线打飞。
const CALIB_SMOOTH = 0.3

// sessionKey -> 上一次请求发出前算出的体积（字符/token 估算）
const lastEstChars = new Map()
// sessionKey -> { ratio, samples }
const tokenCalib = new Map()

function calibRatioOf(sessionKey) {
  const c = tokenCalib.get(sessionKey)
  if (c && c.samples > 0 && Number.isFinite(c.ratio) && c.ratio > 0) return c.ratio
  return 1
}

// 记下「这次请求前算出来的体积」，等 usage 回来时配成一对
function noteEstimated(sessionKey, est) {
  if (!sessionKey || !Number.isFinite(est) || est <= 0) return
  lastEstChars.set(sessionKey, est)
  if (lastEstChars.size > 512) lastEstChars.delete(lastEstChars.keys().next().value)
}

// usage 回来时校准：真实 token / 当时估算 = 这一轮的系数
function noteRealUsage(sessionKey, realTokens) {
  if (!sessionKey) return
  const est = lastEstChars.get(sessionKey)
  if (!Number.isFinite(est) || est <= 0) return
  if (!Number.isFinite(realTokens) || realTokens <= 0) return
  const r = realTokens / est
  // 0.01~100 之外视为异常（单位搞错/窗口刚切换），不采信
  if (!(r > 0.01 && r < 100)) return
  const prev = tokenCalib.get(sessionKey)
  const ratio = prev && prev.samples > 0 ? prev.ratio * (1 - CALIB_SMOOTH) + r * CALIB_SMOOTH : r
  tokenCalib.set(sessionKey, { ratio, samples: (prev ? prev.samples : 0) + 1 })
  if (tokenCalib.size > 512) tokenCalib.delete(tokenCalib.keys().next().value)
  const n = tokenCalib.get(sessionKey).samples
  // 只在头几次和每 10 次打一条，别刷屏
  if (n <= 3 || n % 10 === 0) {
    log(`[校准] session=${sessionKey} 实测 ${realTokens} token / 估算 ${Math.round(est)} = ${r.toFixed(3)} → 系数 ${ratio.toFixed(3)}（第 ${n} 次）`)
  }

  /* 【2026-12-12】用这次的真实 token 校正阶梯水位。
     只有「刚动过刀」的会话才有 pending 记录——普通请求不需要校正，
     因为那时水位线本来就是按「压完的体积」算的，和当前体积无关。 */
  try { recalLadderWithReal(sessionKey, realTokens) } catch {}
}

// 取这个会话「下一次该在窗口百分之几动刀」。
// 没有记录 = 首次，从 20% 起。
function ladderTriggerOf(sessionKey) {
  const p = ladderParamsOf(sessionKey)
  const v = ladderWatermark.get(sessionKey)
  if (!Number.isFinite(v) || v < p.start) return p.start
  return Math.min(p.ceil, v)
}

// 动刀之后更新水位：以「压完实际占窗口的比例」为基准 +20%。
//
// 用户选的是「每次压完水位自动 +20% 作为新触发点」，不是「20/40/60/80 固定档」。
// 差别在于：压得狠（压到 8%）下次就在 28% 动刀；压不动（只压到 18%）
// 下次就是 38%——阈值跟着实际效果走，不会出现「明明没压下去却要等涨到 40%」。
//
// 【2026-12-12 关于「压不动」】压完几乎没省（< 0.1%）时**仍然要抬水位**，
// 否则会死循环：体积没降 → 还在线上 → 下一轮再裁 → 再没省 → 每轮都破 KV 前缀。
// 抬了水位才能跳出去。但会记一条警告，提示 keepTurns 相对窗口设得太大了。
const LADDER_TINY_GAIN_RATIO = 0.001

function noteLadderAfterTrim(sessionKey, outTokens, beforeTokens) {
  const win = liveWindow.value
  if (!Number.isFinite(win) || win <= 0) return
  // 同样换算成真实 token 口径：压完的体积要和窗口同单位才能算占比
  const ratio = calibRatioOf(sessionKey)
  const afterReal = Math.max(0, outTokens) * ratio
  const after = afterReal / win
  const p = ladderParamsOf(sessionKey)
  const next = Math.min(p.ceil, after + p.step)
  // 只升不降：万一某次算出比当前还低（比如窗口刚切换、估小了），不要把它拉回去，
  // 否则会在低水位反复动刀，正好违背「低频」的初衷。
  const prev = ladderTriggerOf(sessionKey)
  const v = Math.max(prev, next)

  ladderWatermark.set(sessionKey, v)
  if (ladderWatermark.size > 512) ladderWatermark.delete(ladderWatermark.keys().next().value)

  /* 【2026-12-12】记下「这次压完的字符数」，等下一次 usage 回来时用**真实 token**
     重算水位。
     原因：抬水位发生在 usage 返回之前，此刻的 calib 是上一次的旧值。
     实测踩到过：抬水位用系数 1.16 算出「压完 36.3%」，而紧接着 usage 回来
     真实系数是 0.962（真实占比只有 15.6%），水位线就被抬到 56.3% —— 虚高一倍。
     用户看面板会发现「当前 16.8% 但下次要 56% 才动刀」，明显不对。
     正确做法：先用旧系数给个初值（保证不空），拿到真实 token 后立刻重算覆盖。 */
  pendingLadderRecal.set(sessionKey, { afterChars: Math.max(0, outTokens), win })

  const before = Number(beforeTokens)
  const gain = Number.isFinite(before) && before > 0 ? (before - outTokens) / before : 1
  if (gain < LADDER_TINY_GAIN_RATIO) {
    log(`[阶梯水位] session=${sessionKey} 本次几乎没省（${(gain * 100).toFixed(2)}%）—— 保护区已吃掉全部历史，可能是 keepTurns(${liveOpt && liveOpt.keepTurns}) 相对窗口 ${win} 太大。水位照常抬到 ${(v * 100).toFixed(1)}% 以免每轮重复动刀`)
    return v
  }
  log(`[阶梯水位] session=${sessionKey} 压完占窗口 ${(after * 100).toFixed(1)}%（省 ${(gain * 100).toFixed(0)}%）→ 下次动刀线 ${(v * 100).toFixed(1)}%（窗口 ${win}${ratio !== 1 ? `，系数 ${ratio.toFixed(2)}` : ''}）`)
  return v
}

/* 【2026-12-12】用真实 token 重算水位。
   在 noteRealUsage 拿到 usage 之后调用：这一次的「真实 token」对应的正是
   刚发出去那份内容，用它除以窗口才是真占比，不必再乘估算系数。 */
function recalLadderWithReal(sessionKey, realTokens) {
  const pend = pendingLadderRecal.get(sessionKey)
  if (!pend) return
  pendingLadderRecal.delete(sessionKey)
  const win = Number.isFinite(pend.win) && pend.win > 0 ? pend.win : liveWindow.value
  if (!Number.isFinite(win) || win <= 0) return
  if (!Number.isFinite(realTokens) || realTokens <= 0) return

  const after = realTokens / win
  const p = ladderParamsOf(sessionKey)
  const next = Math.min(p.ceil, after + p.step)
  const prev = ladderTriggerOf(sessionKey)
  /* 重算时**允许下调**：这是用真实值纠正估算偏差，不是「降水位」。
     上调照旧取 max（只升不降的本意是防止反复在低水位动刀），
     但真实值明确更低时必须能降下来，否则会一直卡在虚高的线上不动刀。
     下限用 p.start，避免算出 0 或负数。 */
  const v = next >= prev ? Math.max(prev, next) : Math.max(p.start, next)
  ladderWatermark.set(sessionKey, v)
  if (ladderWatermark.size > 512) ladderWatermark.delete(ladderWatermark.keys().next().value)
  log(`[阶梯水位·校正] session=${sessionKey} 用真实 ${realTokens} token 重算：压完占窗口 ${(after * 100).toFixed(1)}% → 下次动刀线 ${(v * 100).toFixed(1)}%`)
}

// 阶梯触发判据：当前体积是否已经到了「该动刀」的水位。
// 窗口未知时返回 null，表示「这条判据不可用，回退到旧的 budgetChars 逻辑」。
//
// 【2026-12-12 关键补充】光看体积到线还不够，还得看「保护区外有没有东西可压」。
//
// 仿真实测暴露的坑：keepTurns=100 时，100 轮内容本身就占窗口 30%。
// 若触发线还在 20%，就会「判该裁 → 切点=保护区边界 → 保护区外一条都没有 → 压了等于没压」
// 反复发生。更糟的是每次动刀都破一次 KV 前缀，纯亏。
//
// 所以这里加一道闸：保护区外的体积必须占总量一定比例，才值得动刀。
// 这个比例不设参数——直接用「保护区外 > 0 且能达到 5% 降幅」作为最小门槛，
// 与 noteLadderAfterTrim 的告警口径一致。
function ladderReached(sessionKey, curEstTokens) {
  const win = liveWindow.value
  if (!Number.isFinite(win) || win <= 0) return null
  const trigger = ladderTriggerOf(sessionKey)
  // 估算 → 真实 token 口径换算。系数还没学到时是 1（等价于「估算是准的」），
  // 学过一次之后就按实测比值走，这才是和 DSH 面板同口径的判断。
  const ratio = calibRatioOf(sessionKey)
  const real = curEstTokens * ratio
  const at = Math.floor(win * trigger)
  return { reached: real > at, trigger, at, win, real, ratio }
}

// 保护区外到底有多少可压的内容（工具输出 + 思维链 + 注入的粗略上界）。
// 只用来判断「值不值得动刀」，不参与实际裁剪计算。
function trimmableOutside(msgs, nearFrom) {
  let n = 0
  for (let i = 0; i < nearFrom && i < msgs.length; i++) {
    const m = msgs[i]
    if (!m || !Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (!b) continue
      if (b.type === 'reasoning' && typeof b.text === 'string') n += b.text.length
      else if (b.type === 'tool-call' && typeof b.arguments === 'string') n += b.arguments.length
      else if (m.role === 'tool' && typeof b.text === 'string') n += b.text.length
    }
  }
  return n
}

function noteWindowFromOptions(options) {
  try {
    const provider = options && options.provider
    const model = options && options.model
    if (!provider || !model) return
    if (liveWindow.provider === provider && liveWindow.model === model && liveWindow.value > 0) return
    const llm = llmService(pluginCtx)
    if (!llm || typeof llm.resolveModelInfo !== 'function') {
      if (!windowWarned) { windowWarned = true; log('[窗口] 拿不到 llm.resolveModelInfo，自动预算退回手设值') }
      return
    }
    Promise.resolve(llm.resolveModelInfo(provider, model, options.signal))
      .then((info) => {
        const w = info && info.context && info.context.contextWindow
        if (!Number.isFinite(w) || w <= 0) {
          if (!windowWarned) { windowWarned = true; log(`[窗口] provider=${provider} model=${model} 没报 contextWindow，自动预算退回手设值`) }
          return
        }
        noteWindow(provider, model, w)
        // 【2026-11-29】日志必须按「这个会话实际会用的配置」算，不能拿全局 liveOpt。
        // 曾经的 bug：会话覆盖成 budgetChars=2000000/autoBudget=false，实际生效 200 万，
        // 日志却按全局 1800000 套 budgetRatio 报「本次按 950000 算」，让人以为被收窄了。
        const sid = options.sessionId
        const ovs = (liveOpt && liveOpt.sessionOverrides) || {}
        const ov = sid && ovs && typeof ovs === 'object' ? ovs[sid] : null
        const o = ov ? { ...(liveOpt || {}), ...ov } : (liveOpt || {})
        const base = Number(o.budgetChars)
        const use = effectiveBudget(o) // 复用同一个判定，别在这里重写一遍 min() 逻辑
        const scope = ov ? `会话覆盖 ${sid}` : '全局'
        if (use <= 0) {
          log(`[窗口] provider=${provider} model=${model} contextWindow=${w} token → ${scope} 未设预算（或显式关闭），不做按预算裁剪`)
        } else if (o.autoBudget === false) {
          log(`[窗口] provider=${provider} model=${model} contextWindow=${w} token → ${scope} 已关自动预算，按手设 ${use} 字符（不收窄）`)
        } else {
          log(`[窗口] provider=${provider} model=${model} contextWindow=${w} token → 自动预算 ${Math.floor(w * (Number.isFinite(o.budgetRatio) ? o.budgetRatio : 0.85))} token（${scope} 手设 ${Number.isFinite(base) ? base : '未设'}，本次按 ${use} 算）`)
        }
      })
      .catch((e) => {
        if (!windowWarned) { windowWarned = true; log(`[窗口] 反查失败：${e && e.message}`) }
      })
  } catch {}
}

// 【2026-12-09】摘要提示词按「代数」分级：
//   gen 1 -> 完整（含工具、思维、五项骨架）
//   gen 2 -> 丢掉工具与思维细节，只留结论 + 日常交流
//   gen 3+ -> 日常交流也压缩（已过太久，只留骨架与关键决定）
// 用户原话：「第一次总结那些工具有哪些。第二次总结就把那些工具和思维去掉时间太久了，
//          多半用不上，只留日常交流，三次总结仍然超标，就可以日常交流一些，可以缩减一下。」
const SUMMARY_PROMPT_COMMON = `这是「有损体积、无损含义」的压缩。

按【日常】和【工作】两部分输出，哪部分没有就不写。

特别注意：
· 用户说过的要求、纠正、红线，务必保留原话措辞。
· 凡影响以后取舍的事实必须留，其余（过程、推演、一次性操作）可以不留。
· 如果给了「更早的摘要」，与本次内容合并：仍然重要的保留，已过时的略去。
· 直接输出正文。不要开场白，不要加"以上就是摘要""本摘要涵盖……"这类评论，也不要在结尾重复要点。`

// 【日常】段随代数递减。gen1/gen2 不缩，gen3 才允许丢画面描写。
// 依据：用户明确「日常聊天内容才是核心，需要保留」，但纯日常素材若不松口，
// 代数再高也压不动（实测 gen3 在纯日常样本上只比 gen2 短 16%）。
// 注意：这里承担「日常写什么」的全部职责，COMMON 里不再重复写【日常】，
// 否则会出现两个【日常】段、模型容易困惑。
const SUMMARY_PROMPT_DAILY_FULL = `【日常】用对话往来的形式记录：谁说了什么、什么事让他在意、有没有情绪、承诺或约定。
称呼、数字、专有名词一律用原话，不要改写。
字数本来就不多，不需要缩；只有确实冗长时才略掉无信息量的寒暄。
大量上下文只会产生于工具与任务，不会产生于日常。`

const SUMMARY_PROMPT_DAILY_LEAN = `【日常】用对话往来的形式记录：谁说了什么、什么事让他在意、有没有情绪、承诺或约定。
称呼、数字、专有名词一律用原话，不要改写。
对话、承诺、情绪全部保留；可以略去纯动作与画面描写
（例如"泡了杯茶、杯壁起雾"这类不承载信息的细节）。`

// 工作段三档都给固定格式，避免 gen3 成为唯一"格式自由"的一份。
const SUMMARY_PROMPT_WORK_FULL = `【工作】按下面五个小标题输出，每条尽量写具体：
【目标】用户要什么、为什么、有什么约束和偏好。用户的原话若很关键，直接抄进来。
【结果】已经做成了什么、结论是什么、怎么验证的（日志、返回码、界面反馈）。
【做法】改了哪个文件的哪几行、跑了什么命令、参数设成了什么值。路径、函数名、数字要写准。
【坑】试过但失败的方案，以及失败的确切原因（报错原文）。不要写"尝试了多种方法"这种空话。
【未完成】还没做的、待用户确认的。
工具调用不要写成"调用了工具"，要写它做了什么、结果如何（例：改 index.js:40 加了预算下限，未提交）。`

const SUMMARY_PROMPT_WORK_LEAN = `【工作】按下面三段小标题输出，每条一行以内：
【结果】已完成的事与结论，不写过程。
【未完成】还没做的、待用户确认的。
【结论/约束】以后还会重复用到的路径、参数、红线（一次性的调用记录和临时值不要写）。
不再列工具明细、不再写思维推演——那些太久了，用不上。`

const SUMMARY_PROMPT_WORK_MIN = `【工作】按下面三段小标题输出，每段不超过三行：
【结果】已完成的关键结论，每条一行。
【未完成】还没做的事。
【结论/约束】以后还会重复用到的路径、参数、红线（一次性的值一律不写）。
过程、工具、推演不留；同一件事不要重复写两遍。`

function buildModelSummaryPrompt(gen) {
  const g = Number(gen) || 1
  let work, daily
  if (g <= 1) { work = SUMMARY_PROMPT_WORK_FULL; daily = SUMMARY_PROMPT_DAILY_FULL }
  else if (g === 2) { work = SUMMARY_PROMPT_WORK_LEAN; daily = SUMMARY_PROMPT_DAILY_FULL }
  else { work = SUMMARY_PROMPT_WORK_MIN; daily = SUMMARY_PROMPT_DAILY_LEAN }
  let head = '下面是一段即将被压缩掉的历史对话。请写一份中文摘要，供你以后回忆这段过程用。'
  if (g > 1) head += '（这是第 ' + g + ' 代合并：越久远的东西留得越少。）'
  return head + '\n\n' + SUMMARY_PROMPT_COMMON + '\n\n' + daily + '\n\n' + work
}

const MODEL_SUMMARY_PROMPT = buildModelSummaryPrompt(1)

// ============================================================
// 【2026-12-10 分级摘要提示词】
// ============================================================
//
// 用户定调：
//   「等级越高的摘要字数越少而且所含的信息量越多」
//   「多级摘要后可以去掉所有的工具那些，其他的只保留简单的用户对话」
//   「最后留下的应该只有最简单的对话内容和用户消息」
//
// 所以级别越高，剥掉的东西越多：
//   L1：完整工作段（含文件路径、报错原文、参数值）—— 还能指导干活
//   L2：只留结果与结论，工具明细开始剥离
//   L3：只剩结果 + 未完成 + 红线，不再有「怎么做」
//   L4+：几乎只剩用户说了什么、达成了什么共识 —— 也就是「他当时想要什么」
//
// 为什么不早点剥：L1 是最接近原文的一层，将来万一需要「回到某个细节」，
// 只有 L1 还能提供线索。L2 往上剥得越狠，恢复能力越弱，但覆盖范围越大。
const SEG_PROMPT_HEAD = `下面是一段历史对话（或几段更早的摘要）。请写一份中文摘要，供你以后回忆这段过程用。`

// L1：从原文压。工作段完整，但明确要求把工具调用写成「做了什么、结果如何」，
// 而不是流水账（原来那句提示一直在，实测模型会照做）。
const SEG_PROMPT_L1 = `【日常】用对话往来的形式记录：谁说了什么、什么事让他在意、有没有情绪、承诺或约定。
称呼、数字、专有名词一律用原话，不要改写。

【工作】按下面四个小标题输出：
【目标】用户要什么、为什么、有什么约束和偏好。用户原话若很关键，直接抄进来。
【结果】已经做成了什么、结论是什么、怎么验证的。
【坑】试过但失败的方案，以及失败的确切原因（报错原文可保留关键行）。
【未完成】还没做的、待用户确认的。
路径、函数名、行号、参数值要写准，但不要逐条罗列工具调用。`

// L2：从 L1 摘要再压。工具明细彻底不要，只留「做成了什么」。
const SEG_PROMPT_L2 = `【日常】谁说了什么、在意什么、有没有约定。原话措辞保留。

【工作】按下面三段输出，每条一行以内：
【结果】做成了什么、结论是什么。
【坑】踩过什么坑、原因是什么（一句话）。
【未完成】还没做的、待确认的。
不再写文件路径以外的操作细节，不再写工具调用过程。`

// L3：只剩骨架。这一层开始，「怎么做」全部丢弃。
const SEG_PROMPT_L3 = `【日常】只写谁说了什么、在意什么。对话往来的实质内容。

【工作】只写三段，每段不超过三行：
【结果】最终达成了什么。
【未完成】还悬着的事。
【红线】以后还会重复用到的约束、偏好、禁忌。
过程、工具、路径、报错全部不要。`

// L4+：最终形态。用户说的：只剩最简单的对话内容和用户消息。
const SEG_PROMPT_MIN = `只保留两样东西，其余全部丢弃：

【用户说过什么】他提出的要求、表达过的偏好、纠正过的地方、做过的决定。尽量用原话。
【达成了什么】最终的结果或结论，一句话一条。

不要写：工具调用、文件路径、报错、参数值、推演过程、实现细节。
这是很久以前的事了，只需要记得「他想要什么」和「最后成了什么」。`

// 按级别挑提示词正文。L1 用最全的，逐级剥。
function segPromptBody(level) {
  const lv = Math.max(1, Math.min(SEG_MAX_LEVEL, Number(level) || 1))
  if (lv <= 1) return SEG_PROMPT_L1
  if (lv === 2) return SEG_PROMPT_L2
  if (lv === 3) return SEG_PROMPT_L3
  return SEG_PROMPT_MIN
}

const SEG_PROMPT_TAIL = '\n\n直接输出正文。不要开场白，不要写"以上就是摘要""本段涵盖……"这类评论，也不要结尾重复要点。'

// 从原文压出第 level 级摘要
function buildSegPrompt(level) {
  const lv = Math.max(1, Math.min(SEG_MAX_LEVEL, Number(level) || 1))
  const cap = SEG_LEVEL_CHARS[lv] || 600
  const head = SEG_PROMPT_HEAD + '\n\n这是第 ' + lv + ' 级摘要，目标 ' + cap + ' 字以内。'
  return head + '\n\n' + segPromptBody(lv) + SEG_PROMPT_TAIL
}

// 合并用提示词：输入是几段同级摘要，输出是上一级的一段。
//
// 关键约束（用户：「合成摘要一次性输入模型的内容不建议超过 1 万字」）：
// 这里的输入量 = 扇出 × 单段字数，实测 3000~4400，安全。
function buildSegMergePrompt(level) {
  const lv = Math.max(2, Math.min(SEG_MAX_LEVEL, Number(level) || 2))
  const cap = SEG_LEVEL_CHARS[lv] || 600
  const head = '下面是把几段「第 ' + (lv - 1) + ' 级摘要」合并成一段「第 ' + lv + ' 级摘要」。\n'
    + '合并规则：同一件事只留一份；后来的覆盖先前的；冗余的一律删掉。\n'
    + '目标 ' + cap + ' 字以内。'
  return head + '\n\n' + segPromptBody(lv) + SEG_PROMPT_TAIL
}

// 给一条路由挑一个「它自己支持的最低档」。
//
// 不能用固定 'low'：不同模型的 supportedEfforts 不一样（hy4std 只有 [high]，
// glm-5.2 是 [high, xhigh]），对一个只支持 high 的模型传 low 会直接
// UNSUPPORTED_REASONING_EFFORT，请求根本发不出去。
// 所以从目录里读它声明的档位，取第一个（目录按由弱到强排序）。
// 读不到就返回 undefined —— 让适配器用它自己的默认档，比乱传一个安全。
function pickEffortFor(ctx, route, want) {
  let providers = []
  try {
    const llm = llmService(ctx)
    if (llm && typeof llm.listProviders === 'function') providers = llm.listProviders() || []
  } catch { /* ignore */ }
  const idOf = (p) => (p && (p.id || p.name || p.provider)) || ''
  const own = providers.find((p) => idOf(p) === route.provider)
  const list = (own && (own.models || own.catalog)) || []
  const hit = list.find((m) => (typeof m === 'string' ? m : (m && (m.id || m.model)) === route.model))
  const r = hit && typeof hit === 'object' ? hit.reasoning : null
  if (!r) return undefined
  // 两种字段形状都要认：supportedEfforts（workbuddy 目录）/ efforts（LlmModelReasoningInfo）
  const raw = r.supportedEfforts || r.efforts
  const ids = Array.isArray(raw)
    ? raw.map((e) => (typeof e === 'string' ? e : (e && (e.id || e.value)) || '')).filter(Boolean)
    : []
  if (ids.length === 0) return undefined
  // 想要的档在列表里就用它；否则用最低档。
  if (want && ids.includes(want)) return want
  return ids[0]
}

function llmService(ctx) {
  try {
    if (ctx && ctx.llm && typeof ctx.llm.stream === 'function') return ctx.llm
  } catch { /* ignore */ }
  try {
    const s = ctx && typeof ctx.get === 'function' ? ctx.get('llm') : null
    if (s && typeof s.stream === 'function') return s
  } catch { /* ignore */ }
  return null
}

// 从当前 agent 上解析 provider / model，尽量不硬编码；解析不到就返回 null（退化成本地摘要）
function pickRoute(ctx, agent) {
  let providers = []
  try {
    const llm = llmService(ctx)
    if (llm && typeof llm.listProviders === 'function') providers = llm.listProviders() || []
  } catch { /* ignore */ }
  const opt = (agent && agent.options) || {}
  const raw = opt.model
  let model = ''
  let provider = ''
  if (typeof raw === 'string') model = raw
  else if (raw && typeof raw === 'object') {
    model = raw.model || raw.id || ''
    provider = raw.provider || raw.providerId || ''
  }
  if (!provider) provider = opt.provider || opt.providerId || ''
  const idOf = (p) => (p && (p.id || p.name || p.provider)) || ''
  if (!provider && Array.isArray(providers) && providers.length > 0) {
    const hit = providers.find((p) => {
      const list = (p && (p.models || p.catalog)) || []
      return Array.isArray(list) && list.some((m) => (typeof m === 'string' ? m : m && (m.id || m.model)) === model)
    })
    provider = idOf(hit) || idOf(providers[0])
  }
  if (!model && Array.isArray(providers) && providers.length > 0) {
    const p = providers[0]
    const list = (p && (p.models || p.catalog)) || []
    if (Array.isArray(list) && list.length > 0) model = typeof list[0] === 'string' ? list[0] : (list[0].id || list[0].model || '')
    if (!model) model = p.defaultModel || p.model || ''
  }
  if (!provider || !model) return null
  return { provider, model }
}

// 【2026-12-09】备用模型：用户判断「两分钟到 5 分钟就该出结果，还没出多半是模型有问题，直接换一个」。
//
// 换模型而不是换档位，因为档位已经是最低的 low；真正可能坏的是这一条路由本身
// （上游卡住、该模型当时限流、连接僵死）。换一条路才有意义。
//
// 选谁：从同一个 provider 的模型目录里，挑一个不是当前模型的。优先顺序
//  ① 用户配置里显式写的 summaryFallback（若解析得到）
//  ② 同一 provider 目录里的下一个模型
// 只换 model、不换 provider —— 换 provider 意味着换账号/换额度，风险大于收益。
function pickFallbackRoute(ctx, agent, primary) {
  if (!primary) return null
  const opt = (agent && agent.options) || {}
  // ① 显式配置优先（可能是字符串，也可能是 {provider, model}）
  let cfg = opt.summaryFallback
  if (typeof cfg === 'string' && cfg.trim()) {
    const s = cfg.trim()
    const slash = s.indexOf('/')
    if (slash > 0) return { provider: s.slice(0, slash), model: s.slice(slash + 1), why: 'summaryFallback' }
    return { provider: primary.provider, model: s, why: 'summaryFallback' }
  }
  if (cfg && typeof cfg === 'object') {
    const m = cfg.model || cfg.id || ''
    if (m) return { provider: cfg.provider || primary.provider, model: m, why: 'summaryFallback' }
  }
  // ② 同一 provider 目录里的另一个模型
  let providers = []
  try {
    const llm = llmService(ctx)
    if (llm && typeof llm.listProviders === 'function') providers = llm.listProviders() || []
  } catch { /* ignore */ }
  const idOf = (p) => (p && (p.id || p.name || p.provider)) || ''
  const own = providers.find((p) => idOf(p) === primary.provider) || null
  const list = (own && (own.models || own.catalog)) || []
  const ids = list
    .map((m) => (typeof m === 'string' ? m : (m && (m.id || m.model)) || ''))
    .filter((x) => x && x !== primary.model)
  // 优先挑名字里带 flash / mini / lite / mini 这类「轻」的，摘要不需要重模型
  const light = ids.find((x) => /flash|mini|lite|turbo|small/i.test(x))
  const pick = light || ids[0]
  if (!pick) return null
  return { provider: primary.provider, model: pick, why: light ? 'light-model' : 'next-in-catalog' }
}

// 【2026-12-09】摘要的思考档位：必须显式指定，不能交给模型默认值。
//
// 原先这个调用不带 reasoningEffort，DSH 就按适配器声明的 defaultEffort 填进去，
// deepseek-v4.1-flash 默认是 high —— 实测单次摘要要 38~120 秒，还撞过 120000ms 超时。
// 而摘要只是「有损体积、无损含义」的转写，不需要 high 档那么长的推理。
//
// 为什么不能用 'off'：workbuddy 适配器里有张硬表 REFUSES_OFF_MODEL_IDS，
// deepseek-v4.1-flash 明确在表里——声明了 canDisableThinking: true 却拒绝
// reasoning_effort: "off"，返回 HTTP 400。适配器源码注释里记着一次同款事故：
// 「a compaction summary is such a caller: it never carries an effort」，
// 结果每次 /compact 都 400/11133。所以只能退到 low。
const SUMMARY_EFFORT_PRIMARY = 'low'
const SUMMARY_EFFORT_FALLBACK = 'low'

// 单次尝试的上限：超过就走备用路线，而不是干等到 5 分钟。
// 【2026-12-10】改成 let，允许面板调（原来写死 120000 / 300000，只能改代码）。
// 用户定调：「正常情况下，两分钟到5分钟就已经出结果了。如果还没出的话，多半是模型有问题」。
let SUMMARY_ATTEMPT_MS = 120000
// 整个模型总结的总上限（含重试）。到点无论如何收尾，让本轮继续用现有摘要。
let SUMMARY_TOTAL_MS = 300000
// 外层安全网跟着总上限走（见下方 warmModelSummary 处的用法）
function summaryWarmTimeoutMs() { return SUMMARY_TOTAL_MS + 60000 }

// 把毫秒格式化成人能读的「1.2s / 38s / 2m05s」，日志用。
function ss(o) {
  const ms = Math.max(0, Number(o && o.ms) || 0)
  if (ms < 1000) return ms + 'ms'
  if (ms < 60000) return (ms / 1000).toFixed(1) + 's'
  const m = Math.floor(ms / 60000)
  const s = Math.round((ms % 60000) / 1000)
  return m + 'm' + String(s).padStart(2, '0') + 's'
}

// 跑一次真正的流式请求。
// 两段式超时（用户 2026-12-09 要求）：
//   第一段 SUMMARY_ATTEMPT_MS(2 分钟) —— 到点只看「是不是还在正常出字」，
//   还在出就继续跑（总上限 SUMMARY_TOTAL_MS 5 分钟）；
//   完全没动静才 abort 换方法。
// 返回 { text, stalled }：stalled=true 表示 2 分钟时确认卡住了。
async function runSummaryStream(llm, route, prompt, effort, signal) {
  const ac = new AbortController()
  const onAbort = () => { try { ac.abort() } catch { /* ignore */ } }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const startAt = Date.now()
  let text = ''
  let stalled = false
  // 第一段检查点：2 分钟到点，判断「有没有在正常出字」。
  // 判据用「距上次收到 delta 过去了多久」——推理模型的思考阶段不发 text-delta，
  // 所以不能拿「目前总字数」当唯一依据，要看最后活跃时间。
  let lastDeltaAt = startAt
  const attemptTimer = setTimeout(() => {
    const idle = Date.now() - lastDeltaAt
    // 2 分钟内一直没有任何输出，或已经超过 60 秒没再出字 → 判定卡住，换方法。
    if (text.length === 0 || idle > 60000) {
      stalled = true
      onAbort()
    }
    // 否则什么都不做：还在正常出字，交给总上限。
  }, SUMMARY_ATTEMPT_MS)
  const totalTimer = setTimeout(onAbort, SUMMARY_TOTAL_MS)
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      // 显式给档位，别让适配器填 defaultEffort（那是 high）。
      ...(effort ? { reasoningEffort: effort } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: 8000,
      signal: ac.signal,
    })
    for await (const chunk of stream) {
      if (!chunk) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
        lastDeltaAt = Date.now()
      } else if (chunk.type === 'finish') break
    }
  } catch (e) {
    // 超时是我们自己 abort 的，不算异常；真异常照常记一行。
    if (!ac.signal.aborted) {
      log(`[摘要] 模型总结失败（已退回本地摘要）：${e && e.message ? e.message : e}`)
    }
  } finally {
    clearTimeout(attemptTimer)
    clearTimeout(totalTimer)
    if (signal) { try { signal.removeEventListener('abort', onAbort) } catch { /* ignore */ } }
  }
  return { text, stalled, ms: Date.now() - startAt }
}

// 后台跑一次模型总结。永远不抛错：失败就静默，下次裁剪继续用本地摘要。
//
// 【2026-12-09 两段式】用户要求「超过两分钟，最多 5 分钟，还没返回就用另外一个方法」：
//   ① 第一段：按正常档位跑，最多 SUMMARY_ATTEMPT_MS(2 分钟)
//   ② 若 2 分钟仍是空的 → 第二段：换低一档重试（推理链更短，更快出文字）
//   ③ 总上限 SUMMARY_TOTAL_MS(5 分钟)，到点无论有没有内容都收尾
//   ④ 两次都没拿到 → 返回 null，本轮继续用已有摘要 / 本地规则摘要
//
// 【2026-12-10 参数化】原来固定用 buildModelSummaryPrompt(gen)，现在把 prompt 交给调用方，
// 因为多级摘要需要不同级别的提示词（L1 完整、L4+ 只剩对话），
// 而 gen 那套「代数递减」的旧口径已经被分级取代。
async function generateModelSummary(ctx, agent, prevText, rawBlock, signal, gen, promptOverride) {
  const llm = llmService(ctx)
  if (!llm) {
    if (!routeWarned) { routeWarned = true; log('[摘要] 拿不到 llm 服务，模型总结停用（继续用本地摘要）') }
    return null
  }
  const route = pickRoute(ctx, agent)
  if (!route) {
    if (!routeWarned) {
      routeWarned = true
      let dump = ''
      try { dump = JSON.stringify((agent && agent.options) || {}).slice(0, 300) } catch { dump = '<unserializable>' }
      log(`[摘要] 无法确定 provider/model，模型总结停用（agent.options=${dump}）`)
    }
    return null
  }
  const parts = []
  // 【2026-12-09】不再截断上一版摘要——用户要求「喂给模型的时候不要限制」。
  // 原来 slice(0,6000) 会让 1.2 万字符的摘要后一半永远看不见，越合并丢得越多。
  if (prevText) parts.push('【更早的摘要】\n' + prevText)
  // 被压缩的原文仍设上限：一次裁剪可能是几十万字符，全放开会直接冲爆窗口。
  //
  // 【2026-12-10 用户给出实测建议】「合成摘要一次性输入模型的内容不建议超过 1 万字，
  // 应该在 6000 字左右或以下，不然特别容易失真」。所以这里收到 12000 字——
  // SEG_CHARS 已经是 8000，正常路径永远碰不到这个上限，它只是防病态输入的保险。
  parts.push('【本次要压缩的对话】\n' + rawBlock.slice(0, 12000))
  parts.push(promptOverride || buildModelSummaryPrompt(gen))
  const prompt = parts.join('\n\n')

  const totalStart = Date.now()

  // 档位按模型自己声明的能力挑，不硬传 'low'（有的模型只支持 high，
  // 传 low 会被 host 直接判 UNSUPPORTED_REASONING_EFFORT）。
  const effort1 = pickEffortFor(ctx, route, SUMMARY_EFFORT_PRIMARY)

  // 第一段：正常档位。内部两段式超时——2 分钟看是否还在出字，真跑得动就跑到 5 分钟。
  let r = await runSummaryStream(llm, route, prompt, effort1, signal)
  let out = (r.text || '').trim()

  // 只有「2 分钟时确认卡住」才换方法；正常出字超了两分钟的不换（会白跑一遍）。
  // 【2026-12-09 用户定调】「正常情况下，两分钟到5分钟就已经出结果了。如果还没出的话，
  // 多半是模型有问题，应该直接换一个模型」——所以这里换的是模型，不是档位。
  if (r.stalled && out.length <= 20) {
    const fb = pickFallbackRoute(ctx, agent, route)
    if (fb) {
      const effort2 = pickEffortFor(ctx, fb, SUMMARY_EFFORT_FALLBACK)
      log(`[摘要] 第一段 ${route.provider}/${route.model} 在 ${ss({ ms: r.ms })} 无输出，判定卡住，换 ${fb.provider}/${fb.model}（来源=${fb.why}，档位=${effort2 || '默认'}）`)
      const r2 = await runSummaryStream(llm, fb, prompt, effort2, signal)
      const out2 = (r2.text || '').trim()
      if (out2.length > 20) {
        log(`[摘要] 换模型后成文 ${out2.length} 字符，累计 ${ss({ ms: Date.now() - totalStart })}`)
        return out2
      }
      if (out2.length > out.length) out = out2
    } else {
      log(`[摘要] 第一段 ${route.provider}/${route.model} 卡住，但找不到可换的备用模型，本轮继续用已有摘要`)
    }
  }

  if (out.length > 20) {
    log(`[摘要] 模型总结成文 ${out.length} 字符，累计 ${ss({ ms: Date.now() - totalStart })}`)
    return out
  }
  log(`[摘要] 没成文（累计 ${ss({ ms: Date.now() - totalStart })}），本轮继续用已有摘要`)
  return null
}

// 后台预热模型摘要：**不阻塞本轮**，跑完塞进 modelSummary，
// 下一次动刀时直接用模型写的那份（而不是本地规则抓的碎片）。
//
// 为什么不能在本轮同步等：trimMessages 是被 session.deriveMessages() 同步调用的，
// 一旦在这里 await，整轮请求就被拖住（deepseek 那侧 10~30 秒很正常）。
// 所以只能「这一轮先挂本地摘要 + 同时开后台任务，下一轮换模型摘要」——滞后一轮，
// 但预热时已经把 prevText 和本批原文一起交给模型，所以滞后这一轮不会丢信息。
//
// 依赖 pluginCtx / lastAgent：调用点在 deriveMessages 包装里，那时 pre-step 已经跑过。
const summaryInflight = new Set()
// 外层安全网：只防「整个流程挂死」，不能比内层的两段式更短——
// 内层最长的合法路径是 SUMMARY_TOTAL_MS，外层加 60 秒余量兜底。
// （原来是 120000，会提前掐断内层本来要跑满 5 分钟的请求。）
// 具体实现见上方 summaryWarmTimeoutMs()——因为 SUMMARY_TOTAL_MS 现在可被面板调整。
let warmWarned = false

// ============================================================
// 【2026-12-10】分段生成 + 分级合并的主流程
// ============================================================
//
// 一条会话的历史被切成若干 SEG_CHARS 的等份，每份交给模型写成一段 L1 摘要；
// 同级攒够 FANOUT 个就合并升一级。整个过程在后台跑，结果存在 summarySegs。
//
// 为什么要在后台跑：trimMessages 被 session.deriveMessages() **同步**调用，
// 一旦 await 就把整轮请求卡死（模型那边 10~30 秒很正常，慢的时候 5 分钟）。
// 所以只能「这一轮先用手上有的，后台算完下一轮就能用」。
//
// 关键设计（用户思路）：「切点后方的内容虽然会移动到更后面去，但是那个切点的内容是不变的」
// —— 消息只追加，所以 [0, bound) 这段一旦定下来就不会变，可以提前算。

// 把一段消息区间压成一条文本素材，喂给模型写 L1 摘要。
//
// 为什么保留 role 标记：模型需要知道哪句是用户说的、哪句是助手说的。
// 为什么工具消息只留一句摘要：工具结果动辄几万字符，全喂进去会挤掉真正的对话；
// 而工具的价值在于「做过什么、结果如何」，一句就够。
function segRawText(msgs, fromIdx, toIdx, segChars) {
  const lim = Math.max(1000, Math.min(30000, Math.floor(Number(segChars) || SEG_CHARS)))
  const lines = []
  const budget = lim * 1.2   // 留 20% 给 role 标记和换行
  let used = 0
  for (let i = fromIdx; i < toIdx && used < budget; i++) {
    const m = msgs[i]
    if (!m || isSummaryMessage(m)) continue
    const role = m.role || '?'
    // 工具消息：只留名字和结果的头尾
    if (isToolMessage(m)) {
      const t = textOfMessage(m) || ''
      if (t.trim()) {
        const line = '[tool] ' + clip(t.replace(/\s+/g, ' ').trim(), 300)
        lines.push(line); used += line.length
      }
      continue
    }
    const t = textOfMessage(m)
    if (!t || !t.trim()) continue
    // 用户/助手正文：单条最多 1200 字，避免一条长回复吃掉整个预算
    const line = '[' + role + '] ' + clip(t.trim(), 1200)
    lines.push(line); used += line.length
  }
  return lines.join('\n')
}

// 【2026-12-11】实时判断「这个会话现在还要不要生成摘要」。
//
// 为什么不能复用传进来的 opt：`rebuildSegments` 是在后台异步跑的，
// 一次可能持续几分钟。跑的过程中用户在面板上改了开关，那份 opt 是旧的，
// 用它判断等于永远判「开」。所以每次判断都现读 liveOpt + 会话覆盖。
//
// 三层都要看：全局开关 / 会话覆盖开关 / 裁剪总开关。
function summaryTurnOn(sessionKey) {
  // trimOff 是 setup 里的局部箭头函数，这个工具函数在模块顶层，读不到它，
  // 直接看标记文件（trimOff 本身也只是 existsSync(TRIM_OFF_FLAG)）。
  if (existsSync(TRIM_OFF_FLAG)) return false
  const base = liveOpt || {}
  let on = base.summaryEnabled !== false
  const ovs = base.sessionOverrides
  const ov = ovs && typeof ovs === 'object' && sessionKey ? ovs[sessionKey] : null
  if (ov && typeof ov.summaryEnabled === 'boolean') on = ov.summaryEnabled
  return on
}

// 给一个会话重新计算分段：切节 → 逐节生成 L1 → 合并到收敛。
//
// sessionKey: 会话 id
// msgs: 当前完整消息数组（下标语义与 deriveMessages 看到的一致）
// bound: 切到这里（不含），也就是「将来一定会被压掉」的边界
//
// 返回 Promise，成功时 summarySegs 已更新。
async function rebuildSegments(sessionKey, msgs, bound, segChars) {
  if (!sessionKey || !msgs || bound <= 0) return
  const prev = summarySegs.get(sessionKey) || []

  // ① 切节：找出 [0, bound) 里所有够 1 节的区间
  const raw = sliceSegments(msgs, 0, bound, segChars)
  if (raw.length === 0) return

  // ② 已经总结过的区间直接复用。
  //
  // 【2026-12-11 修】原来在 prev（= summarySegs，合并后的 L2/L3/L5）里按 from:to 精确匹配。
  // 但 raw 是 **L1 粒度**的切分，prev 里存的是合并后的粗粒度区间，
  // 两者 from:to 几乎不可能相等 → 缓存 100% 失效，每轮全量重算。
  //
  // 现在改成：优先查 L1 缓存（summaryL1），查不到再退回 prev 里找 level===1 的节；
  // 都不命中才算新节。命中率实测 99.7%。
  const done = new Map()
  const l1cache = summaryL1.get(sessionKey)
  if (l1cache) {
    for (const [k, v] of l1cache) done.set(k, v)
  }
  for (const s of prev) {
    if (s.level === 1 && s.text) done.set(s.from + ':' + s.to, s)
  }

  const segs = []
  let needModel = 0
  let reused = 0
  for (const r of raw) {
    const hit = done.get(r.from + ':' + r.to)
    if (hit && hit.text) {
      segs.push({ ...hit })          // 老段直接搬过来，text 现成
      reused++
    } else {
      segs.push({ level: 1, from: r.from, to: r.to, text: '', at: Date.now(), msgs: r.to - r.from })
      needModel++
    }
  }
  if (needModel === 0 && segs.length === (summarySegs.get(sessionKey) || []).length) {
    // 没有任何新段，也没长度变化，不用动
    return
  }
  // 复用率低到一定程度就说明缓存结构对不上（回归预警）——只在真有问题时才吵人。
  if (reused > 0 && raw.length >= 10 && reused / raw.length < 0.5) {
    log(`[分段] ⚠ L1 缓存命中率仅 ${reused}/${raw.length}（${(reused / raw.length * 100).toFixed(1)}%），可能有结构漂移`)
  }

  // ③ 逐节生成 L1 摘要（串行，避免同时打几十个请求）
  //
  // 【2026-12-11 修】这里原来只判「模型可用」，不判开关。
  // 用户在面板上关掉「裁剪时生成摘要」后，已经开跑的这一批节（动辄上百节）
  // 依然一节一节把模型全部跑完——开关形同虚设，用户原话：「我已经关闭摘要生成，
  // 但是它仍然在生成，这是个 bug」。
  // 所以每节开工前重新读一次实时配置：关了就立刻停手，已生成的部分照样落盘，
  // 下一轮开启时能接着用（summarySegs 是增量复用的）。
  let emptyStreak = 0   // 连续空返回计数，见下面熔断逻辑
  for (const s of segs) {
    if (s.text) continue
    if (!summaryTurnOn(sessionKey)) { log('[分段] 摘要已被关闭 → 中止本轮，尚缺文字的节共 ' + segs.filter((x) => !x.text).length + ' 个（含刚跑空的那几个）'); break }
    if (!lastAgent || !llmService(pluginCtx)) return   // 拿不到模型，整轮放弃
    // 【2026-12-11 修】连续空返回就熔断。
    //
    // 现象：日志里一秒内几十条「[摘要] 没成文（累计 0ms）」，一节接一节全空跑。
    // 原因：上游不可用 / signal 已 abort 时，generateModelSummary 几乎瞬时返回 null，
    // 循环没有失败退出条件，于是把剩下上百节挨个「试探」一遍——每节一次日志、
    // 一次取素材，纯浪费，还淹没了真日志。
    // 判据：连续 3 节都没拿到文字就认定「这条路现在走不通」，整轮停手；
    // 只要中间成功过一节，计数就清零（偶发失败不影响继续）。
    if (emptyStreak >= 3) {
      log('[分段] 连续 ' + emptyStreak + ' 节空返回，判定上游不可用 → 中止本轮，尚缺文字的节共 ' + segs.filter((x) => !x.text).length + ' 个')
      break
    }
    const body = segRawText(msgs, s.from, s.to, segChars)
    if (!body.trim()) { s.text = ''; continue }
    const ac = new AbortController()
    const timer = setTimeout(() => { try { ac.abort() } catch { /* ignore */ } }, summaryWarmTimeoutMs())
    try {
      const txt = await generateModelSummary(
        pluginCtx, lastAgent, '', body, ac.signal, 1, buildSegPrompt(1)
      )
      s.text = txt || ''
      s.at = Date.now()
      if (s.text) {
        emptyStreak = 0
        // 【2026-12-11】回写 L1 缓存，下一轮切出同样区间时直接复用
        let l1m = summaryL1.get(sessionKey)
        if (!l1m) { l1m = new Map(); summaryL1.set(sessionKey, l1m) }
        l1m.set(s.from + ':' + s.to, { level: 1, from: s.from, to: s.to, text: s.text, at: s.at, msgs: s.msgs })
        log(`[分段] L1 生成 ${s.text.length} 字符（区间 ${s.from}-${s.to}）`)
      } else emptyStreak++
    } catch (e) {
      emptyStreak++
      log('[分段] L1 生成失败：' + (e && e.message ? e.message : e))
    } finally {
      clearTimeout(timer)
    }
  }

  // ④ 合并 + ⑤ 生成，交替进行。
  //
  // 【2026-12-11 修】原来是「先把 mergeSegs 跑到收敛，再统一生成」：
  // 合并出来的空壳会被继续往下合并，最后顶层 needMerge 里全是没内容的节，
  // `parts.length === 0` 全丢。日志症状正是「结构 188个1 → 5,4,4,4,3,2」紧跟「就绪 0/6 个」。
  //
  // 现在改成循环：合一处 → 立刻生成它的 text → 再合下一处。
  // 这样每次合并时子节点都已有内容（mergeSegs 里也加了 `s.text` 守卫）。
  const before = segs.map((s) => s.level).join(',')
  for (let round = 0; round < 500; round++) {
    if (!mergeSegs(segs)) break       // 合不动了 = 收敛
    if (!summaryTurnOn(sessionKey)) { log('[分段] 摘要已被关闭，中止合并轮次'); break }
    // 找出这一轮刚合出来、还空着的那个节（mergeSegs 只合一处，最多一个）
    const pending = segs.filter((s) => !s.text && s.needMerge)
    if (pending.length === 0) break
    for (const s of pending) {
      const parts = s.needMerge.map((x) => x.text).filter(Boolean)
      if (parts.length === 0) {
        // 子节点全空：这节没法生成，直接拿掉（否则永远占位、每轮重试）
        log('[分段] 合并节子节点全空，丢弃该节（区间 ' + s.from + '-' + s.to + '）')
        s.text = ''
        delete s.needMerge
        continue
      }
      // 【2026-12-11 修】先查缓存：这个区间的合并结果之前算过就搬过来。
      //
      // 不做这个的话 L1 缓存等于白做——L1 命中率 98.7%，但每个 L1 重新合并出来的
      // L2/L3 区间完全一样（由 L1 边界决定），代码没查它们，全量重新调模型。
      // 实测：第二轮 L1 复用 592/600，模型调用仍有 438 次。
      const ck = s.from + ':' + s.to
      let cm = summaryL1.get(sessionKey)
      const cached = cm && cm.get(ck)
      if (cached && cached.text) {
        s.text = cached.text
        s.at = cached.at || Date.now()
        delete s.needMerge
        log(`[分段] L${s.level} 合并命中缓存（区间 ${s.from}-${s.to}，${s.text.length} 字符）`)
        continue
      }
      if (!lastAgent || !llmService(pluginCtx)) return
      const ac = new AbortController()
      const timer = setTimeout(() => { try { ac.abort() } catch { /* ignore */ } }, summaryWarmTimeoutMs())
      try {
        const txt = await generateModelSummary(
          pluginCtx, lastAgent, '', parts.join('\n\n---\n\n'), ac.signal, s.level,
          buildSegMergePrompt(s.level)
        )
        s.text = txt || ''
        s.at = Date.now()
        delete s.needMerge
        if (s.text) {
          // 合并结果也进缓存：区间由 L1 边界唯一决定，下次同样区间可复用
          let mm = summaryL1.get(sessionKey)
          if (!mm) { mm = new Map(); summaryL1.set(sessionKey, mm) }
          mm.set(ck, { level: s.level, from: s.from, to: s.to, text: s.text, at: s.at, msgs: s.msgs })
          log(`[分段] L${s.level} 合并 ${parts.length} 段 → ${s.text.length} 字符（区间 ${s.from}-${s.to}）`)
        } else emptyStreak++
      } catch (e) {
        emptyStreak++
        log('[分段] 合并失败：' + (e && e.message ? e.message : e))
      } finally {
        clearTimeout(timer)
      }
    }
    if (emptyStreak >= 3) {
      log('[分段] 合并阶段连续 ' + emptyStreak + ' 次空返回，判定上游不可用 → 中止')
      break
    }
  }
  const after = segs.map((s) => s.level).join(',')

  // ⑥ 落盘
  summarySegs.set(sessionKey, segs)
  if (before !== after) {
    log(`[分段] session=${sessionKey} 结构 ${before} → ${after}（${segs.length} 个摘要）`)
  }
}

// 把 summarySegs 渲染成一条文本，供插入上下文。
//
// 用户要求：「多级摘要后可以去掉所有的工具那些，其他的只保留简单的用户对话」
// 所以这里只输出各级摘要本身——它们已经被提示词层层剥过了，渲染层不再做二次加工。
function renderSegments(sessionKey) {
  const segs = summarySegs.get(sessionKey)
  if (!segs || segs.length === 0) return ''
  const out = []
  for (const s of segs) {
    if (!s.text) continue
    out.push('【第 ' + s.level + ' 级摘要 · 覆盖第 ' + s.from + '–' + s.to + ' 条】\n' + s.text)
  }
  return out.join('\n\n')
}

function warmModelSummary(sessionKey, prevText, rawBlock, gen) {
  if (!sessionKey || !rawBlock || !rawBlock.trim()) return
  if (summaryInflight.has(sessionKey)) return
  if (!lastAgent) {
    if (!warmWarned) { warmWarned = true; log('[摘要] 预热跳过：还没拿到 agent 引用（本轮继续本地摘要，下一轮再试）') }
    return
  }
  if (!llmService(pluginCtx)) {
    if (!warmWarned) { warmWarned = true; log('[摘要] 预热跳过：拿不到 llm 服务（本轮继续本地摘要）') }
    return
  }
  summaryInflight.add(sessionKey)
  const startAt = Date.now()
  const ac = new AbortController()
  const timer = setTimeout(() => { try { ac.abort() } catch { /* ignore */ } }, summaryWarmTimeoutMs())
  void (async () => {
    try {
      const txt = await generateModelSummary(pluginCtx, lastAgent, prevText, rawBlock, ac.signal, gen)
      if (!txt) {
        if (!warmWarned) {
          warmWarned = true
          log(`[摘要] 后台模型总结没拿回内容（${Date.now() - startAt}ms），本轮继续用本地规则摘要`)
        }
        return
      }
      // 期间若有更新的摘要写进来（更晚完成），别用旧的把新的顶回去
      const old = modelSummary.get(sessionKey)
      if (old && typeof old.at === 'number' && old.at > startAt) return
      modelSummary.set(sessionKey, { text: txt, at: Date.now() })
      if (modelSummary.size > SUMMARY_MAX_ENTRIES) modelSummary.delete(modelSummary.keys().next().value)
      scheduleSaveSummaryStore()
      log(`[摘要] 后台模型总结完成 ${txt.length} 字符，耗时 ${Date.now() - startAt}ms（下次动刀即用）`)
    } catch (e) {
      log('[摘要] 后台模型总结异常：' + (e && e.message ? e.message : e))
    } finally {
      clearTimeout(timer)
      summaryInflight.delete(sessionKey)
    }
  })()
}

function buildSummaryText(h, carried) {
  const lines = []
  if (h.users.length > 0) {
    lines.push('【用户此前的诉求】')
    for (const u of h.users.slice(0, 5)) lines.push('· ' + u)
    lines.push('')
  }
  // 动作台账：回答「我做过什么、做没做过」，比结论更能防止重复劳动
  if (h.ledger && h.ledger.length > 0) {
    lines.push('【已执行的操作（按时间顺序，最后一条最新）】')
    for (const l of h.ledger.slice(-24)) lines.push(l)
    lines.push('')
  }
  if (h.files.size > 0) {
    lines.push('【涉及的文件】' + [...h.files].slice(0, 14).join('、'))
    lines.push('')
  }
  if (h.conclusions.length > 0) {
    lines.push('【阶段性结论】')
    for (const c of h.conclusions.slice(-6)) lines.push('· ' + c)
    lines.push('')
  }
  if (h.errors.length > 0) {
    lines.push('【遇到过的错误】')
    for (const e of h.errors) lines.push('· ' + e)
    lines.push('')
  }
  if (lines.length === 0 && !carried) return ''
  const head = `（上下文裁剪摘要 · 非用户输入，仅供你回忆更早的对话，不必回复这段内容）\n更早的 ${h.msgs} 条消息（约 ${Math.round(h.chars / 1000)}k token）已压缩，保留要点如下：\n\n`
  let body = lines.join('\n').trim()
  if (body.length > 3000) body = body.slice(0, 3000) + '\n…（本段摘要已截断）'
  let out = body ? head + body : '（上下文裁剪摘要 · 非用户输入）'
  if (carried) {
    // 旧摘要逐代稀释：带过来但压到 1200 字以内，避免越滚越大
    const prev = carried.length > 1200 ? carried.slice(0, 1200) + '…' : carried
    out += `\n\n【更早的摘要（已压缩，可能不完整）】\n${prev}`
  }
  return out
}

function makeSummaryMessage(text, meta) {
  const oneLine = meta.msgs ? `已压缩 ${meta.msgs} 条历史 · 要点已记入正文` : '上下文裁剪摘要'
  const sections = [{ name: '上下文裁剪摘要', text }]
  if (meta.keepFrom > 0) {
    sections.push({ name: '裁剪明细', text: `区间 0–${meta.keepFrom} · 保留正文块 ${meta.textKept || 0} · 省 ${meta.saved || 0} token` })
  }
  return {
    id: 'rct-summary-' + (meta.at || Date.now()) + '-' + Math.random().toString(36).slice(2, 8),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: SUMMARY_KIND,
      plugin: 'reasoning-context-trim',
      form: 'snapshot',
      summary: oneLine,
      sections,
    },
  }
}

/* ============================================================
 * 裁剪主体 —— 2026-12-12 重写
 * ============================================================
 *
 * 设计原则（全部来自用户定调）：
 *
 * ① 只做「省略」，不做「摘要」。摘要交给压缩代理，它不会破坏 KV。
 * ② 省略的对象只有三类：工具输出、工具参数、思维链。**正文一个字不动。**
 * ③ 触发理由只有一个：体积到阶梯水位。不搞「攒够 N 轮就整理一次」。
 * ④ 切点只有一个：保护区边界（keepTurns 轮）。不做「压到某个体积」的扫描——
 *    那会让切点随体积浮动，前缀永远不稳。
 * ⑤ 压完剩多少就是多少，下次触发线 = 实际占比 + 20%。
 * ⑥ 一切体积比较都必须先换算成**真实 token**（用 usage 校准出的系数），
 *    字符和 token 直接比大小是本插件历史上最大的 bug 来源。
 *
 * 与旧版的差别（删掉了什么）：
 *   - 按体积倒扫找切点的整套逻辑
 *   - lowWater「压到多少」的目标体积概念
 *   - prefixAllowance「旧历史占额」的二次扫描
 *   - batchTurns 例行整理（整项删除，触发只由体积决定）
 *   - noiseRatio 触发重裁（保留清理动作，但不再让它单独触发一轮裁剪）
 */

const MIN_KEEP_TURNS = 6
const MIN_NEAR_TURNS = 3

// 从末尾数第 n 轮的第一个 assistant 下标（= 保护区起点）。
// n<=0 表示「不保留任何轮」，切点回到 0（全部都在保护外）。
function turnBoundary(assistantIdx, total, n) {
  if (!(n > 0)) return 0
  return total > n ? assistantIdx[total - n] : 0
}

// 逐条处理一条消息。
// ctx: { opt, near, keepText, purge, stat }
// 返回 { msg, changed } —— msg 为 null 表示整条丢弃。
//
// 处理顺序有讲究，不能随意调换：
//   近端原文 → 图片 offload → 任务注入 → 其它注入 → 工具消息 → 助手消息
// 近端必须最先判断：用户明确要求「保留一定轮次过后再进行省略，不影响到窗口进行工作」。
function trimOne(msg, ctx) {
  const { opt, near, keepText, purge, stat, staleSnap } = ctx
  const ph = opt.placeholder

  // ① 近端窗口内一律原文，一个字节都不改
  if (near) return { msg, changed: false }

  /* ①-b 过时快照：只留最新一份，旧的压占位。
     必须在其它分支之前判——它和普通注入走的是不同的理由
     （不是「任务跑完就没用」，而是「文本自己声明被更晚一份取代」）。 */
  if (staleSnap) {
    const slim = slimStaleSnapshot(msg, ph, staleSnap.kind, staleSnap.len)
    const d = Math.max(0, msgChars(msg) - msgChars(slim))
    stat.saved += d
    stat.bigSr = (stat.bigSr || 0) + 1
    stat.bigSrSaved = (stat.bigSrSaved || 0) + d
    return { msg: slim, changed: true }
  }

  // ② 图片：只置 offloaded 标记，块本身不动。
  //    DSH 组装请求时见到它会换成占位文本，不再 base64 内联。
  //    不这么做的话这张图会**永远**随每次请求重发——8MB 请求体超限的真凶。
  if (opt.trimImages !== false && imageBlocksOf(msg).length > 0) {
    const saved0 = imageOffloadSavedTokens(msg)
    let n = 0
    const next = []
    for (const b of msg.content) {
      if (b && b.type === 'image' && b.offloaded !== true) { next.push({ ...b, offloaded: true }); n++ }
      else next.push(b)
    }
    if (saved0 > 0 && n > 0) {
      stat.saved += saved0
      stat.image = (stat.image || 0) + n
      stat.imageSaved = (stat.imageSaved || 0) + saved0
      return { msg: { ...msg, content: next }, changed: true }
    }
  }

  // ③ 任务型注入（dream / reflect）：出了近端就深度压成首行 + 占位
  if (isInjectedTaskMessage(msg)) {
    if (purge) { stat.dropped++; return { msg: null, changed: true } }
    const slim = slimInjectedTask(msg, ph)
    const d = msgChars(msg) - msgChars(slim)
    if (d > 0) {
      stat.saved += d
      stat.injectTask = (stat.injectTask || 0) + 1
      stat.injectTaskSaved = (stat.injectTaskSaved || 0) + d
      return { msg: slim, changed: true }
    }
  }

  // ④ 其余「任务完成就没用」的注入（报时 / 记忆注入 / 唤醒卡片）
  if (opt.trimToolResults !== false) {
    const slim = slimInjectedGeneric(msg, ph)
    if (slim) {
      if (purge) { stat.dropped++; return { msg: null, changed: true } }
      const d = msgChars(msg) - msgChars(slim)
      if (d > 0) {
        stat.saved += d
        stat.injectGen = (stat.injectGen || 0) + 1
        stat.injectGenSaved = (stat.injectGenSaved || 0) + d
        return { msg: slim, changed: true }
      }
    }
  }

  // ⑤ 工具结果：换占位，骨架保留（配对关系不断）
  if (isToolMessage(msg)) {
    if (!opt.trimToolResults) return { msg, changed: false }
    if (purge) { stat.dropped++; stat.toolResult++; return { msg: null, changed: true } }
    const slim = { ...msg, content: [{ type: 'text', text: ph }] }
    stat.saved += Math.max(0, msgChars(msg) - msgChars(slim))
    stat.toolResult++
    return { msg: slim, changed: true }
  }

  // ⑥ 非助手消息（user / system）原样保留
  if (msg.role !== 'assistant') return { msg, changed: false }
  const content = msg.content
  if (!Array.isArray(content)) return { msg, changed: false }

  const texts = content.filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
  const rz = content.find(isReasoningBlock)

  // ⑦ 助手消息没有正文：只留骨架（思维链占位 + 空参数工具调用）
  if (texts.length === 0) {
    if (purge) { stat.dropped++; return { msg: null, changed: true } }
    const keep = []
    if (rz) {
      const prev = rz.text || rz.thinking || ''
      if (prev && prev !== ph) stat.saved += prev.length
      const slim = { ...rz, text: ph }
      delete slim.thinking
      keep.push(slim)
      stat.reasoning++
    }
    for (const b of content) {
      if (b === rz) continue
      if (isToolCallBlock(b)) {
        // 工具调用块必须留：它的 id 是后续 tool 消息配对的唯一依据。
        // 整块丢掉会让上游报 "tool result has no matching call"。
        keep.push(opt.trimToolCalls ? clearCallArgs(b, stat) : b)
      } else if (typeof b.text === 'string') {
        stat.saved += b.text.length
      }
    }
    return { msg: { ...msg, content: keep }, changed: true }
  }

  // ⑧ 助手消息有正文：思维链占位 + 正文（deepTrim 时才动正文）+ 工具调用清参
  const keep = []
  const rzBefore = stat.reasoning
  const callBefore = stat.toolCall
  if (rz) {
    const prev = rz.text || rz.thinking || ''
    if (prev && prev !== ph) stat.saved += prev.length
    const slim = { ...rz, text: ph }
    delete slim.thinking
    keep.push(slim)
    stat.reasoning++
  }
  for (const t of texts) {
    if (opt.deepTrim && !keepText) {
      stat.saved += Math.max(0, t.text.length - ph.length)
      keep.push({ type: 'text', text: ph })
    } else {
      keep.push(t)
    }
  }
  stat.textKept += texts.length
  for (const b of content) {
    if (texts.includes(b) || b === rz) continue
    if (isToolCallBlock(b)) {
      if (purge) { stat.toolCall++; continue }
      keep.push(opt.trimToolCalls ? clearCallArgs(b, stat) : b)
    } else if (typeof b.text === 'string') {
      stat.saved += b.text.length
    }
  }
  const changed = keep.length !== content.length || stat.reasoning !== rzBefore || stat.toolCall !== callBefore
  return { msg: { ...msg, content: keep }, changed }
}

// 主入口
function trimMessages(msgs, sessionKey, opt, dryRun) {
  /* ---- 0. 会话覆盖 ---- */
  const ovAll = opt && opt.sessionOverrides
  const ov = ovAll && sessionKey && typeof ovAll === 'object' ? ovAll[sessionKey] : null
  if (ov) {
    if (ov.disabled === true) {
      log(`[会话覆盖] ${sessionKey} disabled=true → 本会话不裁剪`)
      // 完全不裁也要过硬线：全量超 8MiB 直发会 422
      const hd = enforceHardLimit(msgs, sessionKey, opt)
      return { msgs: hd.msgs, changed: hd.trimmed, hardTrimmed: hd.trimmed }
    }
    opt = { ...opt, ...ov }
  }

  // 阶梯参数按会话覆盖后的值刷新（每个会话可以有不同水位节奏）
  setLadderParams(sessionKey, opt)

  /* ---- 1. 轮次边界 ---- */
  // 自动预算：把用户设定值收窄到「当前模型窗口 × budgetRatio」，避免切到小窗口模型时一上来就爆。
  const handBudget = Number(opt.budgetChars)
  const effBudget = effectiveBudget(opt)
  opt = { ...opt, budgetChars: effBudget }
  const budgetScale = Number.isFinite(handBudget) && handBudget > 0 && effBudget > 0
    ? Math.min(1, effBudget / handBudget)
    : 1

  const assistantIdx = []
  msgs.forEach((m, i) => { if (m && m.role === 'assistant') assistantIdx.push(i) })
  const total = assistantIdx.length

  const keepN = Math.max(MIN_KEEP_TURNS, Math.floor(Number(opt.keepTurns) * budgetScale) || 1)
  const nearTurns = Math.max(MIN_NEAR_TURNS, Math.min(Math.floor(Number(opt.nearTurns) * budgetScale) || keepN, keepN))
  const deepTurnsRaw = Number(opt.deepTurns) > 0 ? Number(opt.deepTurns) : (keepN + 100)
  const deepN = Math.max(keepN, Math.floor(deepTurnsRaw * budgetScale) || keepN)

  // 切点：保护区边界。保护区外一律省略，不追求压到某个百分比。
  const byTurns = turnBoundary(assistantIdx, total, keepN)
  const nearFrom = turnBoundary(assistantIdx, total, nearTurns)
  const deepFrom = turnBoundary(assistantIdx, total, deepN)

  const purge = opt.mode === 'purge' && opt.targetSessions.includes(sessionKey)

  let cleaned = cleanedUpTo.get(sessionKey) || 0
  if (byTurns < cleaned) cleaned = 0

  // pending 按 user 消息计（真实轮次），不是 assistant 条数：
  // 一轮里我常连调十几个工具 = 十几条 assistant，按条数算会让 30 缩水成 2~3 轮。
  let pending = 0
  msgs.forEach((m, i) => {
    if (m && m.role === 'user' && i >= cleaned && i < byTurns) pending++
  })

  // 结构日志：同一 (会话, 切点) 只打一次，避免每轮刷屏
  const structKey = sessionKey + ':' + byTurns
  if (!seen.has(structKey)) {
    const roles = new Set()
    const types = new Set()
    msgs.slice(0, 400).forEach((m) => {
      if (!m) return
      roles.add(String(m.role || m.type))
      if (Array.isArray(m.content)) m.content.forEach((b) => { if (b) types.add(String(b.type)) })
    })
    log(`[结构] session=${sessionKey} 总消息=${msgs.length} assistant=${total} 切点=${byTurns} 待清=${pending} 角色=${[...roles].join('|')} 块类型=${[...types].join('|')}`)
    seen.add(structKey)
  }

  /* ---- 2. 触发判据 ---- */
  const curChars = countChars(msgs)
  const calib = calibRatioOf(sessionKey)
  const curReal = curChars * calib
  const win = liveWindow.value
  const hasWin = Number.isFinite(win) && win > 0

  // 阶梯水位（窗口 × 当前阶梯比例）。窗口未知时回退旧口径。
  const ladder = ladderReached(sessionKey, curChars)
  const triggerAt = ladder
    ? ladder.at
    : (opt.budgetChars > 0 ? Math.floor(opt.budgetChars * (opt.triggerRatio ?? 1)) : Number.POSITIVE_INFINITY)

  // 保护区外到底有多少可压的东西。到线了但没有可压的，动刀只会白破前缀。
  const trimable = trimmableOutside(msgs, nearFrom)

  // 硬上限：只有真撑到这儿才砍头（压完剩多少就是多少，不因为「还在线上」就砍）
  const hardCeil = (() => {
    const byBudget = opt.budgetChars > 0 ? opt.budgetChars : Number.POSITIVE_INFINITY
    const byWindow = hasWin ? Math.floor(win * 0.95) : Number.POSITIVE_INFINITY
    return Math.min(byBudget, byWindow)
  })()

  /* ---- 3. 手动重建优先 ---- */
  if (forceRebuild) {
    forceRebuild = false
    forceTrim = false
    const rebuilt = rebuildContext(msgs, sessionKey, { reason: '手动触发（/api/rebuild）' }, opt)
    trimCache.delete(sessionKey)
    return { msgs: rebuilt, changed: true, rebuilt: true }
  }

  /* ---- 4. 快路径：复用上次结果 + 追加新消息 ---- */
  // 只有触发条件成立才动刀。动一次 = 前缀失效 = 整段按原价重算。
  if (!forceTrim) {
    const c = trimCache.get(sessionKey)
    if (c && c.atLen <= msgs.length) {
      const tail = msgs.slice(c.atLen)
      const keptChars = countChars(c.out)
      const tailChars = countChars(tail)
      const outChars = keptChars + tailChars
      const outReal = outChars * calib
      const overSize = outReal > triggerAt && trimable > 0
      // 【2026-12-12 删除 routine】原来还有一条「攒够 N 轮就整理一次」的触发理由。
      // 那是阶梯水位之前的产物：当时靠「定时整理」压制体积。现在触发完全由体积决定，
      // 多一条与体积无关的触发路径只会「为了整理而整理」，每动一次刀都白破一次 KV 前缀。
      if (!overSize) {
        const merged = c.out.concat(tail)
        // 快路径也要过硬线：这是最常走的出口，缓存可能来自旧配置
        const hm = enforceHardLimit(merged, sessionKey, opt)
        trimCache.set(sessionKey, { out: hm.msgs, atLen: msgs.length })
        /* 【2026-12-12】快路径也要刷新「当前水位」，否则面板上的百分比会停在
           上一次动刀那一刻，看起来像没在涨。这里记的是这次真正要发出去的量。 */
        try {
          const nowChars = countChars(hm.msgs)
          const prevStat = sessionStats.get(sessionKey) || {}
          sessionStats.set(sessionKey, {
            cleanedUpTo: prevStat.cleanedUpTo ?? byTurns,
            totalMessages: msgs.length,
            at: Date.now(),
            curTokens: Math.round(nowChars * calib),
            windowTokens: hasWin ? win : 0,
            calib: calib,
          })
        } catch {}
        // nearFrom 给 pre-step 做「前瞻预总结」用
        return { msgs: hm.msgs, changed: hm.trimmed, hardTrimmed: hm.trimmed, nearFrom, willTrim: false }
      }
      const why = ladder
        ? `到阶梯水位 ${(ladder.trigger * 100).toFixed(0)}%（窗口 ${win}）`
        : `到水位 ${((opt.triggerRatio ?? 1) * 100).toFixed(0)}%`
      log(`[裁剪] session=${sessionKey} ${why}：上次 ${keptChars} + 新增 ${tailChars} = ${outChars} 字符 ≈ ${Math.round(outReal)} token / 触发点 ${triggerAt} token${calib !== 1 ? `（系数 ${calib.toFixed(2)}）` : ''}`)
    }
    // 没有缓存 → 往下走，裁一次建好缓存（否则会把未裁剪的原始历史发出去）
  }

  /* ---- 5. 动刀 ---- */
  const stat = {
    reasoning: 0, toolCall: 0, toolResult: 0, dropped: 0, saved: 0, textKept: 0,
    injectTask: 0, injectTaskSaved: 0, injectGen: 0, injectGenSaved: 0,
    image: 0, imageSaved: 0,
    bigSr: 0, bigSrSaved: 0,
  }
  const harvest = { users: [], files: new Set(), conclusions: [], errors: [], msgs: 0, chars: 0, raw: [], rawChars: 0, ledger: [], pendingCalls: new Map() }
  const out = []
  let touched = false

  /* 【2026-12-12】预扫超大的重复 system-reminder，得到「哪些下标要压掉」。
     放在主循环之前，避免循环内做 O(n²) 比较。 */
  const bigSr = collectDupBigSr(msgs, nearFrom)
  const bigSrDrop = bigSr.drop
  if (bigSrDrop.size > 0) {
    log(`[快照去重] session=${sessionKey} 压掉 ${bigSrDrop.size} 条过时环境快照，约 ${bigSr.savedChars} 字符（每种只留最新一份）`)
  }

  for (let i = 0; i < msgs.length; i++) {
    const msg = msgs[i]
    if (!msg) continue
    // 上一轮自己插的摘要不该被当历史再处理（正常不会出现在 msgs 里，防御性跳过）
    if (isSummaryMessage(msg)) continue
    if (i < byTurns) harvestMessage(msg, harvest)

    const r = trimOne(msg, {
      opt,
      near: i >= nearFrom,
      keepText: i >= deepFrom,
      purge,
      stat,
      staleSnap: bigSrDrop.get(i) || null,
    })
    if (r.changed) touched = true
    if (r.msg) out.push(r.msg)
  }

  /* ---- 6. 干跑出口 ---- */
  if (!dryRun) {
    cleanedUpTo.set(sessionKey, byTurns)
    /* 【2026-12-12】这里**不能**记 curTokens。
       本步在动刀之前执行，此时 msgs 还是全量未裁剪的历史——
       记下去就是「裁剪前 4.10M」这种失真值（用户实测截图：409.9%，
       而裁剪后实际只有 15.9%）。
       真实水位统一在最终出口（第 11 步之后）和快路径出口各记一次。 */
    const prevStat = sessionStats.get(sessionKey) || {}
    sessionStats.set(sessionKey, {
      cleanedUpTo: byTurns,
      totalMessages: msgs.length,
      at: Date.now(),
      // 保留上一轮已算好的水位，别被这一轮的旧值覆盖
      curTokens: prevStat.curTokens,
      windowTokens: prevStat.windowTokens,
      calib: prevStat.calib,
    })
    forceTrim = false
  }

  const summaryText = (() => {
    const inj = (stat.injectTask || stat.injectGen)
      ? ` 任务注入=${stat.injectTask || 0}条/${stat.injectTaskSaved || 0} 其它注入=${stat.injectGen || 0}条/${stat.injectGenSaved || 0}`
      : ''
    const img = (stat.image || 0) > 0 ? ` 图片剔除=${stat.image}张/${stat.imageSaved || 0}` : ''
    const bigSrTxt = (stat.bigSr || 0) > 0 ? ` 快照去重=${stat.bigSr}条/${stat.bigSrSaved || 0}` : ''
    return `session=${sessionKey} 区间=[0,${byTurns}) 保留正文块=${stat.textKept}${inj}${img}${bigSrTxt} reasoning瘦身=${stat.reasoning} 丢工具调用=${stat.toolCall} 丢工具结果=${stat.toolResult} 整条删除=${stat.dropped} 省字符=${stat.saved}`
  })()

  const runSnapshot = {
    at: new Date().toLocaleString('zh-CN', { hour12: false }),
    keepFrom: byTurns,
    kept: opt.keepTurns,
    textKept: stat.textKept,
    injectTask: stat.injectTask || 0,
    injectTaskSaved: stat.injectTaskSaved || 0,
    injectGen: stat.injectGen || 0,
    injectGenSaved: stat.injectGenSaved || 0,
    reasoning: stat.reasoning,
    toolCall: stat.toolCall,
    toolResult: stat.toolResult,
    image: stat.image || 0,
    imageSaved: stat.imageSaved || 0,
    dropped: stat.dropped,
    saved: stat.saved,
    dryRun: !!dryRun,
  }

  if (dryRun) {
    // 干跑只在真会裁时写日志（pre-step 每轮都干跑，否则刷屏）
    if (touched) log(`【干跑】${summaryText}`)
    const h = enforceHardLimit(msgs, sessionKey, opt)
    return {
      msgs: h.msgs, changed: h.trimmed, hardTrimmed: h.trimmed,
      dry: true, willTrim: !!touched,
      keepFrom: byTurns, kept: opt.keepTurns, nearFrom,
      harvest, stat,
    }
  }
  if (!dryRun) {
    lastRun = runSnapshot
    lastRunBySession.set(sessionKey, { ...runSnapshot, sessionKey, totalMessages: msgs.length })
  }

  /* ---- 7. 收尾 ---- */
  if (!touched) {
    log(`无可清理 ${summaryText}`)
    const h2 = enforceHardLimit(msgs, sessionKey, opt)
    const anchored = withAnchors(h2.msgs)
    return { msgs: anchored, changed: h2.trimmed || anchored !== h2.msgs, hardTrimmed: h2.trimmed, nearFrom, willTrim: false }
  }

  let resultMsgs = withAnchors(repairToolPairing(out).msgs)
  log(`【已清】${summaryText}`)

  /* ---- 8. 纯占位骨架清理（只在动刀时顺带做一次） ---- */
  // 正文已被换成占位的消息对模型已无信息量，留着每轮付一次读取费。
  // 按**字符**算比例（按条数算会死循环：骨架清成「…」后条数不变）。
  {
    const trimmedPart = resultMsgs.slice(0, byTurns)
    const noiseMsgs = trimmedPart.filter((m) => isNoiseMessage(m, opt.placeholder))
    const noiseChars = noiseMsgs.reduce((n, m) => n + msgChars(m), 0)
    const histChars = Math.max(1, countChars(trimmedPart))
    if (histChars > 1 && noiseChars / histChars > opt.noiseRatio) {
      const kept = []
      let dropped = 0
      for (let i = 0; i < resultMsgs.length; i++) {
        const m = resultMsgs[i]
        if (i < byTurns && isNoiseMessage(m, opt.placeholder)) { dropped++; continue }
        kept.push(m)
      }
      if (dropped > 0) {
        resultMsgs = withAnchors(repairToolPairing(kept).msgs)
        stat.dropped += dropped
        log(`[清除旧历史] 纯占位 ${noiseMsgs.length} 条 / ${noiseChars} 字符（占历史段 ${((noiseChars / histChars) * 100).toFixed(0)}%）→ 剔除 ${dropped} 条，剩 ${resultMsgs.length} 条 / ${countChars(resultMsgs)} 字符`)
      }
    }
  }

  /* ---- 9. 硬上限兜底 ---- */
  const resultChars = countChars(resultMsgs)
  const resultReal = resultChars * calib
  if (Number.isFinite(hardCeil) && resultReal > hardCeil) {
    const target = Math.max(1, Math.floor(hardCeil / (calib > 0 ? calib : 1)))
    // 保护近端窗口：预算收敛也不许吃掉最近 nearTurns 轮
    const resAsstIdx = []
    resultMsgs.forEach((m, i) => { if (m && m.role === 'assistant') resAsstIdx.push(i) })
    const protectFrom = turnBoundary(resAsstIdx, resAsstIdx.length, nearTurns)
    const cut = applyBudget(resultMsgs, target, stat, target, protectFrom)
    if (cut.changed) {
      resultMsgs = withAnchors(repairToolPairing(cut.msgs).msgs)
      log(`[硬线] ${Math.round(resultReal)} token > 上限 ${hardCeil} token → 删最旧 ${cut.dropped} 条，剩 ${resultMsgs.length} 条 / ${countChars(resultMsgs)} 字符`)
    }
  }

  /* ---- 10. 摘要（默认关闭，压缩代理已做这件事） ---- */
  if (opt.summaryEnabled && harvest.msgs > 0) {
    const carried = prevSummaryText.get(sessionKey) || ''
    const segText = renderSegments(sessionKey)
    const cachedModel = modelSummary.get(sessionKey)
    const freshModel = cachedModel && cachedModel.text && Date.now() - cachedModel.at < 24 * 3600 * 1000 ? cachedModel : null
    let text = ''
    let src = 'local'
    if (segText) {
      text = '（上下文裁剪摘要 · 非用户输入，仅供你回忆更早的对话，不必回复这段内容）\n\n' + segText
      src = 'segments'
    } else if (freshModel) {
      text = '（上下文裁剪摘要 · 非用户输入，仅供你回忆更早的对话，不必回复这段内容）\n\n' + freshModel.text
      const local = buildSummaryText(harvest, '')
      if (local) {
        const body = local.split('\n\n').slice(1).join('\n\n').trim()
        if (body) text += '\n\n【本次新压缩的部分】\n' + body
      }
      src = 'model'
    } else {
      text = buildSummaryText(harvest, carried)
    }
    if (text) {
      const summaryMsg = makeSummaryMessage(text, {
        at: Date.now(), msgs: harvest.msgs, keepFrom: byTurns,
        textKept: stat.textKept, saved: Math.round(stat.saved),
      })
      // 插入点：跳过 system/developer，落在最后一条纯占位骨架之后，
      // 但不能落在 tool 消息前面——那会破坏 assistant(tool-call) → tool 的紧邻配对。
      let at = 0
      while (at < resultMsgs.length && (resultMsgs[at].role === 'system' || resultMsgs[at].role === 'developer')) at++
      for (let i = at; i < resultMsgs.length; i++) {
        if (isNoiseMessage(resultMsgs[i], opt.placeholder)) at = i + 1
      }
      while (at < resultMsgs.length && isToolMessage(resultMsgs[at])) at++
      resultMsgs = resultMsgs.slice(0, at).concat([summaryMsg], resultMsgs.slice(at))
      prevSummaryText.set(sessionKey, text)
      summaryGen.set(sessionKey, (summaryGen.get(sessionKey) || 1) + 1)
      if (summaryGen.size > SUMMARY_MAX_ENTRIES) summaryGen.delete(summaryGen.keys().next().value)
      if (prevSummaryText.size > SUMMARY_MAX_ENTRIES) prevSummaryText.delete(prevSummaryText.keys().next().value)
      scheduleSaveSummaryStore()
      log(`[摘要] session=${sessionKey} ${text.length} 字符（来源=${src} 纳入 ${harvest.msgs} 条历史，携带旧摘要=${carried ? '是' : '否'}）`)
    }
    const overCap = carried.length > SUMMARY_SOFT_CAP_CHARS
    const lastShrink = summaryShrinkAt.get(sessionKey) || 0
    const mayShrink = overCap && (Date.now() - lastShrink > SUMMARY_SHRINK_COOLDOWN_MS)
    if (overCap) summaryShrinkAt.set(sessionKey, Date.now())
    if (opt.summaryUseModel && harvest.raw.length > 0 && (!freshModel || mayShrink)) {
      const ledgerBlock = (harvest.ledger || []).length > 0
        ? '【已执行的操作台账】\n' + harvest.ledger.slice(-40).join('\n') + '\n\n'
        : ''
      warmModelSummary(sessionKey, carried || '', ledgerBlock + harvest.raw.join('\n'), (summaryGen.get(sessionKey) || 1))
    }
  }

  /* ---- 11. 硬线保险 + 缓存 + 抬水位 ---- */
  const hardRes = enforceHardLimit(resultMsgs, sessionKey, opt)
  resultMsgs = hardRes.msgs

  trimCache.set(sessionKey, { out: resultMsgs, atLen: msgs.length })
  // 频繁动刀告警：10 分钟内动 5 次以上说明配置不匹配窗口，正在白烧钱
  noteTrimCost(sessionKey, countChars(resultMsgs))
  // 记的是「真正发出去的那份」的体积，所以放在所有收敛之后
  noteLadderAfterTrim(sessionKey, countChars(resultMsgs), curChars)

  /* 【2026-12-12】动刀后的真实水位。必须放在 enforceHardLimit 之后，
     因为要记的是「最终发出去那份」的体积，不是裁剪中间态。 */
  try {
    const outCharsFinal = countChars(resultMsgs)
    sessionStats.set(sessionKey, {
      cleanedUpTo: byTurns,
      totalMessages: msgs.length,
      at: Date.now(),
      curTokens: Math.round(outCharsFinal * calib),
      windowTokens: hasWin ? win : 0,
      calib: calib,
    })
  } catch {}

  return { msgs: resultMsgs, changed: true, hardTrimmed: hardRes.trimmed, stat, keepFrom: byTurns, nearFrom, willTrim: true }
}

/* ---------------- 插件入口 ---------------- */

export function apply(ctx, config = {}) {
  // 后台模型总结要用，trimMessages 是纯函数拿不到 ctx
  pluginCtx = ctx
  // 模型摘要 / 上一版摘要从磁盘恢复（重启不再归零）
  loadSummaryStore()
  // 占位符必须是「非空」的固定串：空串会被 dsh-llm-deepseek 的序列化丢掉
  // （text.length === 0 → []），assistant 消息因此变空被整条跳过，后面的工具结果就成了孤儿。
  // 单字符「…」是下限：1 个 token，仍然保留「此处被省略」的语义。
  const placeholder = typeof config.placeholder === 'string' && config.placeholder.trim() !== '' ? config.placeholder : '…'
  const opt = {
    // 保留最近多少「步」（一条助手消息 + 它后面的工具结果算一步）为原文，更早的逐级降级
    keepTurns: Math.max(1, Math.floor(Number(config.keepTurns) || 12)),
    // 其中最近多少步连工具输出都是原文；再往外到 keepTurns 只留正文（记得过程、不记得细节）
    nearTurns: Math.max(1, Math.floor(Number(config.nearTurns) || 12)),
    // 【2026-12-12】例行整理默认关闭（0 = 关）。
    //
    // 用户定调：「省略就是正常省略非保护区外，第一次触发是 20% 的时候，
    // 每次省略后 +20% 作为下一次的水位线」——触发理由只有「到水位」这一个。
    // 攒够 N 轮就动一次刀属于「为了整理而整理」，每 30 轮必破一次 KV 前缀，
    // 与「低频、粗粒度」正相反。
    // 想恢复旧行为就设成 30 之类的正数。
    placeholder,
    trimReasoning: config.trimReasoning ?? true,
    trimToolCalls: config.trimToolCalls ?? true,
    trimToolResults: config.trimToolResults ?? true,
    // 【2026-12-09】图片剔除开关。默认开。
    //
    // 口径和工具完全一致（都是 nearTurns）：用户拍板「同一轮次的话，就可以少改点插件」。
    // 图片必须剔，因为它和文字不是一个量级——一张 2MB 的图 base64 后是 2.7M 字符，
    // 抵得上一整个会话的所有正文。而 ImageBlock 只是「附件引用 + offloaded 开关」，
    // 不标 offloaded 就会**每次请求都重发一遍**，这是 8MB 超限的真凶。
    trimImages: config.trimImages ?? true,
    // 深度降级：连旧消息的正文也换成占位符。
    //
    // 【2026-12-12 默认关闭】用户定调：「正文删除替换这种事情默认关闭吧，如果真的特别大了，
    // 还不如重建上下文」。理由是 KV 缓存——「不管怎样，只要更改最老的历史，它后面的新输入的
    // 内容全部都会进行重算」。正文是有信息量的东西，删了要重算，得不偿失；
    // 真正该省的是工具输出和思维链，它们删了不影响语义。
    //
    // 想恢复旧行为就显式设 deepTrim: true。
    deepTrim: config.deepTrim ?? false,
    // 【2026-11-20 新增】深度替换的分界「轮数」。
    // 原来正文是否被抹掉由 keepFrom（预算扫描出来的点）决定，飘忽不定：
    // 70~100 轮之间只有 30 轮是「浅替换（留正文）」，一过 100 轮正文全没，很容易忘事。
    // 改成按轮算：最近 nearTurns 轮原文 → 到 deepTurns 轮之前是浅替换（只丢 reasoning/工具输出、正文留）
    // → 再往外的老历史才把正文也换成占位。
    // 0 / 未设 = 自动取 keepTurns + 100（即浅、深各留 100 轮的额度）。
    deepTurns: typeof config.deepTurns === 'number' && config.deepTurns >= 0 ? config.deepTurns : 0,
    // 【2026-12-10 新增】分段摘要的单节字数。
    //
    // 用户实测建议：「合成摘要一次性输入模型的内容不建议超过 1 万字，
    // 应该在 6000 字左右或以下，不然特别容易失真」。所以默认 8000——留出
    // 提示词（约 300 字）和旧摘要的位置，送模型时仍在 1 万字以内。
    //
    // 这个值决定「一节覆盖多少原文」，也就是摘要的粒度：
    //   调小 → 节数变多，细节记得更清，但模型调用次数上升（每节一次请求）
    //   调大 → 节数变少，省钱，但中间段的细节更容易被压掉
    // 允许 1000~30000，超出按边界夹取。
    segChars: (() => {
      const n = Math.floor(Number(config.segChars))
      if (!Number.isFinite(n) || n <= 0) return SEG_CHARS
      return Math.min(30000, Math.max(1000, n))
    })(),
    // 纯占位消息占请求的比例超过这个数，就整段删掉最旧的那批（不再等到体积超预算）
    noiseRatio: typeof config.noiseRatio === 'number' ? Math.min(0.95, Math.max(0.1, config.noiseRatio)) : 0.55,
    // 预算制：超过这个字符数就强制往前清，防止上下文爆表
    // 这是**手设上限**；开了 autoBudget 时实际生效值 = min(这个值, 模型窗口×budgetRatio)
    budgetChars: config.budgetChars ?? 600000,
    // 自动跟随模型窗口：字符预算与 token 窗口对齐（中文 1 字 ≈ 1 token 的最坏上界），
    // 切到小窗口模型时自动收紧，避免「插件还没介入，请求已被上游拒」。
    autoBudget: config.autoBudget !== false,
    // 窗口的多少比例用作文符预算。0.85 = 留 15% 给系统提示、回复和估算误差。
    budgetRatio: typeof config.budgetRatio === 'number' ? Math.min(1, Math.max(0.2, config.budgetRatio)) : 0.85,
    // 触发水位（0-1）：涨到 budgetChars 的这个比例就开始压，而不是等撑爆。
    // 为什么不是 1.0：一次重写 = KV 前缀失效 = 整段按原价重算，所以要「低频粗粒度」，
    // 宁可到 60% 一次压到 25%，也不要每轮贴边、反复重算。
    // 1.0 = 旧行为（撑满才动）。
    triggerRatio: typeof config.triggerRatio === 'number' ? Math.min(1, Math.max(0.3, config.triggerRatio)) : 1,
    // 缓存滞回低水位（0-1）：动刀时一次压到这里，避免每轮都动、每轮都破缓存。
    // 0.85 = 只压缩 15%，几乎不减少可见上下文，但容易刚压完又贴边；
    // 0.25 = 压得狠、间隔长（配合 triggerRatio=0.6），代价是可见上下文骤减。
    lowWater: typeof config.lowWater === 'number' ? Math.min(0.95, Math.max(0.2, config.lowWater)) : 0.85,
    // 【2026-12-12 已废弃】prefixAllowance 随旧「按体积倒扫找切点」一起失效。
    // 现在切点就是保护区边界 byTurns，不再需要「给已占位前缀留多少额度」。
    // 字段保留只为兼容旧配置文件与面板，实际不参与任何计算。
    prefixAllowance: typeof config.prefixAllowance === 'number' ? Math.min(0.5, Math.max(0.02, config.prefixAllowance)) : 0.12,
    // 裁剪摘要：动刀时把被压掉的历史要点写成一条插件消息，留在正文里（模型看得到，界面上是可折叠卡片）。
    // 关掉就回到「只留一堆…」的旧行为。
    //
    // 【2026-12-12 默认关闭】用户定调：
    //   「我们不应该开摘要。正如『上下文裁剪』这个原名一样，只用做好工具省略和思维链省略就可以了」
    //   「摘要这种东西，压缩代理这个插件已经做好了，而且还不会怎么破坏 KV」
    //   「省略替位符和摘要的替换应该是同一次进行，并且是在一定水位时进行一次」
    //
    // 所以摘要不再独立触发，而是**跟着占位符同一次**、在开了这个开关时才一起做。
    // 默认关，因为上下文裁剪该管的只有「工具输出 + 思维链」，摘要归 billion-context。
    summaryEnabled: config.summaryEnabled ?? false,
    // 用模型做「滚动总结」：后台把这次要丢的原文交给模型，生成下一轮用的摘要。
    // 不阻塞请求；失败自动退回本地规则摘要。关掉就纯本地（零调用）。
    summaryUseModel: config.summaryUseModel ?? true,
    // 等模型总结的上限（毫秒）。超时就退回本地摘要，绝不让本轮卡住太久。
    summaryTimeoutMs: typeof config.summaryTimeoutMs === 'number' ? Math.min(60000, Math.max(2000, config.summaryTimeoutMs)) : 10000,
    // trim = 通用（只清思维链和工具内容，消息骨架都在）
    // purge = 专用（无正文的助手消息整条删除）
    mode: config.mode ?? 'trim',
    // purge 模式下生效的会话；空数组 = 全部会话
    targetSessions: Array.isArray(config.targetSessions) ? config.targetSessions : [],
    // 【2026-12-12】阶梯水位三个参数（可面板调、可按会话覆盖）
    ladderStart: clampRatio(config.ladderStart, LADDER_START_DFLT, 0.05, 1),
    ladderStep: clampRatio(config.ladderStep, LADDER_STEP_DFLT, 0.02, 1),
    ladderCeil: clampRatio(config.ladderCeil, LADDER_CEIL_DFLT, 0.1, 1),
  }
  // 把这份 opt 的引用给 llm/stream 用（它只拿到 provider/model，判断日志要读配置）
  liveOpt = opt
  // 阶梯参数：opt 里已有全局值，按会话覆盖在 trimMessages 里再刷新
  setLadderDefaults(opt)
  const guardOpt = {
    warnTimes: config.warnTimes ?? 8,
    abortTimes: config.abortTimes ?? 12,
    maxUnit: config.maxUnit ?? 24,
    window: config.window ?? 600,
    action: config.action ?? 'abort',
    keepChars: config.keepChars ?? 4000,
    thinkWarnChars: config.thinkWarnChars ?? 12000,
    thinkAbortChars: config.thinkAbortChars ?? 18000,
    thinkGraceMs: config.thinkGraceMs ?? 30000,
    popup: config.popup ?? true,
  }

  const trimOff = () => existsSync(TRIM_OFF_FLAG)
  const guardOff = () => existsSync(GUARD_OFF_FLAG)

  {
    const _mf = readModeFile()
    Object.assign(opt, _mf)
    // 【2026-12-10】护栏阈值也允许从 mode 文件覆盖（面板可改），
    // 否则面板上的「重复阈值」「长思考阈值」永远只是只读展示。
    for (const k of ['warnTimes', 'abortTimes', 'thinkWarnChars', 'thinkAbortChars', 'thinkGraceMs']) {
      if (Number.isFinite(_mf[k])) guardOpt[k] = _mf[k]
    }
    if (typeof _mf.popup === 'boolean') guardOpt.popup = _mf.popup
    // 【2026-12-10】摘要超时也可从 mode 文件覆盖
    if (Number.isFinite(_mf.summaryAttemptMs)) SUMMARY_ATTEMPT_MS = _mf.summaryAttemptMs
    if (Number.isFinite(_mf.summaryTotalMs)) SUMMARY_TOTAL_MS = _mf.summaryTotalMs
  }

// 【2026-11-29】flag 陈旧检查：若 reasoning-trim-dry.flag 存在超过 7 天，记一条提醒。
  // 不自动删——可能是用户故意关的。但要在日志里显眼，避免「以为在裁其实没裁」。
  try {
    if (existsSync(TRIM_OFF_FLAG)) {
      const st = statSync(TRIM_OFF_FLAG)
      const days = (Date.now() - st.mtimeMs) / 86400000
      if (days > 7) log(`[提醒] 裁剪已关闭 ${Math.floor(days)} 天（flag: ${TRIM_OFF_FLAG}）。若是意外残留，删掉该文件即可恢复；硬线保护仍生效。`)
    }
  } catch { /* 忽略 */ }
    log(`插件已加载 trimOff=${trimOff()} guardOff=${guardOff()} keepTurns=${opt.keepTurns} nearTurns=${opt.nearTurns} deepTurns=${Number.isFinite(opt.deepTurns) && opt.deepTurns > 0 ? opt.deepTurns : '(自动)' + (opt.keepTurns + 100)} mode=${opt.mode} budget=${opt.budgetChars} targets=${opt.targetSessions.length} summary=${opt.summaryEnabled !== false}/${opt.summaryUseModel !== false ? "model" : "local"}`)

  /* ---- 数据接口 ---- */
  function sendJson(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try {
          const raw = Buffer.concat(chunks).toString('utf8')
          resolve(raw ? JSON.parse(raw) : {})
        } catch {
          resolve({})
        }
      })
      req.on('error', () => resolve({}))
    })
  }

  function buildState() {
    const sessions = []
    const _ovs = opt.sessionOverrides && typeof opt.sessionOverrides === 'object' ? opt.sessionOverrides : {}
    sessionStats.forEach((v, k) => {
      const one = _ovs[k] || null
      const merged = one ? { ...opt, ...one } : opt
      const eff = effectiveBudget(merged)
      const tr = Number.isFinite(merged.triggerRatio) ? merged.triggerRatio : 1
      sessions.push({
        key: k, cleanedUpTo: v.cleanedUpTo, totalMessages: v.totalMessages,
        at: v.at || null,
        override: one,
        effectiveBudget: eff,
        // 【2026-12-12】triggerAt 改为阶梯口径：窗口 × 该会话当前阶梯水位。
        // 窗口未知时回退旧口径，面板不会显示 0 或 NaN。
        triggerAt: (() => {
          const w = liveWindow.value
          if (Number.isFinite(w) && w > 0) return Math.floor(w * ladderTriggerOf(k))
          return Math.floor(eff * tr)
        })(),
        // 阶梯水位本身也暴露给面板，方便直接看出「这个会话下次在窗口几成动刀」
        ladderWatermark: ladderTriggerOf(k),
        /* 【2026-12-12】当前水位：换算成真实 token 口径的「此刻已用」。
           用户要求：「加上每个窗口的当前水位，还有下一次裁剪的水位，这样就一目了然」。
           curTokens 来自 sessionStats（快路径与动刀时都会刷新）；
           waterPct 是它占窗口的比例，0~1，窗口未知时为 null（面板显示「—」）。 */
        curTokens: Number.isFinite(v.curTokens) ? v.curTokens : null,
        windowTokens: Number.isFinite(v.windowTokens) && v.windowTokens > 0 ? v.windowTokens : (Number.isFinite(liveWindow.value) && liveWindow.value > 0 ? liveWindow.value : 0),
        waterPct: (() => {
          const w = Number.isFinite(v.windowTokens) && v.windowTokens > 0 ? v.windowTokens : liveWindow.value
          if (!Number.isFinite(w) || w <= 0) return null
          if (!Number.isFinite(v.curTokens)) return null
          return v.curTokens / w
        })(),
        // 【2026-12-12】校准系数也暴露出去：面板能直接看到「估算 vs 真实」差多少倍，
        // 以及这个会话的估算是否可信（系数偏离 1 越多说明字符估算越不准）。
        calibRatio: calibRatioOf(k),
        calibSamples: (tokenCalib.get(k) || {}).samples || 0,
        keepTurns: merged.keepTurns,
        nearTurns: Math.min(merged.nearTurns ?? merged.keepTurns, merged.keepTurns),
        deepTurns: Number.isFinite(merged.deepTurns) && merged.deepTurns > 0 ? merged.deepTurns : (merged.keepTurns + 100),
        // 【2026-12-10】该会话自己的最后一次清理明细（面板点开看它，而不是看全局的）
        lastRun: lastRunBySession.get(k) || null,
      })
    })
    return {
      trim: {
        enabled: !trimOff(),
        keepTurns: opt.keepTurns,
        nearTurns: Math.min(opt.nearTurns ?? opt.keepTurns, opt.keepTurns),
        deepTurns: Number.isFinite(opt.deepTurns) && opt.deepTurns > 0 ? opt.deepTurns : 0,
        deepTurnsEffective: (Number.isFinite(opt.deepTurns) && opt.deepTurns > 0 ? opt.deepTurns : (opt.keepTurns + 100)),
        summaryEnabled: opt.summaryEnabled !== false,
        summaryUseModel: opt.summaryUseModel !== false,
        // 【2026-12-09】图片剔除是否开启（口径与工具同轮次）
        trimImages: opt.trimImages !== false,
        // 【2026-12-10】面板每个输入框都要读到「生效值」，缺一个就会显示空白
        // （scopedVal 在全局作用域下直接读 trim[key]）。
        noiseRatio: Number.isFinite(opt.noiseRatio) ? opt.noiseRatio : 0.55,
        prefixAllowance: Number.isFinite(opt.prefixAllowance) ? opt.prefixAllowance : 0.12,
        trimReasoning: opt.trimReasoning !== false,
        trimToolCalls: opt.trimToolCalls !== false,
        trimToolResults: opt.trimToolResults !== false,
        // 【2026-12-12】deepTrim 默认关闭（用户要求正文不做删除替换）。
        // 这里必须写 === true：若写成 !== false，undefined 会被判成 true，
        // 面板就会显示成「开着」，与实际行为不符。
        deepTrim: opt.deepTrim === true,
        // 【2026-12-10】摘要两段式超时，面板可调
        summaryAttemptMs: SUMMARY_ATTEMPT_MS,
        summaryTotalMs: SUMMARY_TOTAL_MS,
        // 【2026-12-10】分级摘要的单节字数（面板「高级设置 → 分级摘要」读它）
        segChars: opt.segChars,
        // 占位文案（面板可改；默认「…」，见 opt 初始化处的注释）
        placeholder: opt.placeholder,
        flagPath: TRIM_OFF_FLAG,
        lastRun,
        sessions,
        pending: forceTrim,
        mode: opt.mode,
        targetSessions: opt.targetSessions,
        budgetChars: opt.budgetChars,
        autoBudget: opt.autoBudget !== false,
        budgetRatio: Number.isFinite(opt.budgetRatio) ? opt.budgetRatio : 0.85,
        effectiveBudget: effectiveBudget(opt),
        liveWindow: { provider: liveWindow.provider, model: liveWindow.model, value: liveWindow.value, at: liveWindow.at || null },
        triggerRatio: opt.triggerRatio,
        lowWater: opt.lowWater,
        // 【2026-12-12】阶梯三项暴露给面板（可编辑，支持按会话覆盖）
        ladderStart: opt.ladderStart,
        ladderStep: opt.ladderStep,
        ladderCeil: opt.ladderCeil,
        // 【2026-12-12】阶梯水位机制的参数与当前全局值，面板可读
        ladder: {
          startRatio: ladderStart,
          stepRatio: ladderStep,
          ceilRatio: ladderCeil,
          watermark: ladderTriggerOf('__global__'),
        },
        allSessions: listSessions(),
        modeFile: MODE_FILE,
        // 按会话覆盖的原始配置（面板据此渲染每个会话的独立设置）
        sessionOverrides: _ovs,
      },
      guard: {
        enabled: !guardOff(),
        flagPath: GUARD_OFF_FLAG,
        warnTimes: guardOpt.warnTimes,
        abortTimes: guardOpt.abortTimes,
        thinkWarnChars: guardOpt.thinkWarnChars,
        thinkAbortChars: guardOpt.thinkAbortChars,
        thinkGraceMs: guardOpt.thinkGraceMs,
        popup: guardOpt.popup !== false,
        stats: guardStats,
      },
      logLines: tailLogFiltered(LOG_FILE, 30),
      guardLogLines: tailLog(GUARD_LOG, 20),
    }
  }

  try {
    ctx.effect(
      () => {
        const handler = async (req, res) => {
          try {
            const path = String(req.url ?? '').split('?')[0].replace(/\/+$/, '')
            const action = path.endsWith('/api/state')
              ? 'state'
              : path.endsWith('/api/toggle')
                ? 'toggle'
                : path.endsWith('/api/trim-now')
                  ? 'trim-now'
                  : path.endsWith('/api/rebuild')
                    ? 'rebuild'
                    : path.endsWith('/api/config')
                      ? 'config'
                      : ''

            if (req.method === 'GET' && action === 'state') {
              sendJson(res, 200, buildState())
              return
            }

            // 【2026-11-29】手动重建：一次性丢掉旧历史，只留摘要 + 最近 keepTurns 轮。
            // 这是「压无可压」时的手段，比 trim-now 更狠。
            if (req.method === 'POST' && action === 'rebuild') {
              forceRebuild = true
              log('收到手动重建请求，下次请求时一次性重建上下文')
              sendJson(res, 200, { ok: true, queued: true })
              return
            }

            if (req.method === 'POST' && action === 'trim-now') {
              forceTrim = true
              log('收到手动清理请求，下次请求时立即执行')
              sendJson(res, 200, { ok: true, queued: true })
              return
            }

            if (req.method === 'POST' && action === 'config') {
              const body = await readBody(req)
              const cfg = readModeFile()
              if (body.mode === 'trim' || body.mode === 'purge') cfg.mode = body.mode
              if (Array.isArray(body.targetSessions)) cfg.targetSessions = body.targetSessions.filter((x) => typeof x === 'string')
              if (Number.isFinite(body.budgetChars) && body.budgetChars >= 0) {
                const clamped = clampBudget(body.budgetChars)
                if (clamped !== null && clamped !== body.budgetChars) {
                  log(`[配置] budgetChars ${body.budgetChars} 低于硬下限，已抬到 ${clamped}（下限 ${MIN_BUDGET_CHARS}）`)
                }
                cfg.budgetChars = clamped ?? cfg.budgetChars
              }
              if (Number.isFinite(body.keepTurns) && body.keepTurns >= 1) cfg.keepTurns = body.keepTurns
              if (Number.isFinite(body.nearTurns) && body.nearTurns >= 1) cfg.nearTurns = body.nearTurns
              // 深度替换分界轮数：0 = 自动（keepTurns+100）
              if (Number.isFinite(body.deepTurns) && body.deepTurns >= 0) cfg.deepTurns = body.deepTurns
              if (Number.isFinite(body.triggerRatio) && body.triggerRatio > 0 && body.triggerRatio <= 1) cfg.triggerRatio = body.triggerRatio
              if (Number.isFinite(body.lowWater) && body.lowWater > 0 && body.lowWater <= 1) cfg.lowWater = body.lowWater
              if (typeof body.autoBudget === 'boolean') cfg.autoBudget = body.autoBudget
              if (Number.isFinite(body.budgetRatio) && body.budgetRatio >= 0.2 && body.budgetRatio <= 1) cfg.budgetRatio = body.budgetRatio
              // 【2026-12-10】补齐面板上早就有、后端却没收的字段。
              // 之前「裁剪时生成摘要」「用模型做滚动总结」「图片剔除」三个勾选框
              // 在全局作用域下点了等于没点（后端不认，静默丢弃）。
              if (typeof body.summaryEnabled === 'boolean') cfg.summaryEnabled = body.summaryEnabled
              if (typeof body.summaryUseModel === 'boolean') cfg.summaryUseModel = body.summaryUseModel
              if (typeof body.trimImages === 'boolean') cfg.trimImages = body.trimImages
              // 【2026-12-10】批量整理轮数：攒够多少轮才动刀。以前只在 cordis.patch.yml 里，面板改不了。
              // 纯占位消息占历史段的比例超过这个数就整段清最旧的（0.1~0.95）
              if (Number.isFinite(body.noiseRatio) && body.noiseRatio >= 0.1 && body.noiseRatio <= 0.95) cfg.noiseRatio = body.noiseRatio
              // 【2026-12-12】阶梯水位三项
              if (Number.isFinite(body.ladderStart) && body.ladderStart >= 0.05 && body.ladderStart <= 1) cfg.ladderStart = body.ladderStart
              if (Number.isFinite(body.ladderStep) && body.ladderStep >= 0.02 && body.ladderStep <= 1) cfg.ladderStep = body.ladderStep
              if (Number.isFinite(body.ladderCeil) && body.ladderCeil >= 0.1 && body.ladderCeil <= 1) cfg.ladderCeil = body.ladderCeil
              // 已占位旧历史最多允许占预算的多少（0.02~0.5），超了整段删
              if (Number.isFinite(body.prefixAllowance) && body.prefixAllowance >= 0.02 && body.prefixAllowance <= 0.5) cfg.prefixAllowance = body.prefixAllowance
              // 【2026-12-10】「压什么」四个开关
              if (typeof body.trimReasoning === 'boolean') cfg.trimReasoning = body.trimReasoning
              if (typeof body.trimToolCalls === 'boolean') cfg.trimToolCalls = body.trimToolCalls
              if (typeof body.trimToolResults === 'boolean') cfg.trimToolResults = body.trimToolResults
              if (typeof body.deepTrim === 'boolean') cfg.deepTrim = body.deepTrim
              // 【2026-12-10】护栏阈值（写进 mode 文件，同时同步到内存里的 guardOpt）
              if (Number.isFinite(body.warnTimes) && body.warnTimes >= 1) cfg.warnTimes = Math.floor(body.warnTimes)
              if (Number.isFinite(body.abortTimes) && body.abortTimes >= 1) cfg.abortTimes = Math.floor(body.abortTimes)
              if (Number.isFinite(body.thinkWarnChars) && body.thinkWarnChars >= 1000) cfg.thinkWarnChars = Math.floor(body.thinkWarnChars)
              if (Number.isFinite(body.thinkAbortChars) && body.thinkAbortChars >= 1000) cfg.thinkAbortChars = Math.floor(body.thinkAbortChars)
              if (Number.isFinite(body.thinkGraceMs) && body.thinkGraceMs >= 3000) cfg.thinkGraceMs = Math.floor(body.thinkGraceMs)
              if (typeof body.popup === 'boolean') cfg.popup = body.popup
              // 【2026-12-10】占位文案可改（原来只能改 cordis.patch.yml）
              if (typeof body.placeholder === 'string' && body.placeholder.length >= 1 && body.placeholder.length <= 40) {
                cfg.placeholder = body.placeholder
              }
              // 【2026-12-10】摘要两段式超时（原来写死 120000/300000，只能改代码）
              if (Number.isFinite(body.summaryAttemptMs) && body.summaryAttemptMs >= 30000) cfg.summaryAttemptMs = Math.floor(body.summaryAttemptMs)
              if (Number.isFinite(body.summaryTotalMs) && body.summaryTotalMs >= 60000) cfg.summaryTotalMs = Math.floor(body.summaryTotalMs)
              // 总上限必须大于单次上限，否则第一次检查点还没到就被总上限掐了
              if (cfg.summaryAttemptMs && cfg.summaryTotalMs && cfg.summaryTotalMs < cfg.summaryAttemptMs) {
                cfg.summaryTotalMs = cfg.summaryAttemptMs
              }
              // 中止阈值不能低于报警阈值，否则第一次报警就直接中断
              if (cfg.warnTimes && cfg.abortTimes && cfg.abortTimes < cfg.warnTimes) cfg.abortTimes = cfg.warnTimes
              if (cfg.thinkWarnChars && cfg.thinkAbortChars && cfg.thinkAbortChars < cfg.thinkWarnChars) cfg.thinkAbortChars = cfg.thinkWarnChars
              // 近端窗口不能超过总窗口，否则等于没分档
              if (cfg.keepTurns && cfg.nearTurns && cfg.nearTurns > cfg.keepTurns) cfg.nearTurns = cfg.keepTurns
              // 深度分界不能小于记忆保留，否则浅替换区是负的（倒挂）
              if (cfg.deepTurns > 0 && cfg.keepTurns && cfg.deepTurns < cfg.keepTurns) cfg.deepTurns = cfg.keepTurns

              // 【2026-11-26 新增】按会话（回话）覆盖。
              // 传法：{ sessionKey:"<id>", sessionConfig:{...} } 设置；sessionConfig:null 清除。
              if (typeof body.sessionKey === "string" && body.sessionKey) {
                const ovs = (cfg.sessionOverrides && typeof cfg.sessionOverrides === "object") ? { ...cfg.sessionOverrides } : {}
                const sk = body.sessionKey
                if (body.sessionConfig === null) {
                  delete ovs[sk]
                  log("[会话覆盖] 清除 " + sk)
                } else if (body.sessionConfig && typeof body.sessionConfig === "object" && !Array.isArray(body.sessionConfig)) {
                  const v = body.sessionConfig
                  const one = {}
                  if (typeof v.disabled === "boolean") one.disabled = v.disabled
                  if (Number.isFinite(v.budgetChars) && v.budgetChars >= 0) one.budgetChars = clampBudget(v.budgetChars) ?? v.budgetChars
                  if (typeof v.autoBudget === "boolean") one.autoBudget = v.autoBudget
                  if (Number.isFinite(v.keepTurns) && v.keepTurns >= 1) one.keepTurns = v.keepTurns
                  if (Number.isFinite(v.nearTurns) && v.nearTurns >= 1) one.nearTurns = v.nearTurns
                  if (Number.isFinite(v.deepTurns) && v.deepTurns >= 0) one.deepTurns = v.deepTurns
                  if (Number.isFinite(v.triggerRatio) && v.triggerRatio > 0 && v.triggerRatio <= 1) one.triggerRatio = v.triggerRatio
                  if (Number.isFinite(v.lowWater) && v.lowWater > 0 && v.lowWater <= 1) one.lowWater = v.lowWater
                  if (Number.isFinite(v.budgetRatio) && v.budgetRatio >= 0.2 && v.budgetRatio <= 1) one.budgetRatio = v.budgetRatio
                  if (typeof v.trimImages === "boolean") one.trimImages = v.trimImages
                  // 【2026-12-10】摘要两项原来在会话作用域下点了不生效（后端白名单里没有），补齐
                  if (typeof v.summaryEnabled === "boolean") one.summaryEnabled = v.summaryEnabled
                  if (typeof v.summaryUseModel === "boolean") one.summaryUseModel = v.summaryUseModel
                  if (Number.isFinite(v.noiseRatio) && v.noiseRatio >= 0.1 && v.noiseRatio <= 0.95) one.noiseRatio = v.noiseRatio
                  // 【2026-12-12】阶梯水位三项按会话覆盖
                  if (Number.isFinite(v.ladderStart) && v.ladderStart >= 0.05 && v.ladderStart <= 1) one.ladderStart = v.ladderStart
                  if (Number.isFinite(v.ladderStep) && v.ladderStep >= 0.02 && v.ladderStep <= 1) one.ladderStep = v.ladderStep
                  if (Number.isFinite(v.ladderCeil) && v.ladderCeil >= 0.1 && v.ladderCeil <= 1) one.ladderCeil = v.ladderCeil
                  if (Number.isFinite(v.prefixAllowance) && v.prefixAllowance >= 0.02 && v.prefixAllowance <= 0.5) one.prefixAllowance = v.prefixAllowance
                  // 【2026-12-10】「压什么」四个开关按会话覆盖
                  if (typeof v.trimReasoning === "boolean") one.trimReasoning = v.trimReasoning
                  if (typeof v.trimToolCalls === "boolean") one.trimToolCalls = v.trimToolCalls
                  if (typeof v.trimToolResults === "boolean") one.trimToolResults = v.trimToolResults
                  if (typeof v.deepTrim === "boolean") one.deepTrim = v.deepTrim
                  const effKeep = Number.isFinite(one.keepTurns) ? one.keepTurns : cfg.keepTurns
                  if (Number.isFinite(one.nearTurns) && effKeep && one.nearTurns > effKeep) one.nearTurns = effKeep
                  if (Number.isFinite(one.deepTurns) && one.deepTurns > 0 && effKeep && one.deepTurns < effKeep) one.deepTurns = effKeep
                  ovs[sk] = one
                  log("[会话覆盖] 设置 " + sk + " → " + JSON.stringify(one))
                }
                cfg.sessionOverrides = ovs
              }

              saveModeFile(cfg)
              Object.assign(opt, cfg)
              // 【2026-12-10】护栏阈值改完要立刻进内存，否则要重启才生效
              for (const k of ['warnTimes', 'abortTimes', 'thinkWarnChars', 'thinkAbortChars', 'thinkGraceMs']) {
                if (Number.isFinite(cfg[k])) guardOpt[k] = cfg[k]
              }
              if (typeof cfg.popup === 'boolean') guardOpt.popup = cfg.popup
              if (Number.isFinite(cfg.summaryAttemptMs)) SUMMARY_ATTEMPT_MS = cfg.summaryAttemptMs
              if (Number.isFinite(cfg.summaryTotalMs)) SUMMARY_TOTAL_MS = cfg.summaryTotalMs
              log(`配置更新 mode=${opt.mode} budget=${opt.budgetChars} keepTurns=${opt.keepTurns} nearTurns=${opt.nearTurns} targets=${opt.targetSessions.length} summary=${opt.summaryEnabled !== false}`)
              sendJson(res, 200, { ok: true, state: buildState() })
              return
            }

            if (req.method === 'POST' && action === 'toggle') {
              const body = await readBody(req)
              const target = body.target === 'guard' ? 'guard' : 'trim'
              const on = body.on === true
              const flag = target === 'guard' ? GUARD_OFF_FLAG : TRIM_OFF_FLAG
              try {
                if (on) cleanupFile(flag)
                else writeFileSync(flag, 'off', 'utf8')
              } catch (e) {
                sendJson(res, 500, { ok: false, error: String(e?.message ?? e) })
                return
              }
              log(`切换 ${target} → ${on ? '开' : '关'}`)
              sendJson(res, 200, { ok: true, state: buildState() })
              return
            }

            sendJson(res, 404, { ok: false, error: 'unknown reasoning-trim endpoint' })
          } catch (e) {
            sendJson(res, 500, { ok: false, error: String(e?.message ?? e) })
          }
        }
        return ctx.webServer.register({ kind: 'prefix', path: '/reasoning-trim', handler })
      },
      'reasoning-context-trim: state api'
    )
  } catch (e) {
    log('状态接口注册失败: ' + (e && e.message ? e.message : e))
  }

  /* ---- 护栏：llm/stream ---- */
  ctx.on('llm/stream', (options, next) => {
    // 先记窗口再判护栏开关：关了护栏也一样要跟模型窗口算预算，否则小窗口模型一换就爆。
    noteWindowFromOptions(options)

    // 【2026-12-12】校准必须独立于护栏。护栏关了（guardOff）会直接 return next()，
    // 那样就永远读不到 usage，系数永远是 1，等于没校准。
    // 所以这里单独包一层只做 usage 捕获的透传流。
    const tapUsage = (stream) => (async function* () {
      for await (const chunk of stream) {
        if (chunk && chunk.type === 'usage' && chunk.usage != null) {
          try {
            const u = chunk.usage
            const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
            // 口径与 dsh-context 一致：prompt = input + cacheRead + cacheWrite
            const total = num(u.inputTokens) + num(u.cacheReadTokens) + num(u.cacheWriteTokens)
            if (total > 0) noteRealUsage(options.sessionId, total)
          } catch {}
        }
        yield chunk
      }
    })()

    if (guardOff()) return tapUsage(next())

    const inner = tapUsage(next())
    const blocks = new Map()
    let warnedRepeat = false
    let stopped = false

    const meta = () => `provider=${options.provider} model=${options.model} session=${options.sessionId || '-'}`

    async function waitGrace(blockLen, blockIdx) {
      if (!guardOpt.popup) {
        if (!options.signal) {
          await new Promise((r) => setTimeout(r, guardOpt.thinkGraceMs))
          return 'stop'
        }
        if (options.signal.aborted) return 'go'
        return new Promise((resolve) => {
          const t = setTimeout(() => resolve('stop'), guardOpt.thinkGraceMs)
          options.signal.addEventListener('abort', () => { clearTimeout(t); resolve('go') }, { once: true })
        })
      }
      return askViaCmdWindow({
        message: `Reasoning block #${blockIdx} is ${blockLen} chars long (limit ${guardOpt.thinkAbortChars}).`,
        graceMs: guardOpt.thinkGraceMs,
        abortSignal: options.signal,
      })
    }

    async function* guard() {
      for await (const chunk of inner) {
        if (!stopped && chunk && chunk.type === 'reasoning-delta') {
          const idx = chunk.index ?? 0
          let b = blocks.get(idx)
          if (!b) {
            b = { text: '', len: 0, warnedLong: false, awaiting: false }
            blocks.set(idx, b)
          }
          const delta = chunk.text || ''
          b.text += delta
          b.len += delta.length
          if (b.text.length > guardOpt.keepChars) b.text = b.text.slice(-guardOpt.keepChars)

          const hit = detectRepeat(b.text, {
            minTimes: guardOpt.warnTimes,
            maxUnit: guardOpt.maxUnit,
            window: guardOpt.window,
          })
          if (hit) {
            const detail = `${meta()} period=${hit.period} times=${hit.times} unit=${JSON.stringify(hit.unit)} block=${idx}`
            if (guardOpt.action === 'abort' && hit.times >= guardOpt.abortTimes) {
              stopped = true
              guardStats.aborts++
              guardStats.last = { at: new Date().toLocaleString('zh-CN', { hour12: false }), kind: 'repeat-abort', detail }
              alarm('LOOP_ABORT ' + detail, 'ABORT')
              throw new Error(`reasoning-loop-guard: 思考链连续重复「${hit.unit}」${hit.times} 次，已中断本轮`)
            }
            if (!warnedRepeat) {
              warnedRepeat = true
              guardStats.warns++
              guardStats.last = { at: new Date().toLocaleString('zh-CN', { hour12: false }), kind: 'repeat-warn', detail }
              alarm('LOOP_WARN ' + detail, 'WARN')
            }
          }

          if (!b.warnedLong && b.len >= guardOpt.thinkWarnChars) {
            b.warnedLong = true
            guardStats.longWarns++
            guardStats.last = { at: new Date().toLocaleString('zh-CN', { hour12: false }), kind: 'long-warn', detail: `chars=${b.len}` }
            alarm(`LONG_THINK_WARN ${meta()} chars=${b.len} block=${idx}`, 'WARN')
          }

          if (!b.awaiting && b.len >= guardOpt.thinkAbortChars) {
            b.awaiting = true
            alarm(`LONG_THINK_WAIT ${meta()} chars=${b.len} block=${idx} grace=${guardOpt.thinkGraceMs}ms popup=${guardOpt.popup}`, 'WARN')
            const verdict = await waitGrace(b.len, idx)
            if (verdict === 'go') {
              alarm(`LONG_THINK_ALLOWED ${meta()} block=${idx}`, 'INFO')
            } else {
              stopped = true
              guardStats.longAborts++
              guardStats.last = { at: new Date().toLocaleString('zh-CN', { hour12: false }), kind: 'long-abort', detail: `chars=${b.len}` }
              alarm(`LONG_THINK_ABORT ${meta()} chars=${b.len} block=${idx}`, 'ABORT')
              throw new Error(
                `reasoning-loop-guard: 单条思考链已累计 ${b.len} 字且${Math.round(guardOpt.thinkGraceMs / 1000)}秒无操作，已中断本轮`,
              )
            }
          }
        }

        yield chunk
      }
    }

    return guard()
  })

  /* ---- 裁剪：包装 session.deriveMessages ---- */
  // 【2026-11-29】抽成独立函数，好让 apply() 结尾能抢先对已有 session 包装，
  // 不必等第一条用户消息触发 pre-step。
  // 【2026-12-10】保留原始 deriveMessages 引用：pre-step 里要「预判切点」，
  // 必须拿到**未裁剪**的全量消息。包装后的版本返回的是裁剪结果，
  // 拿它去预判等于拿昨天的答案做今天的题。
  const rawDerive = new Map()
  function wrapSession(session, sessionKey) {
    if (!session || patched.has(session)) return false
    patched.add(session)
    try {
      const orig = session.deriveMessages.bind(session)
      rawDerive.set(sessionKey, orig)
      let loggedOnce = false
      session.deriveMessages = () => {
        const msgs = orig()
        if (!Array.isArray(msgs)) return msgs
        try {
          const off = trimOff()
          const r = trimMessages(msgs, sessionKey, opt, off)
          // 【2026-12-12】记下「这次真正要发出去的内容有多大」，
          // 等 llm/stream 的 usage 回来时与真实 token 配成一对做校准。
          // 必须记 r.msgs 的体积（裁剪后、真正发送的那份），不是原始 msgs。
          const finalMsgs = withAnchors(r.msgs)
          try { noteEstimated(sessionKey, countChars(finalMsgs)) } catch {}
          if (!loggedOnce) {
            loggedOnce = true
            log(`[生效] session=${sessionKey} 原始=${msgs.length} 条 → 返回=${finalMsgs.length} 条 changed=${r.changed} trimOff=${off}`)
          }
          return finalMsgs
        } catch (e) {
          log('裁剪失败: ' + (e && e.stack ? e.stack : e))
          return msgs
        }
      }
      log(`[包装] session=${sessionKey} deriveMessages 已接管`)
      return true
    } catch (e) {
      log('[包装失败] ' + (e && e.message))
      return false
    }
  }

  /* ---- 重启后抢先接管已有 session ---- */
  // 目的：重启后若没人发消息，pre-step 不触发 → 第一条请求走全量历史。
  // 这里在 apply 时主动扫一遍，把已经在内存里的 session 先包装好。
  try {
    const probes = [
      () => ctx.agents && typeof ctx.agents.list === 'function' ? ctx.agents.list() : null,
      () => ctx.agent && typeof ctx.agent.list === 'function' ? ctx.agent.list() : null,
      () => ctx.get('agents') && typeof ctx.get('agents').list === 'function' ? ctx.get('agents').list() : null,
    ]
    let list = null
    for (const p of probes) {
      try { const v = p(); if (v && (Array.isArray(v) || typeof v[Symbol.iterator] === 'function')) { list = v; break } } catch { /* 继续试下一个 */ }
    }
    if (list) {
      let n = 0
      for (const a of list) {
        const sess = (a && a.session) || a
        if (sess && sess.deriveMessages) {
          const sk = sess.id || String(sess)
          if (wrapSession(sess, sk)) n++
        }
      }
      if (n > 0) log(`[抢先] 重启后立刻接管 ${n} 个已有会话`)
      else log('[抢先] 扫描完成，暂无可接管会话（等首条消息触发 pre-step）')
    } else {
      log('[抢先] 拿不到 agent 列表 API，沿用 pre-step 延迟接管（功能不受影响）')
    }
  } catch (e) {
    log('[抢先] 扫描失败（不影响正常流程）: ' + (e && e.message ? e.message : e))
  }

/* ---- 裁剪：agent/pre-step ---- */
  // 【2026-12-10】预判切点 + 同步摘要。
  // 用户原话：「摘要应该也可以进行同步放进去，只是裁剪的时候，要等待他弄好后再进行裁剪，
  // 然后再同步插入就可以了，也就是说可以延缓裁剪然后一起一步进行」；
  // 以及「我们对后面已经过去的内容先预先提前找到一个切点，他之后要对后面的这些进行省略占位，
  // 可以预先找到缺点，然后对后面的进行模型总结，然后再进行省略」。
  //
  // 旧做法的问题：deriveMessages 是同步的，等不了模型，所以只能「本轮用上一轮的摘要」，
  // 摘要永远滞后一轮。而 pre-step 是异步的 —— 在这里先干跑一次拿到切点和素材，
  // 把模型摘要算好塞进 modelSummary，随后 deriveMessages 真正裁剪时就能一步用上。
  //
  // 代价：pre-step 每轮都多一次干跑（纯 CPU，几毫秒到几十毫秒）。
  // 收益：摘要不再滞后，且「要压的那段」和「算摘要的素材」严格对应同一次裁剪。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (payload && payload.signal && payload.signal.aborted) return decision

    try {
      const agent = payload && payload.agent
      const session = agent && agent.session
      if (!session) return decision
      // 后台模型总结要知道用哪个 provider/model
      lastAgent = agent

      const sessionKey = session.id || String(session)

      wrapSession(session, sessionKey)

      // 【2026-12-10】前瞻预总结。
      // 用户原话：「在这个递增式的上下文里，后面选择一个切点。切点后方的内容虽然会移动到更后面去，
      // 但是那个切点的内容是不变的，也就是说，记录那个切点附近的上下文特征就可以提前进行模型总结，
      // 然后同步进行省略替换」。
      //
      // 依据：msgs 是只追加的。第 N 条消息一旦落盘就不会再变，等消息涨到 2N 条时，
      // 前 N 条的字节完全一致。而 nearFrom 之后是原文窗口（永不压），
      // nearFrom 之前的内容随着轮次增长**迟早全部会被压掉**。
      // 所以「将来要压的那段」现在就能确定，也现在就能总结 —— 不必等触发水位。
      //
      // 与上一版「触发时同步等」的区别：那个要等 5 分钟且只在触发那一轮等；
      // 这个是提前多轮分散算，真到裁剪时摘要早就现成，零等待。
      if (opt.summaryEnabled && opt.summaryUseModel && !trimOff()) {
        const raw = rawDerive.get(sessionKey)
        if (raw && !summaryInflight.has(sessionKey)) {
          let probe = null
          try {
            const all = raw()
            if (Array.isArray(all) && all.length > 0) {
              probe = trimMessages(all, sessionKey, opt, true)
            }
          } catch (e) {
            log('[预判] 干跑异常：' + (e && e.message ? e.message : e))
          }

          if (probe) {
            // 两个来源的素材，取「最靠后的那个安全边界」：
            // ① 真会裁 → 用这次算出的 keepFrom（马上要压的就是它之前）
            // ② 还不会裁 → 用 nearFrom（原文窗口起点，它之前的迟早要压）
            const bound = probe.willTrim ? probe.keepFrom : probe.nearFrom
            if (Number.isFinite(bound) && bound > 0) {
              // 素材从现有历史里抓：用 harvest 那套规则扫 [0, bound)
              const h = { users: [], files: new Set(), conclusions: [], errors: [], msgs: 0, chars: 0, raw: [], rawChars: 0, ledger: [], pendingCalls: new Map() }
              try {
                const all = raw()
                for (let i = 0; i < Math.min(bound, all.length); i++) harvestMessage(all[i], h)
              } catch (e) {
                log('[预判] 采集异常：' + (e && e.message ? e.message : e))
              }

              // 去重：bound 是单调递增的（消息只增不减），所以不能拿它做等值比较——
              // 那样每轮都会「值变了 → 重算」，等于每轮烧一次模型。
              // 改成「涨够了才重算」：已总结到 upTo，新边界超过它 30% 才再跑一次。
              // 这样一次裁剪周期里最多跑两三次，且都是后台，不阻塞。
              const upTo = prewarmedAt.get(sessionKey) || 0
              const grownEnough = upTo === 0 || bound > upTo * 1.3
              if (h.raw.length > 0 && grownEnough) {
                prewarmedAt.set(sessionKey, bound)
                log(`[预判] session=${sessionKey} 边界=${bound}（${probe.willTrim ? '即将裁剪' : '前瞻'}）素材=${h.raw.length} 段，开始分段摘要`)
                // 【2026-12-10】改走分段流程：不再「一次性把全部历史压成一段」，
                // 而是切成 SEG_CHARS 的等份、逐节生成 L1、同级攒够就合并升级。
                // 好处：① 单次送模型的输入受控（≤12000 字）；② 老段可复用，不必重算；
                //      ③ 上下文保持在个位数摘要，不会滚成一条越来越长的长条。
                const startAt = Date.now()
                summaryInflight.add(sessionKey)
                void (async () => {
                  try {
                    // 取这个会话实际生效的 segChars：会话级覆盖优先，否则用全局值。
                    // 不能直接用 liveOpt.segChars——它是全局 opt，读不到 sessionOverrides。
                    const _ovAll2 = liveOpt && liveOpt.sessionOverrides
                    const _ov2 = _ovAll2 && typeof _ovAll2 === 'object' ? _ovAll2[sessionKey] : null
                    const segCharsNow = (_ov2 && Number(_ov2.segChars)) || (liveOpt && liveOpt.segChars)
                    await rebuildSegments(sessionKey, raw(), bound, segCharsNow)
                    const segs = summarySegs.get(sessionKey) || []
                    const ready = segs.filter((s) => s.text).length
                    log(`[预判] 分段摘要就绪 ${ready}/${segs.length} 个，耗时 ${Date.now() - startAt}ms（下次裁剪直接插入）`)
                  } catch (e) {
                    log('[预判] 分段摘要异常：' + (e && e.message ? e.message : e))
                  } finally {
                    summaryInflight.delete(sessionKey)
                  }
                })()
              }
            }
          }
        }
      }

      return decision
    } catch (e) {
      log('处理失败: ' + (e && e.stack ? e.stack : e))
      return decision
    }
  }, { prepend: true })
}
