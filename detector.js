/**
 * reasoning-loop-guard / detector.js
 *
 * 纯函数：判断一段累积文本的尾部，是否出现了「同一个短单元连续重复 N 次以上」。
 *
 * 思路：从尾部取一个周期 p（1..maxUnit），把它当成重复单元，
 * 往前逐周期比对；连续命中次数达到 minTimes 就判定为退化循环。
 * 从短周期往长周期扫，能覆盖「好。执行。」这类单句循环，
 * 也能覆盖「好。\n执行。\n」这类带换行的交替循环。
 */

export function detectRepeat(text, { minTimes = 5, maxUnit = 24, window = 600 } = {}) {
  if (typeof text !== 'string' || text.length === 0) return null

  const tail = text.length > window ? text.slice(-window) : text
  const n = tail.length

  // 从 2 开始：单字符重复（"." "0" "`" "。"）在正常文本里太常见（省略号、数字、
  // 代码围栏），period=1 一律不判，否则会把正常输出打成「循环」。
  for (let p = 2; p <= maxUnit; p++) {
    // 窗口都放不下 minTimes 个单元，更长的周期更不可能命中
    if (n < p * minTimes) break

    const unit = tail.slice(n - p, n)
    if (!unit.trim()) continue // 纯空白（换行/空格）反复不算退化
    if (!/[\p{L}\p{N}]/u.test(unit)) continue // 纯标点/符号反复（"。。" "``"）不算

    let times = 1
    for (let i = n - p * 2; i >= 0; i -= p) {
      if (tail.slice(i, i + p) === unit) times++
      else break
    }

    if (times >= minTimes) return { unit, times, period: p }
  }

  return null
}
