/**
 * 窗口消耗测试（v0.6.5）
 *
 * 口径定稿（2026-12-07）：
 *   窗口消耗 = 窗口内首条 turn 的 before + 窗口内充值额 − 当前余额
 *
 * 用户原话：「积分数值我能每回合结束查到，只要能查到，就能反推这次花了多少」。
 * 就是两个真实余额相减，一个减法。
 *
 * 走过三次弯路（都实测否定）：
 *   ① 逐轮 spent 累加 → 209.97，只覆盖 turn/end 窗口内的降幅
 *   ② 轨迹首末差     → 43.39，轨迹从重启才开始，覆盖不到当天更早
 *   ③ 回填历史 after → 2927.54，历史里有 6 个 8426.12 假值，制造假波动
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
  const ok = got !== null && Math.abs(Number(got) - Number(want)) <= eps
  console.log((ok ? '  PASS ' : '  FAIL ') + name + '  → ' + (got === null ? 'null' : Number(got).toFixed(2)))
  ok ? pass++ : fail++
}

/** 复刻 lib/index.js 里的 windowSpent 逻辑，用于单元验证 */
function windowSpent(list, nowTotal) {
  if (!Array.isArray(list) || !list.length) return null
  if (!Number.isFinite(nowTotal) || nowTotal <= 0) return null
  const sorted = list.slice().sort((a, b) => a.at - b.at)
  let startTotal = null
  let startAt = 0
  for (const t of sorted) {
    const bv = Number(t && t.workbuddy && t.workbuddy.before)
    if (Number.isFinite(bv) && bv > 0) { startTotal = bv; startAt = t.at; break }
  }
  if (startTotal === null) return null
  let charged = 0
  for (const t of sorted) {
    const wb = t && t.workbuddy
    const bv = Number(wb && wb.before)
    const av = Number(wb && wb.after)
    if (Number.isFinite(bv) && Number.isFinite(av) && av - bv > 1) charged += (av - bv)
  }
  const spent = startTotal + charged - nowTotal
  if (!Number.isFinite(spent)) return null
  return { spent: spent < 0 ? null : spent, start: startTotal, end: nowTotal, charged, startAt, samples: sorted.length }
}

function turn(at, before, after, spent) {
  return { at, workbuddy: { before, after, spent } }
}

async function main() {
  console.log('=== 1. 用今天真实数据：首条 before − 当前余额 ===\n')
  {
    // 今天线上首条 turn 的 before = 8979.66，此刻余额 7677.15
    const list = [
      turn(1, 8979.66, 8973.84, 5.82),
      turn(2, 8963.26, 8961.17, 2.09),
      turn(3, 8923.08, 8922.02, 1.06),
    ]
    const r = windowSpent(list, 7677.15)
    checkNear('今日消耗 = 1302.51', r.spent, 1302.51, 0.01)
    check('起点取首条 before', r.start, 8979.66)
  }

  console.log('\n=== 2. 远大于逐轮 spent 之和（核心：轮间消耗被算进来）===\n')
  {
    const list = [turn(1, 8979.66, 8973.84, 5.82), turn(2, 8963.26, 8961.17, 2.09)]
    const r = windowSpent(list, 7677.15)
    const turnSum = 5.82 + 2.09
    check('窗口口径远大于逐轮和', r.spent > turnSum * 10, true)
    console.log('        逐轮和 = ' + turnSum.toFixed(2) + '，窗口口径 = ' + r.spent.toFixed(2))
  }

  console.log('\n=== 3. 重启不影响：轨迹断点无关 ===\n')
  {
    // 这个口径只用「首条 before」和「当前余额」，不依赖轨迹连续性
    const list = [turn(1, 8979.66, 8973.84, 5.82)]
    const a = windowSpent(list, 7677.15)
    const b = windowSpent(list, 7677.15)
    check('两次计算一致', a.spent, b.spent)
  }

  console.log('\n=== 4. 充值补偿：窗口内余额上升要加回来 ===\n')
  {
    // 中途充值 1000：before=5000 → after=6000（上升），最终余额 5500
    // 真实消耗 = 5000 + 1000 - 5500 = 500
    const list = [turn(1, 5000, 6000, null), turn(2, 5900, 5800, 100)]
    const r = windowSpent(list, 5500)
    checkNear('充值补偿后 = 500', r.spent, 500, 0.01)
    check('识别到充值额 1000', r.charged, 1000)
  }

  console.log('\n=== 5. 正常下降无充值 ===\n')
  {
    const list = [turn(1, 9000, 8950, 50), turn(2, 8900, 8850, 50)]
    const r = windowSpent(list, 8850)
    checkNear('9000 − 8850 = 150', r.spent, 150, 0.01)
    check('无充值', r.charged, 0)
  }

  console.log('\n=== 6. 边界：算不出时返回 null，不瞎报 ===\n')
  {
    check('空列表返回 null', windowSpent([], 1000), null)
    check('当前余额无效返回 null', windowSpent([turn(1, 9000, 8990, 10)], 0), null)
    check('无 before 返回 null', windowSpent([{ at: 1, workbuddy: {} }], 1000), null)
    // 余额反而上升且没有记录到的充值 → spent 为 null（不报负数）
    const neg = windowSpent([turn(1, 1000, 1000, 0)], 2000)
    check('算出负数时 spent 为 null', neg.spent, null)
  }

  console.log('\n=== 7. 月窗口同理 ===\n')
  {
    // 本月首条 before 10000，此刻 7677.15
    const list = [turn(1, 10000, 9990, 10)]
    const r = windowSpent(list, 7677.15)
    checkNear('本月消耗 = 2322.85', r.spent, 2322.85, 0.01)
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed')
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(1) })
