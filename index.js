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

const MARK_TAIL = '\n…（后文已截断）'

function clipTextTail(s, cap, marker) {
  if (typeof s !== 'string') return s
  const mk = marker || MARK_TAIL
  // 【2026-11-29】幂等要求：截断结果的长度必须 <= cap，否则下一轮「还能再截」，
  // 每轮都重算一次 → 前缀漂移 → KV 缓存全废（仿真实测 157 条不幂等）。
  // 所以截的容量是 cap - mk.length，并先判断「是否已带标记」直接返回。
  if (s.length <= cap) return s
  if (s.endsWith(mk)) return s
  const room = Math.max(0, cap - mk.length)
  return s.slice(0, room) + mk
}

/** 工具结果就地截断：保留消息骨架与 toolCallId，只切内容尾巴。 */
function clipToolResult(m, cap, stat) {
  const c = m && m.content
  let before = 0
  let after = 0
  let out

  if (typeof c === 'string') {
    before = c.length
    const cut = clipTextTail(c, cap)
    after = cut.length
    out = { ...m, content: cut }
  } else if (Array.isArray(c)) {
    const blocks = c.map((b) => {
      if (b && typeof b.text === 'string') {
        before += b.text.length
        const cut = clipTextTail(b.text, cap)
        after += cut.length
        return { ...b, text: cut }
      }
      return b
    })
    out = { ...m, content: blocks }
  } else {
    return { msg: m, saved: 0 }
  }

  const saved = before - after
  if (saved > 0 && stat) stat.saved += saved
  return { msg: out, saved }
}

/**
 * 工具调用参数就地截断：JSON 字符串按长度硬切会破坏结构（上游解析失败就整轮 400），
 * 所以先 JSON.parse，递归找最长的那个字符串值切它——保住 JSON 合法性。
 */
function clipCallArgs(b, cap, stat) {
  const raw = typeof b.arguments === 'string' ? b.arguments : null
  if (!raw || raw.length <= cap) return { block: b, saved: 0 }

  try {
    const obj = JSON.parse(raw)
    let longestKey = null
    let longestLen = 0
    const walk = (v, path) => {
      if (typeof v === 'string') {
        if (v.length > longestLen) { longestLen = v.length; longestKey = path }
      } else if (Array.isArray(v)) {
        v.forEach((x, i) => walk(x, path.concat(i)))
      } else if (v && typeof v === 'object') {
        for (const k of Object.keys(v)) walk(v[k], path.concat(k))
      }
    }
    walk(obj, [])
    if (longestKey && longestLen > cap) {
      let cur = obj
      for (let i = 0; i < longestKey.length - 1; i++) cur = cur[longestKey[i]]
      const leaf = longestKey[longestKey.length - 1]
      cur[leaf] = clipTextTail(cur[leaf], cap, '…（参数已截断）')
      const next = JSON.stringify(obj)
      if (next.length < raw.length) {
        if (stat) stat.saved += raw.length - next.length
        return { block: { ...b, arguments: next }, saved: raw.length - next.length }
      }
    }
  } catch {
    /* JSON 不合法就别硬切，退回不清 —— 宁可多占体积也不能让请求变非法 */
  }
  return { block: b, saved: 0 }
}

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

