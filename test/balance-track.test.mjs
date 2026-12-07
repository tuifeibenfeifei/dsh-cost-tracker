/**
 * 余额轨迹闭合测试（v0.6.4）
 *
 * 核心事实（2026-12-07 实测）：
 *   当天真实余额降幅 1135.34 积分
 *   逐轮 spent 累加只有 209.97（18%）
 *   漏掉的 914.03 全部在「轮与轮之间」——插件只在 turn/end 采样，
 *   两轮间隙的消耗（打字、工具调用、其他会话、后台扣费）不在任何采样窗口
 *
 * 这不是算法误差，是观测点太少。修复：每次采样记轨迹，日消耗 = 首末余额差。
 */
import { CreditTracker } from '../lib/credits.js'

let pass = 0, fail = 0
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  console.log((ok ? '  PASS ' : '  FAIL ') + name
    + (ok ? '' : '\n        期望 ' + JSON.stringify(want) + '\n        实际 ' + JSON.stringify(got)))
  ok ? pass++ : fail++
}
function checkNear(name, got, want, eps) {
  const ok = Math.abs(Number(got) - Number(want)) <= eps
  console.log((ok ? '  PASS ' : '  FAIL ') + name + '  → ' + Number(got).toFixed(2))
  ok ? pass++ : fail++
}

function snap(total, balances) {
  return {
    total,
    balances: balances || { a1: total },
    at: Date.now(),
    signedIn: true,
    expiresAtMs: Date.now() + 86400000,
    models: [],
  }
}

