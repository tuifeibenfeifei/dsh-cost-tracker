import { perAccountSpend, MAX_TURN_SPEND, CreditTracker } from '../lib/credits.js'

let pass = 0, fail = 0
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  console.log((ok ? '  PASS ' : '  FAIL ') + name + '  → ' + JSON.stringify(got) + (ok ? '' : '  期望 ' + JSON.stringify(want)))
  ok ? pass++ : fail++
}

console.log('=== perAccountSpend 测试 ===\n')

// 1) 正常场景：5 账号都出现，各花一点
check('5 账号都出现，正常消耗', ((r) => r && { spent: r.spent, compared: r.compared, missing: r.missing })(perAccountSpend(
    { balances: { a: 100, b: 200, c: 300, d: 400, e: 500 } },
    { balances: { a: 99, b: 199.5, c: 300, d: 399, e: 500 } },
  )), { spent: 2.5, compared: 5, missing: 0 })

// 2) 关键：某账号缺席 —— 总额差会是 730，但逐账号只算出现过的
check('1 个账号缺席（730 假账场景）', ((r) => r && { spent: r.spent, compared: r.compared, missing: r.missing })(perAccountSpend(
    { balances: { a: 100, b: 200, c: 300, d: 400, e: 500 } },   // 总额 1500
    { balances: { a: 100, b: 200, c: 300, d: 400 } },            // e 缺席，总额 1000
  )), { spent: 0, compared: 4, missing: 1 })

// 3) 缺席 + 其他账号真有消耗
check('1 账号缺席 + 其他账号消耗 3', ((r) => r && { spent: r.spent, compared: r.compared, missing: r.missing })(perAccountSpend(
    { balances: { a: 100, b: 200, c: 300, d: 400, e: 500 } },
    { balances: { a: 98, b: 199, c: 300, d: 400 } },
  )), { spent: 3, compared: 4, missing: 1 })

// 4) 单账号异常跳变（超过上限）被忽略
check('单账号跳变超上限被忽略', ((r) => r && { spent: r.spent, compared: r.compared, missing: r.missing })(perAccountSpend(
    { balances: { a: 100, b: 200 } },
    { balances: { a: 99, b: 200 - MAX_TURN_SPEND - 1 } },        // b 跳变超限
  )), { spent: 1, compared: 2, missing: 0 })

// 5) 账号充值（余额上升）不计入
check('账号充值不计入消耗', ((r) => r && { spent: r.spent, compared: r.compared, missing: r.missing })(perAccountSpend(
    { balances: { a: 100, b: 200 } },
    { balances: { a: 99, b: 500 } },                              // b 充值了
  )), { spent: 1, compared: 2, missing: 0 })

// 6) 无 balances（旧插件结构）→ 返回 null，调用方退回总额差法
check('旧结构无 balances 返回 null', perAccountSpend({ total: 100 }, { total: 99 }), null)

// 7) 空 balances → null
check('空 balances 返回 null', perAccountSpend({ balances: {} }, { balances: {} }), null)

// 8) 新增账号（下次才出现）不影响
check('新增账号不影响', ((r) => r && { spent: r.spent, compared: r.compared, missing: r.missing })(perAccountSpend(
    { balances: { a: 100 } },
    { balances: { a: 99, z: 9999 } },
  )), { spent: 1, compared: 1, missing: 0 })

console.log('\n=== CreditTracker 集成：缺席账号的处理（v0.6.3 契约变更） ===\n')

function snap(balances) {
  let total = 0
  for (const k of Object.keys(balances)) total += balances[k]
  return {
    total, balances, at: Date.now(), signedIn: true, expiresAtMs: Date.now() + 1e9,
    models: [],
  }
}

// ⚠️ 契约变更（2026-12-07 / v0.6.3）：
// 旧契约（v0.6.1）：账号缺席时按逐账号差值只记出现过的账号 → 结果偏少
// 实测代价：当天真实消耗 887 积分，插件只记 153，漏记 734
//
// 新契约：账号缺席 = 本次采样不完整 → 不记账、不推进基准，
// 等下一次完整采样把这段消耗**一并补记**。这样既不虚记也不漏记。
const t = new CreditTracker({ fetchStatus: async () => ({}) })
let n = 0
const seq = [
  snap({ a: 100, b: 200, c: 300 }),          // 基准 600
  // 真实形态：c 的 credits 拿不到（线上是 undefined，这里用 null 表达）
  { total: 298, balances: { a: 99, b: 199, c: null }, at: Date.now(),
    signedIn: true, expiresAtMs: Date.now() + 1e9, models: [] },
  snap({ a: 98, b: 198, c: 298 }),            // 完整 → 补记 600-594=6
]
t.sample = async () => seq[n++]

const first = await t.settleTurn()
console.log('  #1 建基准: spent=' + first.spent + ' reason=' + first.reason)
check('建基准成功', first.reason, 'baseline-established')

const second = await t.settleTurn()
console.log('  #2 账号缺席: spent=' + second.spent + ' reason=' + second.reason)
check('缺席采样被拒（集合变化）', second.reason, 'account-set-changed')
check('缺席采样不记账', second.spent, null)
check('基准未被污染（仍 600）', t.last.total, 600)

const third = await t.settleTurn()
console.log('  #3 完整采样: spent=' + third.spent)
check('下次完整采样补记全部消耗 6', Number(third.spent.toFixed(2)), 6)

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