// 给图片块换成的占位文本。
// 保留 attachmentId 是有意的：以后你说「我之前发的那张图」，我还知道自己见过图、
// 知道是哪一张，只是看不到内容——比整段失忆好。
function imagePlaceholder(b) {
  const a = (b && b.attachment) || {}
  const id = a.attachmentId || a.id || '?'
  const parts = []
  if (a.name) parts.push(JSON.stringify(a.name))
  if (a.width && a.height) parts.push(`${a.width}x${a.height}`)
  const meta = parts.length > 0 ? parts.join(' ') + ' ' : ''
  return `[图片已省略 ${meta}(${id})：为了控制请求体积，这张图的字节不再随请求发送]`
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
  for (const m of msgs) {
    const role = m && (m.role || m.type)
    if (role === 'system' || role === 'developer') sys.push(m)
    else body.push(m)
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
      return { msgs: out, trimmed: true }
    }
    // 重建没成功（拿不到摘要/无可保留）：退回 applyBudget 兜底
    const stat = { reasoning: 0, toolCall: 0, toolResult: 0, dropped: 0, saved: 0, textKept: 0, budgetDropped: 0, injectTask: 0, injectTaskSaved: 0, injectGen: 0, injectGenSaved: 0, image: 0, imageSaved: 0 }
    const res = applyBudget(msgs, HARD_LIMIT_TARGET, stat, HARD_LIMIT_TARGET)
    const fallback = (res && Array.isArray(res.msgs)) ? res.msgs : msgs
    log(`[重建] session=${sessionKey} 重建未成功，退回 applyBudget（${before} → ${countChars(fallback)}）`)
    return { msgs: fallback, trimmed: !!(res && res.changed) }
  } catch (e) {
    log('[硬线] 检查失败: ' + (e && e.message ? e.message : e))
    return { msgs: msgs, trimmed: false }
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
    const finalMsgs = (fixed && Array.isArray(fixed.msgs)) ? fixed.msgs : rebuilt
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

// 【2026-11-29】新方案：无意义内容**直接删除**（不是换占位）
//
// 什么叫「无意义」：
//   · tool 消息 —— 工具的输出，结论已经被 assistant 正文写过一遍了
//   · 只含 reasoning / tool-call、没有 text 的 assistant 消息 —— 思维链本身
//
// 为什么删而不是换占位：
//   换占位后消息条数不减，每轮仍要序列化、仍占请求体、仍算 KV 缓存。
//   删掉才是真省。
//
// 安全前提：调用方保证只对 `keepTurns` 之外的历史调用，
//          且调用后必须跑 repairToolPairing（否则 tool-call 配不上会 400）。
function dropMeaningless(msgs, fromIdx, stat) {
  const out = []
  let droppedTool = 0
  let droppedReason = 0
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (!m || i >= fromIdx) { out.push(m); continue }
    // ① 工具消息整条删
    if (isToolMessage(m)) {
      if (m && m.source && m.source.kind === SUMMARY_KIND) { out.push(m); continue }
      droppedTool++
      if (stat) stat.saved += msgChars(m)
      continue
    }
    // ② 纯思维链 / 纯工具调用的 assistant 消息整条删
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      const hasText = m.content.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
      if (!hasText) {
        droppedReason++
        if (stat) stat.saved += msgChars(m)
        continue
      }
    }
    out.push(m)
  }
  if (stat) {
    stat.dropped = (stat.dropped || 0) + droppedTool + droppedReason
    stat.toolResult = (stat.toolResult || 0) + droppedTool
    stat.reasoning = (stat.reasoning || 0) + droppedReason
  }
  return out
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
      mkdirSync(dirname(SUMMARY_STORE_FILE), { recursive: true })
      writeFileSync(SUMMARY_STORE_FILE, JSON.stringify({ model, prev, gen }), 'utf8')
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
const SUMMARY_ATTEMPT_MS = 120000
// 整个模型总结的总上限（含重试）。到点无论如何收尾，让本轮继续用现有摘要。
const SUMMARY_TOTAL_MS = 300000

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
async function generateModelSummary(ctx, agent, prevText, rawBlock, signal, gen) {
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
  parts.push('【本次要压缩的对话】\n' + rawBlock.slice(0, 100000))
  parts.push(buildModelSummaryPrompt(gen))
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
// 内层最长的合法路径是 SUMMARY_TOTAL_MS(5 分钟)，外层加 60 秒余量兜底。
// （原来是 120000，会提前掐断内层本来要跑满 5 分钟的请求。）
const SUMMARY_WARM_TIMEOUT_MS = SUMMARY_TOTAL_MS + 60000
let warmWarned = false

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
  const timer = setTimeout(() => { try { ac.abort() } catch { /* ignore */ } }, SUMMARY_WARM_TIMEOUT_MS)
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

// 自动预算把预算收窄后，保留窗口也得跟着缩，否则 70 轮的原文本身就比整个预算还大：
// 扫描点永远落在 byTurns 之后 → 每轮都判 tight → 每轮裁一次（仿真实测 127 次/400 轮，峰值反超预算）。
const MIN_KEEP_TURNS = 6
const MIN_NEAR_TURNS = 3

function trimMessages(msgs, sessionKey, opt, dryRun) {
  // 【2026-11-26 新增】按会话覆盖：把 sessionOverrides[sessionKey] 叠到 opt 上。
  // 放在最前面，后面所有计算（effectiveBudget / budgetScale / 各分支）都自动用上。
  // disabled=true 表示这个会话完全不裁（原样返回）。
  const _ovAll = opt && opt.sessionOverrides
  const _ov = _ovAll && sessionKey && typeof _ovAll === 'object' ? _ovAll[sessionKey] : null
  if (_ov) {
    if (_ov.disabled === true) {
      log(`[会话覆盖] ${sessionKey} disabled=true → 本会话不裁剪`)
      // 【2026-11-29】disabled=true 也要过硬线：这是「这个会话完全不裁」，
      // 若全量超 8MiB 直发会 422，硬线是唯一的最后一道保险。
      const hd = enforceHardLimit(msgs, sessionKey, opt)
      return { msgs: hd.msgs, changed: hd.trimmed, hardTrimmed: hd.trimmed }
    }
    opt = { ...opt, ..._ov }
  }
  // 自动预算：budgetChars 是字符、模型窗口是 token，两者靠「中文 1:1 最坏上界」对齐。
  // 这里把用户设定值收窄到「当前模型窗口 × budgetRatio」，避免切到小窗口模型（如 131072）
  // 时一上来就超两倍——那种情况下插件还没介入，请求已经被上游拒了。
  // 未知窗口时 effectiveBudget 原样返回用户设定值，行为与改造前一致。
  const handBudget = Number(opt.budgetChars)
  const effBudget = effectiveBudget(opt)
  opt = { ...opt, budgetChars: effBudget }
  // 窗口预算缩到多少，保留轮数就按同比例缩（只缩不放）。
  // 不缩的话「保留 70 轮」这一件事本身就超预算，裁剪变成每轮都发生。
  const budgetScale = Number.isFinite(handBudget) && handBudget > 0 && effBudget > 0
    ? Math.min(1, effBudget / handBudget)
    : 1
  const assistantIdx = []
  msgs.forEach((m, i) => { if (m && m.role === 'assistant') assistantIdx.push(i) })
  const total = assistantIdx.length
  // 兜底：0 / NaN 会算成 undefined 索引，让整个窗口失效，所以这里再夹一次
  const keepN = Math.max(MIN_KEEP_TURNS, Math.floor(Number(opt.keepTurns) * budgetScale) || 1)
  const byTurns = total > keepN ? assistantIdx[total - keepN] : 0
  // 近端窗口：这一段的工具输出/思维链都是原文；它到 keepN 之间只留正文（记不清细节但记得过程）
  const nearTurns = Math.max(MIN_NEAR_TURNS, Math.min(Math.floor(Number(opt.nearTurns) * budgetScale) || keepN, keepN))
  const nearFrom = total > nearTurns ? assistantIdx[total - nearTurns] : 0

  // 【2026-11-20】深度替换的分界点：按「轮」算，而不是按预算扫描出来的 keepFrom。
  // keepFrom 由体积决定、每轮都在动；用它当深/浅分界会让正文在某个不确定的轮次突然全没，
  // 表现为「记得最近的事，再往前就一片空白」。改成轮次后：浅替换区固定有 (deepTurns-nearTurns) 轮正文可读。
  // deepTurns<=0 时自动取 keepTurns+100（浅、深各留 100 轮额度）。
  const deepTurnsRaw = Number(opt.deepTurns) > 0 ? Number(opt.deepTurns) : (keepN + 100)
  // 深度分界至少要 >= keepN，否则会出现「keepFrom 之内的正文反而被抹」的倒挂
  const deepN = Math.max(keepN, Math.floor(deepTurnsRaw * budgetScale) || keepN)
  const deepFrom = total > deepN ? assistantIdx[total - deepN] : 0

  // 触发水位：到 budgetChars 的这个比例就该压，而不是等撑爆（1.0）才动。
  // 语义压缩的代价是「一次重写 = 前缀失效 = 整段按原价重算」，所以宁可在 60% 一次性
  // 压到 25%，也不要等到 95% 才慌慌张张压一次、下一轮又贴边。
  const triggerRatio = Number.isFinite(opt.triggerRatio) && opt.triggerRatio > 0 && opt.triggerRatio <= 1
    ? opt.triggerRatio : 1

  // 预算制：从末尾往前累加，一旦超过触发点就从那里开始清，防止上下文爆表
  let keepFrom = byTurns
  if (opt.budgetChars > 0) {
    const triggerChars = Math.floor(opt.budgetChars * triggerRatio)
    let acc = 0
    for (let i = msgs.length - 1; i >= 0; i--) {
      acc += msgChars(msgs[i])
      if (acc > triggerChars) { keepFrom = Math.max(keepFrom, i + 1); break }
    }
    // 缓存滞回：既然这次已经动刀（保留窗口的前缀必然失效），就一次砍到低水位，
    // 让后面几十轮都回到「不裁、只往后追加」的快路径，而不是每轮都重算一遍保留窗口。
    // 低水位要扣掉「已占位前缀」的额度，否则 前缀+保留段 一叠加立刻又超，等于每轮都裁。
    //
    // 关键（踩过的坑）：光看 keepFrom > byTurns 不够。如果「保留 N 步」本身就已经顶到水位，
    // 预算扫描给出的点会落在 byTurns 上（或更后），条件不成立 → 不砍 → 下一轮又刚好超一点
    // → 每轮裁一次、每轮整段重算。所以这里改成：只要「连最近 N 步都装不下」，就照样砍到低水位。
    const tailAtWindow = countChars(msgs.slice(byTurns))
    const tight = keepFrom > byTurns || tailAtWindow > triggerChars
    if (tight) {
      const allowance = Math.floor(opt.budgetChars * (opt.prefixAllowance ?? 0.12))
      const low = Math.max(0, Math.floor(opt.budgetChars * (opt.lowWater ?? 0.85)) - allowance)
      let acc2 = 0
      let lowFrom = keepFrom
      for (let i = msgs.length - 1; i >= 0; i--) {
        acc2 += msgChars(msgs[i])
        if (acc2 > low) { lowFrom = i + 1; break }
      }
      // 起点不要落在 tool 消息上（它得跟着上面的助手消息一起留，否则配对断）
      while (lowFrom < msgs.length && msgs[lowFrom] && msgs[lowFrom].role === 'tool') lowFrom++
      if (lowFrom < msgs.length) keepFrom = Math.max(keepFrom, lowFrom)
    }
  }

  // 通用模式 trim：只清思维链和工具内容，保留消息骨架
  // 专用模式 purge：把没有正文的助手消息整条删掉（更狠，用于指定会话）
  // 专用模式只在「明确勾选」的会话上生效；一个都没勾 = 什么都不删（更安全）。
  // （旧行为是未勾选 = 全部会话都按专用清，太容易因为忘勾而误伤。）
  const purge = opt.mode === 'purge' && opt.targetSessions.includes(sessionKey)

  let cleaned = cleanedUpTo.get(sessionKey) || 0
  if (keepFrom < cleaned) cleaned = 0
  // pending 用「轮」计（助手消息条数），不是消息条数：一轮里常跟着好几条工具消息，
  // 用索引差会让 batchTurns 缩水成实际几轮，于是每隔几轮就裁一次、缓存反复失效。
  // 注意：pending 的语义是「攒够多少轮才动刀」。以前按 assistant 消息条数算，
  // 但一轮里我常连调十几个工具 = 十几条 assistant，于是 batchTurns=30 实际只等于 2~3 轮真实对话，
  // 结果每几分钟就裁一次、每轮都破 KV 前缀（日志里 5~10 分钟一次「例行整理」）。
  // 改成按 user 消息计，30 就是 30 个真实轮次。
  let pending = 0
  msgs.forEach((m, i) => {
    if (m && m.role === 'user' && i >= cleaned && i < keepFrom) pending++
  })

  // 去重键带 keepFrom（不是 total）：total 每轮都变会让 seen 去重失效、日志每轮刷一遍
  const key = sessionKey + ':' + keepFrom
  if (!seen.has(key)) {
    const roles = new Set()
    const types = new Set()
    msgs.slice(0, 400).forEach((m) => {
      if (!m) return
      roles.add(String(m.role || m.type))
      if (Array.isArray(m.content)) m.content.forEach((b) => { if (b) types.add(String(b.type)) })
    })
    log(`[结构] session=${sessionKey} 总消息=${msgs.length} assistant=${total} keepFrom=${keepFrom} 待清=${pending} 角色=${[...roles].join('|')} 块类型=${[...types].join('|')}`)
    const sample = msgs.find((m) => m && m.role === 'assistant')
    if (sample) log('[样本] assistant 顶层键=' + Object.keys(sample).join(',') + ' 内容块=' + (Array.isArray(sample.content) ? sample.content.map((b) => b && b.type).join(',') : typeof sample.content))
    seen.add(key)
  }

  // budgetChars = 0 表示关掉预算限制。不能当成"预算为 0"，否则每轮都被判超预算。
  const budget = opt.budgetChars > 0 ? opt.budgetChars : Number.POSITIVE_INFINITY
  const curChars = countChars(msgs)
  const triggerAt = budget === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Math.floor(budget * triggerRatio)

  // 快路径：上次发出去的那份原样复用，只往后追加新消息——前缀逐字节不变，缓存全中。
  // 只有两种情况才值得动刀（动一次=前缀失效=整段按原价重算）：
  //   ① 体积超预算（膨胀，这是插件的主目标，无条件执行）
  //   ② 攒够 batchTurns 轮 **且** 窗口已经不小（例行整理；窗口还小的时候裁了也没省多少，纯亏）
  //   ③ 纯占位消息占到阈值（旧历史已经没信息量了，该清出去）
  // 【2026-11-29】手动重建优先：跳过一切快路径与常规裁剪，直接重建。
  if (forceRebuild) {
    forceRebuild = false
    forceTrim = false
    const rebuilt = rebuildContext(msgs, sessionKey, { reason: '手动触发（/api/rebuild）' }, opt)
    trimCache.delete(sessionKey)
    return { msgs: rebuilt, changed: true, rebuilt: true }
  }
  if (!forceTrim) {
    const c = trimCache.get(sessionKey)
    if (c && c.atLen <= msgs.length) {
      // （以前只缓存了前缀 slice(0,keepFrom)，拼回来会把保留窗口整段丢掉。）
      const tail = msgs.slice(c.atLen)
      const keptChars = countChars(c.out)
      const tailChars = countChars(tail)
      const outChars = keptChars + tailChars
      const overSize = outChars > triggerAt
      // 例行整理的门槛必须跟着触发水位走，否则它会抢先触发：
      // 原来写死 `outChars > budget * 0.5`，而 keepTurns=70 的保留窗口本身就有 50 万字符，
      // 于是攒够 30 轮就必然成立 → 到 50 万就压到 16%，triggerRatio 完全没机会生效。
      // 现在改成「攒够轮次 且 已达到触发水位的 80%」，两种机制才不打架。
      const routine = pending >= opt.batchTurns && outChars > triggerAt * 0.8
      // 噪声比必须按**字符**算（2026-11-19 修）：按条数算会死循环。
      // 占位消息清成「…」骨架后条数不变，条数比例永远压不下去 → 每轮判脏 →
      // 每轮裁一次 → 每轮破 KV 前缀。字符比例才反映真实语义：骨架只剩几十字节。
      // 分母只能是「历史段」：拿整个 out 当分母的话，保留窗口里的骨架会稀释它。
      const noiseRatioNow = (c.histChars || 0) > 0 ? (c.noiseChars || 0) / c.histChars : 0
      const noisy = noiseRatioNow > opt.noiseRatio
      if (!overSize && !routine && !noisy) {
        const merged = c.out.concat(tail)
        // 【2026-11-29】快路径也要过硬线：这是最常走的出口（攒够轮次前每轮都走这里），
        // 缓存可能来自旧配置（那时预算更大），拼上新尾部后仍可能超 8MiB。
        const hm = enforceHardLimit(merged, sessionKey, opt)
        const finalMsgs = hm.msgs
        trimCache.set(sessionKey, {
          out: finalMsgs, atLen: msgs.length,
          noise: c.noise || 0, histLen: c.histLen || 0,
          noiseChars: c.noiseChars || 0, histChars: c.histChars || 0,
        })
        return { msgs: finalMsgs, changed: hm.trimmed, hardTrimmed: hm.trimmed }
      }
      log(`[裁剪] session=${sessionKey} ${overSize ? `到水位 ${(triggerRatio * 100).toFixed(0)}%` : routine ? '例行整理' : `纯占位占 ${(noiseRatioNow * 100).toFixed(0)}%`}：上次 ${keptChars} + 新增 ${tailChars} = ${outChars} / 触发点 ${triggerAt}（预算 ${budget}）`)
    }
    // 没有缓存就往下走，裁一次建好缓存（否则会把未裁剪的原始历史发出去）
  }
  const stat = { reasoning: 0, toolCall: 0, toolResult: 0, dropped: 0, saved: 0, textKept: 0, budgetDropped: 0, injectTask: 0, injectTaskSaved: 0, injectGen: 0, injectGenSaved: 0, image: 0, imageSaved: 0 }
  // 摘要素材：只从「即将被压缩的那段历史」里抓，抓完再替换，顺序不能反
  const harvest = { users: [], files: new Set(), conclusions: [], errors: [], msgs: 0, chars: 0, raw: [], rawChars: 0, ledger: [], pendingCalls: new Map() }
  let out = []
  let touched = false

  for (let i = 0; i < msgs.length; i++) {
    const msg = msgs[i]
    if (!msg) continue
    // 上一轮自己插的摘要不该被当成历史再处理一遍（正常不会出现在 msgs 里，防御性跳过）
    if (isSummaryMessage(msg)) continue
    if (i < keepFrom) harvestMessage(msg, harvest)

    // 【2026-11-29 定稿】近端窗口（最近 nearTurns 轮）**一律原文，一个字节都不改**。
    // 这是用户明确要求的：「保留一定轮次过后再进行省略，不影响到窗口进行工作，
    // 要和工具类走一样的路径；工具是 100 轮它就是 100 轮，工具是 50 轮它就是 50 轮」。
    //
    // 所以这里必须放在所有压缩逻辑**之前**——注入压、工具截断、reasoning 占位
    // 全都只在「出了近端窗口」之后才发生。之前把注入压缩写在这上面，导致
    // 最近那轮正在执行的 dream 指令被压掉，属于破坏工作。
    if (i >= nearFrom) { out.push(msg); continue }

    // ---- 以下只处理「出了近端窗口」的历史，轮次口径与工具完全一致 ----

    // 【2026-12-09】图片剔除：和工具走同一个轮次口径（出了近端窗口就剔）。
    //
    // 为什么不早剔：用户定调「保留一定轮次过后再进行省略，不影响到窗口进行工作，
    // 要和工具类走一样的路径；工具是 100 轮它就是 100 轮」——图片同理。
    // 为什么不晚剔：ImageBlock 只是「附件引用 + offloaded 开关」，真正的字节是
    // 请求组装时才 base64 内联的。不把它标成 offloaded，这张图会**永远**随每次请求
    // 重发一遍——这正是 8MB 请求体超限的真凶，而 reasoning/工具那套全是文字，压不到它。
    //
    // 做法：**只把 `offloaded` 置 true，块本身不动**。
    // DSH 的组装逻辑见到它会调 `offloadedImageText()` 换成占位文本（含 attachmentId
    // 与只读路径），不再发一个字节。这比「删块」或「换成 text 块」都安全——
    // 消息的 content 结构完全不变，只是少了一个布尔字段的分支。
    {
      const imgs = imageBlocksOf(msg)
      if (imgs.length > 0 && opt.trimImages !== false) {
        const saved0 = imageOffloadSavedTokens(msg)
        const nextContent = []
        let n = 0
        for (const b of msg.content) {
          if (b && b.type === 'image' && b.offloaded !== true) {
            nextContent.push({ ...b, offloaded: true })
            n++
          } else {
            nextContent.push(b)
          }
        }
        if (saved0 > 0 && n > 0) {
          stat.saved += saved0
          stat.image = (stat.image || 0) + n
          stat.imageSaved = (stat.imageSaved || 0) + saved0
          touched = true
          out.push({ ...msg, content: nextContent })
          continue
        }
      }
    }

    // 任务型注入（dream/reflect）：出了近端窗口就**直接深度压**成首行 + 占位。
    // 用户定调（2026-11-29）：「这种消息它不是注入式的，不是没什么用吗？超过轮次过后，
    // 直接深度压就行了」——不做形态区分，不保留 id 清单。
    // 近端窗口内（i >= nearFrom）已在上面原文跳过，所以正在执行的那轮永远完整。
    if (isInjectedTaskMessage(msg)) {
      if (purge) {
        stat.dropped++
        touched = true
        continue
      }
      const slim = slimInjectedTask(msg, opt.placeholder)
      const before = msgChars(msg)
      const after = msgChars(slim)
      if (after < before) {
        stat.saved += before - after
        // 【2026-11-29】注入压缩单独计数。原来混进 textKept，日志上「保留正文块」
        // 看不出注入贡献了多少，排查时得靠猜。
        stat.injectTask = (stat.injectTask || 0) + 1
        stat.injectTaskSaved = (stat.injectTaskSaved || 0) + (before - after)
        touched = true
        out.push(slim)
        continue
      }
    }

    // 其余「任务完成后就没用」的注入（报时 / 记忆注入 / 唤醒卡片）。
    if (opt.trimToolResults !== false) {
      const slimG = slimInjectedGeneric(msg, opt.placeholder)
      if (slimG) {
        if (purge) {
          stat.dropped++
          touched = true
          continue
        }
        const before = msgChars(msg)
        const after = msgChars(slimG)
        if (after < before) {
          stat.saved += before - after
          // 其余注入（报时 / 记忆注入 / 唤醒卡片）单独计数
          stat.injectGen = (stat.injectGen || 0) + 1
          stat.injectGenSaved = (stat.injectGenSaved || 0) + (before - after)
          touched = true
          out.push(slimG)
          continue
        }
      }
    }
    // 【2026-11-20】正文是否深替换，改为按轮次（deepFrom）判定，不再看 keepFrom。
    // keepText=true → 正文保留（浅替换段）；false → 正文也换占位（深度段）。
    const keepText = i >= deepFrom

    if (isToolMessage(msg)) {
      if (opt.trimToolResults) {
        if (purge) {
          stat.dropped++
          stat.toolResult++
          touched = true
        } else {
          // 通用模式：保留消息骨架，把内容换成占位，配对关系不断
          const slim = { ...msg, content: [{ type: 'text', text: opt.placeholder }] }
          stat.saved += Math.max(0, msgChars(msg) - msgChars(slim))
          stat.toolResult++
          touched = true
          out.push(slim)
        }
      } else {
        out.push(msg)
      }
      continue
    }

    if (msg.role !== 'assistant') { out.push(msg); continue }

    const content = msg.content
    if (!Array.isArray(content)) { out.push(msg); continue }

    const texts = content.filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
    if (texts.length === 0) {
      if (purge) {
        stat.dropped++
        touched = true
        continue
      }
      // 通用模式：留下骨架（思维链占位 + 空参数工具调用），消息本身不删
      const keep0 = []
      const rz0 = content.find(isReasoningBlock)
      if (rz0) {
        const prev0 = rz0.text || rz0.thinking || ''
        if (prev0 && prev0 !== opt.placeholder) stat.saved += prev0.length
        const slim0 = { ...rz0, text: opt.placeholder }
        delete slim0.thinking
        keep0.push(slim0)
        stat.reasoning++
      }
      for (const b of content) {
        if (b === rz0) continue
        if (isToolCallBlock(b)) {
          // 工具调用块必须保留：它的 id 是后续 tool 消息 toolCallId 的唯一配对依据，
          // 整个丢掉会让 DeepSeek 报 "tool result has no matching call"。
          keep0.push(opt.trimToolCalls ? clearCallArgs(b, stat) : b)
        } else if (typeof b.text === 'string') {
          stat.saved += b.text.length
        }
      }
      touched = true
      out.push({ ...msg, content: keep0 })
      continue
    }

    const keep = []
    const rzBefore = stat.reasoning
    const callBefore = stat.toolCall
    const rz = content.find(isReasoningBlock)
    if (rz) {
      const prev = rz.text || rz.thinking || ''
      if (prev && prev !== opt.placeholder) stat.saved += prev.length
      const slim = { ...rz, text: opt.placeholder }
      delete slim.thinking
      keep.push(slim)
      stat.reasoning++
    }
    for (const t of texts) {
      if (opt.deepTrim && !keepText) {
        // 深度降级：这条消息对模型已无信息量，下一段会把它整段清出去
        stat.saved += Math.max(0, t.text.length - opt.placeholder.length)
        keep.push({ type: 'text', text: opt.placeholder })
      } else {
        // 中段（keepFrom..nearFrom）：正文留着当"过程记忆"，只丢工具输出和思维链
        keep.push(t)
      }
    }
    stat.textKept += texts.length

    for (const b of content) {
      if (texts.includes(b) || b === rz) continue
      if (isToolCallBlock(b)) {
        // 专用模式连工具结果一起丢，调用块也必须一起丢，否则会变成「有调用无结果」。
        if (purge) { stat.toolCall++; continue }
        // 通用模式：工具调用块必须留在助手消息里，只清参数。
        keep.push(opt.trimToolCalls ? clearCallArgs(b, stat) : b)
      } else if (typeof b.text === 'string') {
        stat.saved += b.text.length
      }
    }

    // 只要动过 reasoning 或工具参数，也算改过——不能只看块数变没变
    if (keep.length !== content.length || stat.reasoning !== rzBefore || stat.toolCall !== callBefore) touched = true
    out.push({ ...msg, content: keep })
  }

  cleanedUpTo.set(sessionKey, keepFrom)
  sessionStats.set(sessionKey, { cleanedUpTo: keepFrom, totalMessages: msgs.length, at: Date.now() })
  forceTrim = false

  const injPart = (stat.injectTask || stat.injectGen)
    ? ` 任务注入=${stat.injectTask || 0}条/${stat.injectTaskSaved || 0} 其它注入=${stat.injectGen || 0}条/${stat.injectGenSaved || 0}`
    : ''
  const imgPart = (stat.image || 0) > 0
    ? ` 图片剔除=${stat.image}张/${stat.imageSaved || 0}`
    : ''
  const summary = `session=${sessionKey} 区间=[0,${keepFrom}) 保留正文块=${stat.textKept}${injPart}${imgPart} reasoning瘦身=${stat.reasoning} 丢工具调用=${stat.toolCall} 丢工具结果=${stat.toolResult} 整条删除=${stat.dropped} 省 token=${stat.saved}`
  lastRun = {
    at: new Date().toLocaleString('zh-CN', { hour12: false }),
    keepFrom,
    kept: opt.keepTurns,
    textKept: stat.textKept,
    // 注入压缩的独立计数（2026-11-29 加，方便面板与日志看清注入贡献）
    injectTask: stat.injectTask || 0,
    injectTaskSaved: stat.injectTaskSaved || 0,
    injectGen: stat.injectGen || 0,
    injectGenSaved: stat.injectGenSaved || 0,
    reasoning: stat.reasoning,
    toolCall: stat.toolCall,
    toolResult: stat.toolResult,
    // 图片剔除的独立计数（2026-12-09）：和工具分开看，才知道 8MB 里有多少是图
    image: stat.image || 0,
    imageSaved: stat.imageSaved || 0,
    dropped: stat.dropped,
    saved: stat.saved,
    dryRun: !!dryRun,
  }
  if (dryRun) {
    log(`【干跑】${summary}`)
    // 【2026-11-29】干跑也要过硬线：trimOff 时此处返回全量，
    // 若全量超 8MiB 会直接 422，所以硬线不能跳过。
    const h = enforceHardLimit(msgs, sessionKey, opt)
    return { msgs: h.msgs, changed: h.trimmed, hardTrimmed: h.trimmed }
  }
  if (!touched) {
    log(`无可清理 ${summary}`)
    // 【2026-11-29】没东西可裁时也要查硬线（可能配置太宽松，全量本来就超）
    const h2 = enforceHardLimit(msgs, sessionKey, opt)
    return { msgs: h2.msgs, changed: h2.trimmed, hardTrimmed: h2.trimmed }
  }
  const fixed = repairToolPairing(out)
  if (fixed.orphanResults || fixed.orphanCalls) {
    log(`[配对修复] 丢弃孤儿工具结果=${fixed.orphanResults} 剔除无结果调用=${fixed.orphanCalls}`)
  }
  log(`【已清】${summary}`)

  // 阶梯最后一级：正文也被换成占位符的消息，对模型已经没有任何信息量，
  // 留着只是占上下文、每轮付一次缓存读取费，还会糊住模型。
  // 所以它一占到这个比例就整段删掉——不留到"体积超预算"才处理。
  // （删开头=整段按原价重算，所以只在这批消息确实没信息时才动，且一次删干净。）
  //
  // 【2026-11-19 修】比例必须按**字符**算，不能按条数。
  // 按条数算是个死循环：占位消息被清成「…」骨架后条数并不减少（1 条还是 1 条），
  // 于是「纯占位条数 / 总条数」永远压在阈值之上 → 每轮都判脏 → 每轮重新剔一遍 →
  // 每轮 changed=true → 每轮破 KV 前缀。仿真实测：上下文只占预算 17%，
  // 却因为「纯占位占 80%」连续 40+ 轮每轮裁一次。
  // 按字符算才反映真实语义：骨架只剩几十字节，体积占比自然降下来，就不该再动。
  const totalChars = countChars(fixed.msgs)
  noteTrimCost(sessionKey, totalChars)
  const trimmed = fixed.msgs.slice(0, keepFrom)
  const noiseMsgs = trimmed.filter((m) => isNoiseMessage(m, opt.placeholder))
  const noiseChars = noiseMsgs.reduce((n, m) => n + msgChars(m), 0)
  const histChars = Math.max(1, countChars(trimmed))
  const ratio = noiseChars / histChars
  let resultMsgs = fixed.msgs
  // 历史段（keepFrom 之前）的条数/字符数：噪声比只按这一段算
  let histLen = keepFrom
  let noiseLeft = noiseMsgs.length
  let noiseCharsLeft = noiseChars
  let histCharsLeft = histChars
  if (ratio > opt.noiseRatio) {
    // 逐条剔除纯占位消息（不是砍开头）：user 消息全部保留，
    // 这样"任务是什么"还在，被清掉的只是那些只剩骨架的中间步骤。
    // 规则是确定性的，所以下次算出来的结果一模一样，前缀照样能命中。
    const kept = []
    let dropped = 0
    for (let i = 0; i < fixed.msgs.length; i++) {
      const m = fixed.msgs[i]
      if (i < keepFrom && isNoiseMessage(m, opt.placeholder)) { dropped++; continue }
      kept.push(m)
    }
    if (dropped > 0) {
      resultMsgs = repairToolPairing(kept).msgs
      stat.dropped += dropped
      // 剔除后「历史段」长度跟着缩短；噪声比必须只按历史段算，
      // 否则保留窗口里的骨架（无正文的助手消息 + 工具占位）会被误当成该清的噪声，
      // 比例永远压在阈值之上 → 每轮都判"脏" → 每轮裁一次（11-11 15:01 连裁三次即此）。
      histLen = Math.max(0, keepFrom - dropped)
      const restTrimmed = resultMsgs.slice(0, histLen)
      const restNoise = restTrimmed.filter((m) => isNoiseMessage(m, opt.placeholder))
      noiseLeft = restNoise.length
      noiseCharsLeft = restNoise.reduce((n, m) => n + msgChars(m), 0)
      histCharsLeft = Math.max(1, countChars(restTrimmed))
      log(`[清除旧历史] 纯占位 ${noiseMsgs.length} 条 / ${noiseChars} token（占历史段 ${(ratio * 100).toFixed(0)}%）→ 剔除 ${dropped} 条，剩 ${resultMsgs.length} 条 / ${countChars(resultMsgs)} token（历史段 ${histLen} 条，其中占位 ${noiseLeft} 条 / ${noiseCharsLeft} token）`)
    }
  }
  // 预算兜底：**不论上面走了哪条路**，最终体积超预算就砍开头。
  // 以前「清除旧历史」分支直接 return，把这一步绕过去了 —— 结果稳定停在 2 倍预算上，
  // 于是 outChars 恒超 → 快路径永远失效 → 每轮都重新裁一遍（实测 83 次裁剪 / 128 次调用）。
  const resultChars = countChars(resultMsgs)
  // 【2026-11-26 修死区】原判据是 budgetChars*1.05（=105 万），而触发线是 budgetChars*triggerRatio（=76 万）。
  // 两者之间 29 万是「死区」：每轮都判 overSize 动刀，但压完仍 >76 万，兜底又够不着 105 万，
  // 于是永远停在死区里、每轮重裁一次（实测 10 分钟 33 次）。
  // 现改为：瘦身完仍超触发线就兜底砍，砍到低水位（budgetChars*lowWater）。
  const triggerLine = Math.floor(opt.budgetChars * triggerRatio)
  if (opt.budgetChars > 0 && resultChars > triggerLine) {
    const target = Math.max(1, Math.floor(opt.budgetChars * (opt.lowWater ?? 0.4)))
    // 【2026-11-29】保护近端窗口：预算收敛也不许吃掉最近 nearTurns 轮。
    // 换算成「结果数组」的下标——resultMsgs 已经过替换，但近端消息是原样保留下来的，
    // 所以按「从末尾数最近 nearTurns 轮的第一个 assistant 位置」来定保护线。
    const resAsstIdx = []
    resultMsgs.forEach((m, i) => { if (m && m.role === 'assistant') resAsstIdx.push(i) })
    const protectFrom = resAsstIdx.length > nearTurns
      ? resAsstIdx[resAsstIdx.length - nearTurns]
      : 0
    const cut = applyBudget(resultMsgs, target, stat, target, protectFrom)
    if (cut.changed) {
      resultMsgs = repairToolPairing(cut.msgs).msgs
      // 砍开头之后"历史段"这个概念已经没了，噪声计数清零，避免下一轮凭空判脏
      histLen = 0
      noiseLeft = 0
      noiseCharsLeft = 0
      histCharsLeft = 1
      log(`[预算收敛] ${resultChars} token > 预算 ${opt.budgetChars} token → 删最旧 ${cut.dropped} 条，剩 ${resultMsgs.length} 条 / ${countChars(resultMsgs)} token`)
    }
  }
  // 裁剪摘要：把「即将看不到的那段历史」压成要点，作为一条插件消息留在正文里。
  // 作用是让模型知道之前发生过什么，而不是只看到一堆「…」。
  if (opt.summaryEnabled && harvest.msgs > 0) {
    const carried = prevSummaryText.get(sessionKey) || ''
    // 上次后台跑好的模型摘要优先：它描述的是「更早那批」被压掉的历史，
    // 比本地规则抓的首句质量高得多。模型没跑出来就退回本地规则。
    const cachedModel = modelSummary.get(sessionKey)
    const freshModel = cachedModel && cachedModel.text && Date.now() - cachedModel.at < 24 * 3600 * 1000 ? cachedModel : null
    let text = ''
    let src = 'local'
    if (freshModel) {
      text = '（上下文裁剪摘要 · 非用户输入，仅供你回忆更早的对话，不必回复这段内容）\n\n' + freshModel.text
      // 本次新丢掉的那批，也补一段本地要点，别等到下一轮才被模型总结
      const local = buildSummaryText(harvest, '')
      if (local) {
        const body = local.split('\n\n').slice(1).join('\n\n').trim()
        if (body) text += '\n\n【本次新压缩的部分】\n' + body
      }
      src = 'model'
    } else {
      text = buildSummaryText(harvest, carried)
    }
    let summaryMsg = null
    if (text) {
      summaryMsg = makeSummaryMessage(text, {
        at: Date.now(),
        msgs: harvest.msgs,
        keepFrom,
        textKept: stat.textKept,
        saved: Math.round(stat.saved),
      })
      // 插入点：跳过开头的 system，落在「最后一条纯占位骨架」之后（即保留窗口的开头），
      // 但不能落在 tool 消息前面——那会破坏 assistant(tool-call) → tool 的紧邻配对。
      let at = 0
      while (at < resultMsgs.length && (resultMsgs[at].role === 'system' || resultMsgs[at].role === 'developer')) at++
      for (let i = at; i < resultMsgs.length; i++) {
        if (isNoiseMessage(resultMsgs[i], opt.placeholder)) at = i + 1
      }
      while (at < resultMsgs.length && isToolMessage(resultMsgs[at])) at++
      resultMsgs = resultMsgs.slice(0, at).concat([summaryMsg], resultMsgs.slice(at))
      prevSummaryText.set(sessionKey, text)
      // 【2026-12-09】每生成一次摘要，代数 +1（首次为 2，因为 gen=1 是"完整版"的初代口径）
      summaryGen.set(sessionKey, (summaryGen.get(sessionKey) || 1) + 1)
      if (summaryGen.size > SUMMARY_MAX_ENTRIES) summaryGen.delete(summaryGen.keys().next().value)
      if (prevSummaryText.size > SUMMARY_MAX_ENTRIES) prevSummaryText.delete(prevSummaryText.keys().next().value)
      scheduleSaveSummaryStore()
      log(`[摘要] session=${sessionKey} ${text.length} 字符（来源=${src} 纳入 ${harvest.msgs} 条历史，携带旧摘要=${carried ? '是' : '否'}）`)
    }
    // 模型摘要预热：deriveMessages 这一层是同步的，没法在这里等模型，
    // 所以把「这次被压掉的原文」丢给后台，等下一次动刀时直接用模型写的摘要。
    // （旧做法是登记 pendingUpgrade、在 pre-step 里同步替换 —— 但 pre-step 早于 deriveMessages，
    //   那一刻 decision.messages 还没有裁剪后的内容，findIndex 永远 -1，
    //   于是模型总结一次都没生效过，日志里全是「待升级但请求里没有摘要消息」。）
    // 只在上次没拿到模型摘要时才预热，避免每轮都把同一段原文重复提交一次。
    // 【2026-12-09】超过软上限时，即使有新鲜模型摘要也强制重写（否则摘要永不缩短）。
    // 冷却 10 分钟，避免重写后又超限导致每轮都跑。
    const overCap = carried.length > SUMMARY_SOFT_CAP_CHARS
    const lastShrink = summaryShrinkAt.get(sessionKey) || 0
    const mayShrink = overCap && (Date.now() - lastShrink > SUMMARY_SHRINK_COOLDOWN_MS)
    if (overCap) summaryShrinkAt.set(sessionKey, Date.now())
    if (opt.summaryUseModel && harvest.raw.length > 0 && (!freshModel || mayShrink)) {
      const ledgerBlock = (harvest.ledger || []).length > 0
        ? '【已执行的操作台账】\n' + harvest.ledger.slice(-40).join('\n') + '\n\n'
        : ''
      // gen = 当前代数 + 1（每合并一次 +1）
      warmModelSummary(sessionKey, carried || '', ledgerBlock + harvest.raw.join('\n'), (summaryGen.get(sessionKey) || 1))
    }
  }
  // 硬线保险（在所有出口统一执行，函数定义见上方 enforceHardLimit）
  const hardRes = enforceHardLimit(resultMsgs, sessionKey, opt)
  resultMsgs = hardRes.msgs
  const hardTrimmed = hardRes.trimmed

  // 缓存「上一版完整结果」，下次攒够轮次前直接复用，不必重算、前缀也不动
  // noise/histLen 仍存条数（仅用于日志与历史段长度判断）；
  // noiseChars/histChars 用于快路径的噪声比 —— 必须按字符，不能按条数（见上方注释）。
  trimCache.set(sessionKey, {
    out: resultMsgs, atLen: msgs.length,
    noise: noiseLeft, histLen,
    noiseChars: noiseCharsLeft, histChars: histCharsLeft,
  })
  return { msgs: resultMsgs, changed: true, hardTrimmed, stat }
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
    batchTurns: config.batchTurns ?? 30,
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
    // 深度降级：连旧消息的正文也换成占位符。正文也换掉之后这条消息对模型已无信息量，
    // 留着只是占上下文、付缓存费，所以由下面的 noiseRatio 立刻把它清出去。
    deepTrim: config.deepTrim ?? true,
    // 【2026-11-20 新增】深度替换的分界「轮数」。
    // 原来正文是否被抹掉由 keepFrom（预算扫描出来的点）决定，飘忽不定：
    // 70~100 轮之间只有 30 轮是「浅替换（留正文）」，一过 100 轮正文全没，很容易忘事。
    // 改成按轮算：最近 nearTurns 轮原文 → 到 deepTurns 轮之前是浅替换（只丢 reasoning/工具输出、正文留）
    // → 再往外的老历史才把正文也换成占位。
    // 0 / 未设 = 自动取 keepTurns + 100（即浅、深各留 100 轮的额度）。
    deepTurns: typeof config.deepTurns === 'number' && config.deepTurns >= 0 ? config.deepTurns : 0,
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
    // 已占位旧历史最多允许多大（占预算比例）：超了就整段删掉。这是「清久远历史」的主阀门。
    prefixAllowance: typeof config.prefixAllowance === 'number' ? Math.min(0.5, Math.max(0.02, config.prefixAllowance)) : 0.12,
    // 裁剪摘要：动刀时把被压掉的历史要点写成一条插件消息，留在正文里（模型看得到，界面上是可折叠卡片）。
    // 关掉就回到「只留一堆…」的旧行为。
    summaryEnabled: config.summaryEnabled ?? true,
    // 用模型做「滚动总结」：后台把这次要丢的原文交给模型，生成下一轮用的摘要。
    // 不阻塞请求；失败自动退回本地规则摘要。关掉就纯本地（零调用）。
    summaryUseModel: config.summaryUseModel ?? true,
    // ⚠️ 历史遗留字段，当前**不生效**（无任何代码读取它）。
    // 摘要超时实际由两段式硬编码控制：SUMMARY_ATTEMPT_MS=120000（单次尝试，到点查有无内容后换模型）
    // 与 SUMMARY_TOTAL_MS=300000（总上限）。保留此行仅为兼容旧 mode.json，不要依赖它。
    summaryTimeoutMs: typeof config.summaryTimeoutMs === 'number' ? Math.min(60000, Math.max(2000, config.summaryTimeoutMs)) : 10000,
    // trim = 通用（只清思维链和工具内容，消息骨架都在）
    // purge = 专用（无正文的助手消息整条删除）
    mode: config.mode ?? 'trim',
    // purge 模式下生效的会话；空数组 = 全部会话
    targetSessions: Array.isArray(config.targetSessions) ? config.targetSessions : [],
  }
  // 把这份 opt 的引用给 llm/stream 用（它只拿到 provider/model，判断日志要读配置）
  liveOpt = opt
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

  Object.assign(opt, readModeFile())

// 【2026-11-29】flag 陈旧检查：若 reasoning-trim-dry.flag 存在超过 7 天，记一条提醒。
  // 不自动删——可能是用户故意关的。但要在日志里显眼，避免「以为在裁其实没裁」。
  try {
    if (existsSync(TRIM_OFF_FLAG)) {
      const st = statSync(TRIM_OFF_FLAG)
      const days = (Date.now() - st.mtimeMs) / 86400000
      if (days > 7) log(`[提醒] 裁剪已关闭 ${Math.floor(days)} 天（flag: ${TRIM_OFF_FLAG}）。若是意外残留，删掉该文件即可恢复；硬线保护仍生效。`)
    }
  } catch { /* 忽略 */ }
    log(`插件已加载 trimOff=${trimOff()} guardOff=${guardOff()} keepTurns=${opt.keepTurns} nearTurns=${opt.nearTurns} deepTurns=${Number.isFinite(opt.deepTurns) && opt.deepTurns > 0 ? opt.deepTurns : '(自动)' + (opt.keepTurns + 100)} batchTurns=${opt.batchTurns} mode=${opt.mode} budget=${opt.budgetChars} targets=${opt.targetSessions.length} summary=${opt.summaryEnabled !== false}/${opt.summaryUseModel !== false ? "model" : "local"}`)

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
        override: one,
        effectiveBudget: eff,
        triggerAt: Math.floor(eff * tr),
        keepTurns: merged.keepTurns,
        nearTurns: Math.min(merged.nearTurns ?? merged.keepTurns, merged.keepTurns),
        deepTurns: Number.isFinite(merged.deepTurns) && merged.deepTurns > 0 ? merged.deepTurns : (merged.keepTurns + 100),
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
        batchTurns: opt.batchTurns,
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
    if (guardOff()) return next()

    const inner = next()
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
  function wrapSession(session, sessionKey) {
    if (!session || patched.has(session)) return false
    patched.add(session)
    try {
      const orig = session.deriveMessages.bind(session)
      let loggedOnce = false
      session.deriveMessages = () => {
        const msgs = orig()
        if (!Array.isArray(msgs)) return msgs
        try {
          const off = trimOff()
          const r = trimMessages(msgs, sessionKey, opt, off)
          if (!loggedOnce) {
            loggedOnce = true
            log(`[生效] session=${sessionKey} 原始=${msgs.length} 条 → 返回=${r.msgs.length} 条 changed=${r.changed} trimOff=${off}`)
          }
          return r.msgs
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

      return decision
    } catch (e) {
      log('处理失败: ' + (e && e.stack ? e.stack : e))
      return decision
    }
  }, { prepend: true })
}