async function main() {
  console.log('=== 1. 用今天真实余额序列验证：轨迹能算对 1135.34 ===\n')
  {
    // 今天线上真实采样（逐轮 before/after 去重后的余额序列）
    const seq = [
      8979.66, 8973.84, 8963.26, 8961.17, 8923.08, 8883.00, 8870.34, 8868.39,
      8860.51, 8854.76, 8852.43, 8832.57, 8831.19, 8830.51, 8819.81, 8812.77,
      8807.95, 8800.83, 8797.21, 8784.23, 8750.49, 8743.43, 8739.53, 8731.04,
      8727.34, 8542.45, 8541.20, 8535.30, 8471.46, 8448.89, 8447.61, 8442.67,
      8440.03, 8432.50, 8431.18, 8343.18, 8341.96, 8221.45, 8206.92, 8124.42,
      8117.79, 8105.89, 8101.45, 8092.64, 8081.62, 8073.12, 8040.15, 8038.19,
      7920.70, 7918.78, 7896.42, 7888.52, 7856.39, 7844.32,
    ]
    const t = new CreditTracker({ fetchStatus: async () => ({}) })
    const now = Date.now()
    seq.forEach((v, i) => t.samples.push({ at: now - 3600000 + i * 60000, total: v }))
    const r = t.spentBetween(now - 7200000, now)
    checkNear('轨迹首末差 = 真实降幅 1135.34', r.spent, 1135.34, 0.01)
    check('采样点数 54', r.samples, 54)

    // 对照：逐轮 spent 累加只有 209.97（这是修复前的结果）
    const oldTurnSum = 209.97
    console.log('        （旧口径逐轮累加 = ' + oldTurnSum + '，覆盖 '
      + (oldTurnSum / r.spent * 100).toFixed(0) + '%）')
  }

  console.log('\n=== 2. 采样点不足时算不出，不能瞎报 ===\n')
  {
    const t = new CreditTracker({ fetchStatus: async () => ({}) })
    check('无采样点返回 null', t.spentBetween(0, Date.now()), null)
    t.samples.push({ at: Date.now(), total: 1000 })
    check('仅 1 个采样点返回 null', t.spentBetween(0, Date.now()), null)
  }

  console.log('\n=== 3. 窗口内余额上升（充值）不报成负数 ===\n')
  {
    const t = new CreditTracker({ fetchStatus: async () => ({}) })
    const now = Date.now()
    t.samples.push({ at: now - 60000, total: 5000 })
    t.samples.push({ at: now, total: 6000 })   // 充值了
    const r = t.spentBetween(now - 120000, now)
    check('充值场景 spent 为 null', r.spent, null)
    check('标记为 charged', r.charged, true)
  }

  console.log('\n=== 4. 轮与轮之间的消耗被算进来（本次修复的核心）===\n')
  {
    const t = new CreditTracker({ fetchStatus: async () => ({}) })
    const now = Date.now()
    // 模拟：轮 1 结束 9000 → 轮 2 开始 8900（中间花了 100，没在任何轮次窗口里）
    //       → 轮 2 结束 8850
    t.samples.push({ at: now - 300000, total: 9000 })  // 轮1 结束
    t.samples.push({ at: now - 200000, total: 8900 })  // 轮2 开始（轮间已花 100）
    t.samples.push({ at: now - 100000, total: 8850 })  // 轮2 结束
    const r = t.spentBetween(now - 400000, now)
    checkNear('总消耗含轮间 150', r.spent, 150, 0.01)
    // 如果只算轮内（9000-8900 + 8900-8850 中的轮内部分），会漏掉轮间那 100
  }

  console.log('\n=== 5. 自动记录采样（recordSample）===\n')
  {
    const t = new CreditTracker({ fetchStatus: async () => ({}) })
    t.recordSample(snap(9000))
    check('完整采样被记录', t.samples.length, 1)
    check('记录了账号集合指纹', typeof t.samples[0].set, 'string')

    // ⚠️ 契约（2026-12-07 v2）：账号池里**恒有**账号返回 credits: undefined
    // （实测 7 个账号恒有 3 个无值）。所以「有账号无值」不等于采样不可用——
    // 只要还有有效账号且 total 与有效之和相符，就照常记录。
    // 真正不可用的是：total 无效、无任何有效账号、total 小于有效之和。
    t.recordSample({ total: 8000, balances: { a1: 8000, a2: null }, at: Date.now(), signedIn: true, expiresAtMs: 0, models: [] })
    check('有账号无值但仍有有效值 → 照常记录', t.samples.length, 2)
    check('指纹只含有效账号', t.samples[1].set, 'a1')

    // 真正不可用的采样：total 无效
    t.recordSample({ total: 0, balances: { a1: 0 }, at: Date.now() + 5000, signedIn: true, expiresAtMs: 0, models: [] })
    check('total=0 不入轨迹', t.samples.length, 2)

    // 无任何有效账号
    t.recordSample({ total: 8000, balances: { a1: null, a2: null }, at: Date.now() + 6000, signedIn: true, expiresAtMs: 0, models: [] })
    check('无有效账号不入轨迹', t.samples.length, 2)

    // total 小于有效之和（数据矛盾）
    t.recordSample({ total: 100, balances: { a1: 8000 }, at: Date.now() + 7000, signedIn: true, expiresAtMs: 0, models: [] })
    check('total 低于有效之和 → 不入轨迹', t.samples.length, 2)

    // 同时刻重复不叠加（用同一条记录的 at，模拟防重入）
    // 短时间内同 total 视为重复采样（防重入）。
    // 用「此刻」而非旧时间戳：recordSample 的去重是跟「上一条」比。
    const before = t.samples.length
    const lastTotal = t.samples[t.samples.length - 1].total
    t.recordSample({ total: lastTotal, balances: { a1: lastTotal }, at: Date.now(),
      signedIn: true, expiresAtMs: 0, models: [] })
    check('短时间内同 total 不叠加', t.samples.length, before)
  }

  console.log('\n=== 5b. 账号集合变化时段落断开（不误记）===\n')
  {
    const t = new CreditTracker({ fetchStatus: async () => ({}) })
    const now = Date.now()
    // 前两点集合 {a1}，后两点集合 {a1,a2} → 跨集合处不计差额
    t.samples.push({ at: now - 4000, total: 5000, set: 'a1' })
    t.samples.push({ at: now - 3000, total: 4900, set: 'a1' })   // 段内 -100
    t.samples.push({ at: now - 2000, total: 4000, set: 'a1|a2' }) // 集合变，此段跳过
    t.samples.push({ at: now - 1000, total: 3900, set: 'a1|a2' }) // 段内 -100
    const r = t.spentBetween(now - 5000, now)
    checkNear('只累加集合一致的两段 = 200', r.spent, 200, 0.01)
    check('记录跳过的段数', r.skipped, 1)
  }

  console.log('\n=== 6. 跨重启恢复轨迹 ===\n')
  {
    const t = new CreditTracker({ fetchStatus: async () => ({}) })
    const now = Date.now()
    // 模拟从 state 恢复
    t.samples = [
      { at: now - 7200000, total: 10000 },
      { at: now - 3600000, total: 9500 },
      { at: now, total: 9000 },
    ].sort((a, b) => a.at - b.at)
    const r = t.spentBetween(now - 7300000, now)
    checkNear('恢复后仍能算 1000', r.spent, 1000, 0.01)
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed')
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(1) })
