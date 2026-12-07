/**
 * 计费漏记回归测试（v0.6.3）
 *
 * 全部 fixture 来自 2026-12-07 线上实测数据：
 *   - 当天真实消耗 887 积分，插件只记 153（漏记 734）
 *   - 6 轮 after 恒为 8426.12（采样只读到部分账号）→ 被标 unresolvable 丢弃
 *   - 3 个账号 credits=undefined（。、702****4、帆山）→ 被逐账号法跳过
 *   - turn336 与 turn718 同一笔 14.53 各记一次（refresh 推进基准导致）
 */
import { CreditTracker, MAX_TURN_SPEND } from '../lib/credits.js'

let pass = 0, fail = 0
function check(name, got, want, extra) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  console.log((ok ? '  PASS ' : '  FAIL ') + name
    + (ok ? '' : '\n        期望 ' + JSON.stringify(want) + '\n        实际 ' + JSON.stringify(got))
    + (extra ? '  [' + extra + ']' : ''))
  ok ? pass++ : fail++
}

/** 造一个完整采样（所有账号都有余额） */
function snap(total, extra) {
  return {
    total,
    // 单账号池 + 完整余额 → 完整性校验通过
    balances: extra && extra.balances ? extra.balances : { a1: total },
    at: Date.now(),
    signedIn: true,
    expiresAtMs: Date.now() + 86400000,
    models: [],
  }
}

/** 造一个不完整采样（有账号 credits=null，对应线上 undefined） */
function snapIncomplete(total) {
  return {
    total,
    balances: { a1: 1000, a2: null }, // a2 拿不到余额
    at: Date.now(),
    signedIn: true,
    expiresAtMs: Date.now() + 86400000,
    models: [],
  }
}

function tracker(seq) {
  let i = 0
  const t = new CreditTracker({ fetchStatus: async () => ({}) })
  t.sample = async () => seq[Math.min(i++, seq.length - 1)]
  return t
}

async function main() {
  console.log('=== 1. 采样不完整时不推进基准、不记账 ===\n')

  // 真实场景：完整的 8979.66 → 不完整的 8426.12（只读到部分账号）
  {
    const t = tracker([snap(8979.66), snapIncomplete(8426.12), snap(8963.26)])
    await t.settleTurn()                       // 建基准
    const bad = await t.settleTurn()           // 不完整采样
    check('不完整采样被拒', bad.reason, 'sample-incomplete')
    check('不完整采样不记账', bad.spent, null)
    const after = t.last.total
    check('基准未被污染（仍是 8979.66）', after, 8979.66)
    // 下一次完整采样应把这段消耗一并算进去
    const good = await t.settleTurn()
    check('下次完整采样补记全部消耗', Number(good.spent.toFixed(2)), 16.4) // 8979.66-8963.26
  }

  console.log('\n=== 2. 账号 credits 缺失不被折算成 0 ===\n')
  {
    // 线上：3 个账号 credits=undefined。若折成 0，total 与明细和会不符
    const s = snapIncomplete(8426.12)
    const t = tracker([snap(9000), s])
    await t.settleTurn()
    const r = await t.settleTurn()
    check('缺失账号导致采样被拒', r.reason, 'sample-incomplete')
  }

  console.log('\n=== 3. refresh() 不推进结算基准（重复记账根因） ===\n')
  {
    const t = tracker([snap(9000), snap(8990), snap(8980)])
    await t.settleTurn()             // 基准 9000
    await t.refresh()                // 只读查询：拿到 8990，但不得改基准
    check('refresh 后基准仍是 9000', t.last.total, 9000)
    check('refresh 写入 lastSnapshot', t.lastSnapshot.total, 8990)
    const r = await t.settleTurn()   // 应算出 9000-8980=20，而非 8990-8980=10
    check('refresh 不吞掉消耗', r.spent, 20)
  }

  console.log('\n=== 4. 单轮跳变超上限仍被拦住 ===\n')
  {
    const t = tracker([snap(14528.9), snap(14528.9 - MAX_TURN_SPEND - 1)])
    await t.settleTurn()
    const r = await t.settleTurn()
    check('超上限被判可疑', r.reason, 'implausible-jump')
    check('可疑跳变不记账', r.spent, null)
  }

  console.log('\n=== 5. 正常轮次照常记账（不能被防护误伤）===\n')
  {
    const t = tracker([snap(9000), snap(8994.18)])
    await t.settleTurn()
    const r = await t.settleTurn()
    check('正常 5.82 分照常记', Number(r.spent.toFixed(2)), 5.82)
    check('正常轮次无异常标记', r.reason, undefined)
  }

  console.log('\n=== 6. 余额上升（充值）不记成消耗 ===\n')
  {
    const t = tracker([snap(5000), snap(6000)])
    await t.settleTurn()
    const r = await t.settleTurn()
    check('充值被识别', r.reason, 'balance-increased')
    check('充值不记账', r.spent, null)
  }

  console.log('\n=== 7. 累计正确性：连续多轮不丢不重 ===\n')
  {
    // 模拟 5 轮，每轮花 10，中间夹一次不完整采样
    const t = tracker([
      snap(9000), snap(8990), snap(8980),
      snapIncomplete(8426.12),          // 中断，不推进
      snap(8970), snap(8960),
    ])
    await t.settleTurn()                          // 基准 9000
    const r1 = await t.settleTurn()               // 8990 → 10
    const r2 = await t.settleTurn()               // 8980 → 10
    const bad = await t.settleTurn()              // 不完整，跳过
    const r3 = await t.settleTurn()               // 8970 → 8980-8970 = 10
    const r4 = await t.settleTurn()               // 8960 → 10
    const sum = [r1, r2, r3, r4].reduce((a, r) => a + (r.spent || 0), 0)
    check('4 次有效记账合计 40', sum, 40)
    check('中断那次不记账', bad.spent, null)
    check('最终基准等于最后采样', t.last.total, 8960)
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed')
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(1) })
