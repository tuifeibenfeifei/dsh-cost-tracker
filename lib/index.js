// dsh-cost-tracker 宿主侧入口
//
// 职责：
//   1) 监听会话事件，按 provider 选择计费口径，算出每轮花费
//      - DeepSeek 官方 / 阿里云：token × 峰谷单价
//      - WorkBuddy：积分余额差反推
//   2) 阿里云抵用券：token 估算 + 官方 CSV 校准（见 lib/aliyunCsv.js）
//   3) 暴露 HTTP 路由供前端读取统计、余额与账号健康状态
//
// 设计约束：
//   - 只读：不修改任何 provider 配置，不接管 shell，不写用户的业务文件
//   - 状态文件只写 $DSH_HOME/.cost-tracker.json
//   - 日志与接口输出一律脱敏（不出现完整 uid / token / API Key）
//   - 所有外部调用 try/catch，失败不影响 DSH 主流程
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  PRICE_DEEPSEEK, PRICE_ALIYUN,
  isDeepseekPeak, isAliyunPeak, isWorkbuddyProvider,
  hasHolidayTable, peakRuleOf,
  costOf, round6,
} from './pricing.js'
import { CreditTracker, detectWorkbuddyProvider, MAX_TURN_SPEND } from './credits.js'
import { calibrateFromCsv, maskAccount } from './aliyunCsv.js'
import { makeTitleResolver } from './sessionTitle.js'
import { rankWorkbuddyModels, badgeOf, GLOBAL_PRIORITY } from './modelOrder.js'
import {
  recommendByTime, isPeak, isNight, applyUserConfig, effectiveRate,
} from './recommend.js'

const NAME = 'cost-tracker'
const inject = ['llm', 'webServer']

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** 状态文件名（$DSH_HOME 下） */
const STATE_FILENAME = '.cost-tracker.json'

/** 阿里云抵用券默认初始值（2026-10-19 由用户提供） */
const DEFAULT_ALIYUN_BALANCE = 226.086813663

/**
 * 模型官方信息（限时活动/免费时段）的内置默认值。
 *
 * 这些是**官方公告原文**的精简版，随插件一起发布，保证开箱就能看到
 * 「这个模型什么时候免费、什么时候结束」。用户可以在设置面板里改，
 * 也可以把官方公告贴给 AI 让 AI 改——改动落在状态文件的 modelNotes，
 * 覆盖这里的默认值（默认值只作为初值和兜底）。
 *
 * 时间窗过期后不必删：面板会按当前日期提示「已结束」。
 */
// 2026-11-05 WorkBuddy 更新后按 /usage?region=cn 的实际 promo 重写：
//   - hy4-preview 已下架，拆成 hy4free（限时免费·每日赠额）与 hy4std（x0.29 标准版）
//   - hy3 的限时免费延长到 11 月 15 日（不是 10 月 31 日）
//   - step-5-preview 独家限免早已结束，现按 x0.33 正常计费
//   - glm-5.2 是每晚 23:00—次日 8:00 真实 5 折（discount.multiplier=0.5）
// 公告只写「活动性质」，不硬编码会过期的日期数字（以官方公告为准）。
const DEFAULT_MODEL_NOTES = {
  'hy4free': '限时免费：每日赠送免费额度（当日额度用尽后需等次日重置），订阅用户享更高配额',
  'hy4std': 'Hy4 标准版：按 x0.29 倍率计费（与 hy4free 是同一模型的免费/付费两个档）',
  'hy3': '限时免费：每日赠送免费额度（当日额度用尽后需等次日重置）',
  'hy3-x': 'Hy3 付费版：按 x0.05 倍率计费（hy3 免费额度用尽后的延续）',
  'step-5-preview': '独家限免已结束，现按 x0.33 倍率正常计费',
  'glm-5.2': '每晚 23:00 — 次日 8:00 积分 5 折，错峰用更省',
}

/** 状态文件路径：优先 $DSH_HOME，退回包目录 */
function stateFileCandidates() {
  const home = process.env.DSH_HOME || ''
  const out = []
  if (home) out.push(path.join(home, STATE_FILENAME))
  out.push(path.join(PKG_ROOT, STATE_FILENAME))
  return out
}

/** 默认状态 */
function defaultState() {
  return {
    version: 2,
    turns: [],
    // 余额轨迹（2026-12-07）：每次完整采样 {at,total}，日/月消耗用它算首末差。
    // 逐轮 spent 只覆盖约 18% 真实消耗，差额全在轮与轮之间。
    samples: [],
    totals: {
      turns: 0,
      costTokenBased: 0,
      workbuddyCredits: 0,
    },
    aliyun: {
      balance: DEFAULT_ALIYUN_BALANCE,
      balanceAt: '2026-10-19',
      calibratedAtMs: 0,
      source: 'manual',
    },
    /**
     * 模型限额状态（持久化）。
     * 必须落盘：内存标记一重启就丢，用户标记的「额度用尽」会失效，
     * 悬停提示和推荐排除全跟着失效（实测教训 2026-10-20）。
     * key = modelId，value = { quotaExhaustedAt, rateLimitedUntil, manual, ... }
     */
    limits: {},
    /**
     * 模型官方信息（限时活动/免费时段）覆盖层。
     * key = modelId，value = 文案字符串；空字符串表示用户主动清空。
     * 与 DEFAULT_MODEL_NOTES 合并后对外下发；用户改过的优先。
     */
    modelNotes: {},
    /**
     * 告警配置（v0.7.3 P2）。
     *
     * 用户要求：「超阈值告警」。三种阈值各自独立，都可关：
     *   turnCredits  单轮消耗超过多少积分就提示一次
     *   dayCredits   当天累计超过多少积分提示一次
     *   monthCredits 当月累计超过多少积分提示一次
     *
     * 默认值取「明显异常才提醒」的档位——日常正常使用不该被吵：
     *   单轮 50：实测普通轮次个位数到十几，50 已是异常大轮
     *   当天 2000 / 当月 20000：按当前使用强度留出余量
     * 阈值设为 0 表示关闭该项。
     */
    alertCfg: { turnCredits: 50, dayCredits: 2000, monthCredits: 20000 },
    /**
     * 待提醒队列（v0.8.5）。
     * 前端靠「poll 时 lastTurn 变化」判断新回合 —— 多会话并发时
     * lastTurn 只取 turns 最后一个元素，高消耗轮次会在 8 秒 poll 间隔内
     * 被别的会话的低消耗轮次覆盖，于是永远不弹（实测 2026-12-15：
     * 单轮 44.61 / 10.66 都没提示）。
     * 改由服务端在结算那一刻入队，前端每次 poll 取走并 ack，不受时序影响。
     */
    pendingAlerts: [],
    /**
     * 会话完成提示音队列（v0.9.0）。
     * 客户端按 turn 响会在一个会话里响 N 次（isNewTurn 每轮都变）。
     * 改由服务端在「会话真正完成（主 agent idle + 所有子智能体收尾）」时
     * 入队一次，前端 poll 取走响一声并 ack。
     */
    pendingChimes: [],
    /**
     * 免费模型可用性探针缓存（v0.9.3）。
     * 由本插件 POST workbuddy-connect /pool?action=test 得到全账号逐行结果。
     * 落盘是为了打开面板直接显示上次结果，不用每次都发探针。
     */
    freeModelProbe: null,
  }
}

/** 读取持久化状态；损坏或不存在时返回默认值 */
function readState() {
  for (const p of stateFileCandidates()) {
    try {
      if (!fs.existsSync(p)) continue
      const j = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (j && typeof j === 'object') {
        const base = defaultState()
        return {
          ...base,
          ...j,
          totals: { ...base.totals, ...(j.totals || {}) },
          aliyun: { ...base.aliyun, ...(j.aliyun || {}) },
        }
      }
    } catch { /* 不存在或损坏都视为空状态 */ }
  }
  return defaultState()
}

/** 原子写状态 */
function writeState(state) {
  const body = JSON.stringify(state, null, 0)
  for (const p of stateFileCandidates()) {
    try {
      const tmp = p + '.tmp'
      fs.writeFileSync(tmp, body, 'utf8')
      fs.renameSync(tmp, p)
      return true
    } catch { /* 换下一个候选路径 */ }
  }
  return false
}

/**
 * 合并「内置官方公告」与「用户/AI 改过的文案」。
 * 用户的覆盖优先；值为空字符串表示显式清空（不再显示内置公告）。
 *
 * @param {object} state 已读取的状态
 * @returns {Record<string,string>} modelId -> 文案
 */
function effectiveModelNotes(state) {
  const user = (state && state.modelNotes && typeof state.modelNotes === 'object') ? state.modelNotes : {}
  const out = {}
  for (const k of Object.keys(DEFAULT_MODEL_NOTES)) out[k] = DEFAULT_MODEL_NOTES[k]
  for (const k of Object.keys(user)) {
    const v = user[k]
    if (typeof v === 'string') out[k] = v
  }
  return out
}

function apply(ctx, config) {
  const cfg = config || {}
  const log = (msg) => { try { ctx.logger.info('dsh-cost-tracker: ' + msg) } catch { /* 无 logger 时忽略 */ } }
  const warn = (msg) => { try { ctx.logger.warn('dsh-cost-tracker: ' + msg) } catch { /* 同上 */ } }

  /**
   * ===== 可配置项（通用化）=====
   * 每个人的模型清单、峰谷规则、常用度都不同，全部从 patch config 读，
   * 代码里只保留无伤大雅的兜底值。用户在 cordis.patch.yml 的
   * cost-tracker 行下加 config: {...} 即可覆盖（见 README「配置」）。
   */
  const USER_CFG = {
    /** 遵循「工作日 9-12/14-18 高峰原价、其余谷价」规则的模型 id */
    peakModels: Array.isArray(cfg.peakModels) && cfg.peakModels.length ? cfg.peakModels.map(String) : null,
    /** 每日赠额型模型 id（额度用尽转付费/429） */
    quotaModels: Array.isArray(cfg.quotaModels) && cfg.quotaModels.length ? cfg.quotaModels.map(String) : null,
    /** 常用模型 id（推荐排序的同分优先项） */
    preferred: Array.isArray(cfg.preferred) && cfg.preferred.length ? cfg.preferred.map(String) : null,
    /** 高单次消耗模型 id（倍率不高但每次实际花得多，推荐时降权） */
    heavyModels: Array.isArray(cfg.heavyModels) ? cfg.heavyModels.map(String) : null,
    /** 效果差的模型 id（便宜/免费但复杂问题处理不好，只标注不降权） */
    /** 档位：主力/常用 模型 id（client 半身标签用，透传给 /models 路由） */
    tiers: (cfg.tiers && typeof cfg.tiers === 'object' && !Array.isArray(cfg.tiers)) ? cfg.tiers : null,
    /** 转发到 client 半身与推荐引擎的完整配置（HTTP /config 路由下发） */
  }
  // 透传给前端：/cost-tracker/config 路由返回这份（client.js 的标签/档位用）
  const clientConfig = {
    peakModels: USER_CFG.peakModels || undefined,
    quotaModels: USER_CFG.quotaModels || undefined,
    preferred: USER_CFG.preferred || undefined,
    heavyModels: USER_CFG.heavyModels || undefined,
    tiers: USER_CFG.tiers || undefined,
  }
  // 推荐引擎用同一份清单
  try { applyUserConfig(USER_CFG) } catch { /* 配置异常时用默认 */ }

  let stopped = false
  const disposers = []

  // ---------- 页面挂件注入 ----------
  // ⚠️ 2026-10-21 移除（曾是最严重的 bug 源）：
  // 原先这里通过 webserver/index-inject 往页面注入 widget.js 浮层，
  // 带来两个反复出现的问题：
  //   1) 注入表是 DSH 启动期一次性收集的，热重载/刷新不重新收集
  //      → 「💰 插件时不时消失」；
  //   2) 浮层自带的 💰 按钮贴到侧栏账户行右端，与正式侧栏行并存，
  //      出现「启动时瞬移到用户头像位置并覆盖头像」。
  // 现在唯一入口是 client 半区注册的 sidebar.panellist 行 + main panel，
  // 那是 React 树里的正式一行，不依赖注入表，也不会与头像争位置。
  // widget.js 文件与 /cost-tracker/widget.js 路由保留（历史兼容），
  // 但不再被任何路径自动加载。

  // ---------- 状态 ----------
  let state = readState()
  if (!Array.isArray(state.turns)) state.turns = []

  /** 每轮聚合桶：sessionId -> { turn, tokens, byModel, startedAt } */
  const turnAggs = new Map()

  /**
   * 模型额度/限制状态：modelId -> { rateLimitedUntil, contextOverflowAt, note, ... }
   * 与 state.limits 双向同步：启动时从盘上读，变更时写回。
   */
  const limitsByModel = state.limits || {}
  // 启动清洗（2026-10-26）：结算时若 /usage 没返回账号池余额（合计 0），
  // 旧代码会把 before - 0 当成消耗，把整个余额记成一笔花费。实测出现三条
  // 各 6731.99 分的记录（before 相同、after 全为 0），把当天用量从 ~400 抬到 2 万。
  // 特征很明确：spent == before 且 after == 0。这里清零并重算累计，
  // 避免污染统计、省钱建议和「实测均积分」排序。
  try {
    let cleaned = 0
    for (const t of state.turns) {
      const wb = t && t.workbuddy
      if (!wb) continue
      const spent = Number(wb.spent)
      const before = Number(wb.before)
      const after = Number(wb.after)
      if (!Number.isFinite(spent) || spent <= 0) continue
      // 只在「单轮就扣掉 100 分以上、且余额直接归零」时判定为整笔余额误记。
      // 真实把余额用光是逐轮累积的，不会单轮恰好等于整笔余额；加这道门槛，
      // 免得把「余额确实只剩一点、最后真实扣光」的正常记录也清掉。
      if (spent < 100) continue
      if (Number.isFinite(before) && Math.abs(spent - before) < 0.01 && after === 0) {
        wb.oldSpent = spent
        wb.spent = 0
        wb.reason = 'invalid-total'
        wb.invalidReason = 'after=0：采样没拿到账号池余额，整笔余额被误记为消耗'
        cleaned += 1
      }
    }
    if (cleaned > 0) {
      const total = state.turns.reduce(
        (s, t) => s + (Number((t && t.workbuddy || {}).spent) || 0), 0,
      )
      state.totals.workbuddyCredits = Math.round(total * 1e6) / 1e6
      writeState(state)
      log('state cleanup: cleared ' + cleaned + ' invalid credit records, total=' + state.totals.workbuddyCredits)
    }
  } catch { /* 忽略 */ }
  // 启动清洗：旧版本会把 model id 为空的失败也写进来（实测状态文件里有一条
  // key = "" 的记录），它不指向任何模型，却会被 freeExhaustedIds() 误当成
  // 「有用尽的模型」，污染推荐与提示。这里直接删掉。
  try {
    for (const k of Object.keys(limitsByModel)) {
      if (!String(k).trim()) delete limitsByModel[k]
    }
  } catch { /* 忽略 */ }
  /** 把内存里的限额状态写回盘（失败不影响主流程） */
  function persistLimits() {
    try {
      state.limits = limitsByModel
      writeState(state)
    } catch { /* 忽略 */ }
  }

  // ---------- Web 端口来源 ----------
  /**
   * 拿本机回环地址（形如 http://127.0.0.1:PORT）。
   *
   * 实测 process.env.DSH_WEB_PORT 不存在，不能用环境变量。
   * ctx.webServer 只在 inject(['webServer']) 进入的作用域内可用：
   * 直接在 apply(ctx) 顶层访问会抛
   * "cannot get property webServer without inject"。
   *
   * 因此这里分三级：
   *   1) inject 作用域里缓存的 webServer 引用（最可靠）
   *   2) ctx.get('webApp').getAdvertisedUrl()
   *   3) ctx.get('webServer')（部分宿主允许经 get 取服务）
   * 任何一级拿到就返回，全失败才返回空串。
   */
  let webServerRef = null

  function originOf() {
    // 1) inject 作用域缓存
    try {
      const ws = webServerRef
      if (ws && typeof ws.getOrigin === 'function') {
        const o = String(ws.getOrigin() || '')
        if (o) return o
      }
    } catch { /* 继续下一级 */ }
    // 2) webApp 广播的地址
    try {
      const app = ctx.get && ctx.get('webApp')
      if (app && typeof app.getAdvertisedUrl === 'function') {
        const u = String(app.getAdvertisedUrl() || '')
        if (u) return u.replace(/\/+$/, '')
      }
    } catch { /* 继续下一级 */ }
    // 3) 经 ctx.get 取 webServer 服务
    try {
      const ws = ctx.get && ctx.get('webServer')
      if (ws && typeof ws.getOrigin === 'function') {
        const o = String(ws.getOrigin() || '')
        if (o) {
          // 顺手补进缓存，后续调用不必再走 try
          webServerRef = ws
          return o
        }
      }
    } catch { /* 全失败 */ }
    return ''
  }

  // ---------- WorkBuddy 积分追踪 ----------
  async function fetchWorkbuddyStatus(routePath) {
    const base = originOf()
    if (!base) throw new Error('no web origin')
    const res = await fetch(base + routePath, { headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error('workbuddy status HTTP ' + res.status)
    return await res.json()
  }

  const credits = new CreditTracker({ fetchStatus: fetchWorkbuddyStatus })

  // ---------- 余额轨迹持久化（2026-12-07）----------
  // 轨迹必须落盘，否则重启后当日消耗从零开始算（首末差算不出来）。
  // 载入：只保留最近 8 天；保存：由 persistSamples() 节流写盘。
  try {
    if (Array.isArray(state.samples) && state.samples.length) {
      const cutoff = Date.now() - 8 * 24 * 3600 * 1000
      credits.samples = state.samples
        .filter((x) => x && Number.isFinite(Number(x.at)) && Number.isFinite(Number(x.total)) && Number(x.at) >= cutoff)
        .map((x) => ({ at: Number(x.at), total: Number(x.total) }))
        .sort((a, b) => a.at - b.at)
    }
  } catch { /* 轨迹恢复失败不影响主流程 */ }
  let lastSampleSaveAt = 0
  let lastSampleSaveLen = 0
  function persistSamples() {
    try {
      const list = Array.isArray(credits.samples) ? credits.samples : []
      // 节流：新增点数变化超过 3 条，或距上次保存超过 60 秒，才写盘
      if (list.length - lastSampleSaveLen < 3 && Date.now() - lastSampleSaveAt < 60000) return
      state.samples = list.slice(-1200)
      writeState(state)
      lastSampleSaveAt = Date.now()
      lastSampleSaveLen = list.length
    } catch { /* 忽略 */ }
  }

  // ---------- 前置插件（WorkBuddy 连接插件）探测 ----------
  // DSH 没有声明式插件依赖，只能在运行时探测。结果缓存 60 秒：
  // 每个面板请求都会读 summaryView，不该每次都打一遍上游路由。
  let providerDep = { available: null, plugin: null, reason: 'not-probed-yet' }
  let providerDepAt = 0
  async function probeProviderDep(force) {
    const now = Date.now()
    if (!force && providerDepAt && now - providerDepAt < 60000) return providerDep
    const base = originOf()
    if (!base) {
      providerDep = { available: false, plugin: null, reason: 'no-web-origin' }
    } else {
      providerDep = await detectWorkbuddyProvider(base, (url, init) => fetch(url, init))
    }
    providerDepAt = now
    return providerDep
  }
  // 启动即探测一次：用户装完插件第一次打开面板就能看到依赖状态
  probeProviderDep(true).catch(() => {})

  /**
   * 从 WorkBuddy 插件自己的探测缓存同步限流状态。
   *
   * 为什么需要：cost-tracker 原本只在「请求失败」时才记录限流，
   * 这有两个致命问题：
   *   1. 重启后状态丢失（内存标记没了，失败事件又不会重放）→ 明明还在限流
   *      的模型被当成可用，继续推荐给用户（2026-10-23 deepseek 就是如此）
   *   2. 归因可能记错模型（见 attributeFailure 的踩坑记录）
   *
   * 而插件自己有权威的探测结果：
   *   D:\dsh-home\.workbuddy-pool.cn.json
   *     { probes: { <accountId>: { outcome, retryAtMs, modelId, ... } } }
   * 里面明确写了哪个账号、哪个模型、什么时候恢复。直接采信它最可靠。
   *
   * 2026-10-23 实测该文件：
   *   帆山        → rate-limited, model=deepseek-v4.1-flash, 重试 10-24 13:14
   *   198****6792 → rate-limited, model=deepseek-v4.1-flash, 重试 10-24 22:26
   * 而 hy4-preview 没有记录（即可用，且夜间免费）。
   */
  /**
   * 从 WorkBuddy 插件自己的探测缓存同步限流状态。
   *
   * 为什么需要：cost-tracker 原本只在「请求失败」时才记录限流，
   * 这有两个致命问题：
   *   1. 重启后状态丢失（内存标记没了，失败事件又不会重放）→ 明明还在限流
   *      的模型被当成可用，继续推荐给用户
   *   2. 归因可能记错模型（见 attributeFailure 的踩坑记录）
   *
   * 插件自己有权威的探测结果：
   *   D:\dsh-home\.workbuddy-pool.cn.json
   *     { probes: { <accountId>: { outcome, retryAtMs, modelId, ... } } }
   *
   * ⚠️ **只有「该模型在所有账号上都限流」才算真限流**（2026-10-24 用户要求）。
   * 多账号池的意义正在于此：账号 A 被限流时，插件会自动切到账号 B，
   * 模型对用户依然是可用的。所以单个账号的限流**不构成**模型不可用，
   * 不能标「限流」、不能从推荐里淘汰。
   *
   * 实测场景：帆山限流 hy4-preview、198 账号正常 → hy4 应该照常可用；
   * 只有当两个账号都限流 hy4 时，才该提示「hy4 已限流」。
   */
  function syncLimitsFromPluginProbe() {
    try {
      // 与 stateFileCandidates() 同源：按 DSH_HOME → 插件根顺序找，不写死盘符
      const f = stateFileCandidates()
        .map((p) => path.join(path.dirname(p), '.workbuddy-pool.cn.json'))
        .find((p) => fs.existsSync(p))
      if (!f) return
      const j = JSON.parse(fs.readFileSync(f, 'utf8'))
      const probes = j && j.probes ? j.probes : {}
      const now = Date.now()

      // 按模型聚合：哪个模型被哪些账号限流、限到什么时候
      //   modelId → { limited: Map<accountId, retryAt>, ok: Set<accountId> }
      const byModel = {}
      for (const [accountId, p] of Object.entries(probes)) {
        if (!p || typeof p !== 'object') continue
        const modelId = String(p.modelId || '').trim()
        if (!modelId) continue
        if (!byModel[modelId]) byModel[modelId] = { limited: new Map(), ok: new Set() }
        if (p.outcome === 'rate-limited') {
          const retryAt = Number(p.retryAtMs)
          // 只统计仍在限流期内的（过期的等于没限流）
          if (Number.isFinite(retryAt) && retryAt > now) {
            byModel[modelId].limited.set(accountId, retryAt)
          } else {
            byModel[modelId].ok.add(accountId)
          }
        } else {
          // outcome 是 ok / credential-rejected / model-busy 等，
          // 只要不是 rate-limited，就视为「这个账号对该模型没被限流」
          byModel[modelId].ok.add(accountId)
        }
      }

      let changed = 0
      for (const [modelId, agg] of Object.entries(byModel)) {
        // 已知账号 = 限流的 + 未限流的并集。
        //
        // ⚠️ 两个条件都要满足才算「模型全限流」：
        //   1. 每一个已知账号都限流（没有能用的）
        //   2. **至少 2 个账号**都限流 —— 单个账号的记录不足以判定。
        //      两个账号各自探测的模型可能不同（A 探 step-5、B 探 hy4），
        //      按模型聚合后某模型可能只有 1 条记录，此时无法判断
        //      「其他账号是能用还是没探测」，保守起见不标限流。
        //      宁可漏标（多试一次），不可误标（把能用的模型关掉）。
        const known = new Set([...agg.limited.keys(), ...agg.ok])
        const limitedCount = agg.limited.size
        const allLimited = limitedCount >= 2 && limitedCount >= known.size
        const entry = limitsByModel[modelId] || (limitsByModel[modelId] = { id: modelId })
        if (entry.manual === true) continue

        if (allLimited) {
          // 全部账号都限流 → 取最晚的恢复时间（真正能用的时刻）
          const retryAt = Math.max(...agg.limited.values())
          if (entry.rateLimitedUntil !== retryAt) {
            entry.rateLimitedUntil = retryAt
            entry.rateLimitedAt = now
            changed += 1
            log('limit synced (ALL ' + limitedCount + ' accounts): ' + modelId
              + ' until ' + new Date(retryAt).toLocaleString('zh-CN'))
          }
        } else if (entry.rateLimitedUntil) {
          // 之前标了限流，但现在有账号能用了 → 解除（插件会自动切号）
          delete entry.rateLimitedUntil
          delete entry.rateLimitedAt
          changed += 1
          log('limit cleared (account available again): ' + modelId)
        }
      }
      if (changed) persistLimits()
    } catch { /* 同步失败不影响主流程 */ }
  }
  // 启动时同步一次；之后每 5 分钟从 workbuddy-connect 的池缓存同步（不主动打上游）
  syncLimitsFromPluginProbe()
  const probeSyncTimer = setInterval(syncLimitsFromPluginProbe, 5 * 60 * 1000)
  if (typeof probeSyncTimer.unref === 'function') probeSyncTimer.unref()

  /**
   * 主动探测候选模型的真实可用性（比读缓存文件可靠）。
   *
   * ⚠️ 为什么必须主动探：
   *   2026-10-24 实测，插件的探测缓存 `.workbuddy-pool.cn.json` 里
   *   两个账号探测的**不是同一个模型**（帆山探 step-5-preview、
   *   198 探 deepseek-v4.1-flash）。按模型聚合时每个模型只有 1 条记录，
   *   达不到「≥2 账号都限流」的门槛 → 两个模型都不标记 → deepseek
   *   明明 429 却仍被推荐。用户反馈「我两个账号 deepseek 都用完了，
   *   还提示我切过去」。
   *
   *   而插件的 `/probe` 接口返回的 `outcome` **已经是账号池级结论**：
   *   它内部会依次试所有账号，全部失败才返回 `rate-limited`。
   *   这正好等价于用户关心的「这个模型现在到底能不能用」。
   *
   * 只探测「推荐候选 + 常用模型」，控制开销（每次探测真实扣积分，
   * 实测约 0.72 积分/次）。间隔 10 分钟，与缓存同步错开。
   */
  // 2026-11-05：hy4-preview 已下架 → 换 hy4free / hy4std；
  // 补 glm-5.2（夜间 5 折）、mimo-v2.6-pro（低成本新模型）。
  const PROBE_TARGETS = [
    'deepseek-v4.1-flash', 'hy4free', 'hy4std', 'hy3', 'step-5-preview',
    'glm-5.3-flash', 'glm-5.2', 'mimo-v2.6-pro', 'space-bunny',
  ]
  let probeInflight = false
  async function probeModelAvailability() {
    if (probeInflight) return
    probeInflight = true
    try {
      const base = originOf()
      if (!base) return
      const now = Date.now()
      for (const modelId of PROBE_TARGETS) {
        // 已经标了限流且还没到恢复时间的，跳过（省积分）
        const st = limitsByModel[modelId]
        if (st && typeof st.rateLimitedUntil === 'number'
          && st.rateLimitedUntil > now && st.source === 'probe') continue
        try {
          const res = await fetch(
            base + '/plugins/dsh-connect-workbuddy/probe',
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ region: 'cn', modelIds: [modelId] }),
            },
          )
          if (!res.ok) continue
          const j = await res.json()
          const r = (j && j.results && j.results[0]) || null
          if (!r) continue
          const entry = limitsByModel[modelId] || (limitsByModel[modelId] = { id: modelId })
          if (entry.manual === true) continue
          if (r.outcome === 'rate-limited') {
            // 池级结论：所有账号都试过且失败 → 模型当前不可用
            const until = Number(r.retryAtMs) > now ? Number(r.retryAtMs) : now + 3600 * 1000
            if (entry.rateLimitedUntil !== until) {
              entry.rateLimitedUntil = until
              entry.rateLimitedAt = now
              entry.source = 'probe'
              persistLimits()
              log('probe: ' + modelId + ' limited until '
                + new Date(until).toLocaleString('zh-CN'))
            }
          } else if (entry.rateLimitedUntil && entry.source === 'probe') {
            // 之前探到限流，现在能用了 → 解除
            delete entry.rateLimitedUntil
            delete entry.rateLimitedAt
            delete entry.source
            persistLimits()
            log('probe: ' + modelId + ' available again')
          }
        } catch { /* 单个模型探测失败不影响其他 */ }
      }
    } catch { /* 忽略 */ } finally {
      probeInflight = false
    }
  }
  // v1.0.0：自动探测已停用（iron T-26，使用者要求避免频繁调上游导致封号）。
  // 原先每 10 分钟对 9 个模型各发一次真实探针（约 54 次/小时上游请求）。
  // 保留 probeModelAvailability 函数但不自动调用；限流状态仅由
  // syncLimitsFromPluginProbe 从本地缓存同步，不再主动打上游。

  // ---------- 平台判定 ----------
  /**
   * 判定一次请求属于哪个平台。
   * 1) provider/model 含 workbuddy → workbuddy
   * 2) provider 是已知官方名 → deepseek
   * 3) llm.listProviders() 查到该 provider 的 baseURL 含 aliyuncs → aliyun
   * 4) 模型名含 deepseek 兜底 → aliyun（本机实际情形）
   */
  function resolvePlatform(provider, model, baseUrls) {
    const p = String(provider || '').toLowerCase()
    const m = String(model || '').toLowerCase()
    if (isWorkbuddyProvider(p, m)) return 'workbuddy'
    // ⚠️ provider 名本身就要先判。
    // 2026-10-22 实测：profile 里的 provider id 就叫 `aliyun`，但
    // baseUrls 里查不到它的端点（listProviders 没给 baseURL），
    // 于是 50 个阿里云模型全靠模型名兜底 → 全被误判成 deepseek，
    // 面板上「DeepSeek 官方」列出 54 个模型，其中 50 个其实是阿里云的。
    if (p === 'aliyun' || p.indexOf('aliyun') !== -1) return 'aliyun'
    if (p === 'deepseek-account' || p === 'deepseek' || p === 'deepseek-official'
      || p.indexOf('deepseek') === 0) return 'deepseek'
    const url = baseUrls ? String(baseUrls.get(p) || '') : ''
    const lower = url.toLowerCase()
    if (lower.indexOf('aliyuncs') !== -1) return 'aliyun'
    if (lower.indexOf('deepseek') !== -1) return 'deepseek'
    // 端点也查不到时，按模型名判断：deepseek 系列多半来自第三方兼容端点
    if (m.indexOf('deepseek') !== -1) return 'aliyun'
    return 'deepseek'
  }

  function priceForPlatform(platform) {
    return platform === 'aliyun' ? PRICE_ALIYUN : PRICE_DEEPSEEK
  }

  /**
   * 当前是否处于「夜间」时段（23:00–次日 08:00，本地时间）。
   *
   * 为什么需要：WorkBuddy 的 hy4-preview / glm-5.2 这类模型，上游只给
   * badges=["夜间免费"] 而**不给** free=true。要判断「这一轮到底免不免费」，
   * 必须自己比对时段。
   * 用本地时间（getHours）而不是 UTC：host 进程与用户处在同一时区，
   * 且这些免费时段文案本身就是按用户本地时间给的。
   */
  function isNightNow() {
    const h = new Date().getHours()
    return h >= 23 || h < 8
  }

  function peakIndexOf(platform, timeSec) {
    if (platform === 'aliyun') return isAliyunPeak(timeSec) ? 1 : 0
    return isDeepseekPeak(timeSec) ? 1 : 0
  }

  // ---------- 会话事件 ----------
  /**
   * 判断一个 session/event 的 event.type 是否表示「一轮结束」。
   * DSH 0.2.1-rc.2 事件目录里没有名为 turn/end 的事件，这里按名字宽松匹配，
   * 命中不了就走 agent/turn-stopping 兜底（该事件确认存在）。
   */
  function isTurnEndType(type) {
    const t = String(type || '').toLowerCase()
    if (t === '') return false
    if (t.indexOf('turn') === -1) return false
    return t.indexOf('end') !== -1 || t.indexOf('stop') !== -1 || t.indexOf('finish') !== -1
  }

  function handleSessionEvent(sessionId, event) {
    try {
      const type = event && event.type
      const d = event && event.data
      if (!d || typeof d !== 'object') return

      if (isTurnEndType(type)) {
        finalizeTurn(sessionId)
        return
      }
      if (type !== 'assistant/message') return

      const usage = d.usage
      if (!usage || typeof usage !== 'object') return
      const turn = Number(d.turn)
      if (!Number.isFinite(turn)) return

      let agg = turnAggs.get(sessionId)
      if (!agg || agg.turn !== turn) {
        if (agg) finalizeTurn(sessionId)
        // credited：上游 workbuddy-connect 回传的本轮结算积分（dsh-connect-workbuddy
        // lib/index.js:2144 captureWorkBuddyCredits 写入 usage.workbuddyCredits）。
        // 这是**唯一准确的单轮数字**，优先于余额差（v0.8.0）。
        agg = { turn, byModel: {}, tokens: 0, startedAt: Date.now(), credited: null, seenMsgIds: new Set() }
        turnAggs.set(sessionId, agg)
      }

      const src = (d.message && d.message.source) || {}
      const provider = String(src.provider || '')
      const model = String(src.model || '')

      // 上游报价累加（v0.8.1 修重复累加）。
      // ⚠️ 同一个 assistant/message 事件在同一轮内可能**重复发出**
      // （流式更新 / 重渲染 / 状态回放）。实测 2026-12-14：
      // 真实本轮 1.22，按 turn 无脑累加成 54.7，多 45 倍。
      // WorkBuddy 官方 client.js:13904 用 messageId 去重（同一 message 只计一次）。
      // 这里用多级去重键：先 messageId，再 message.id，最后用 usage 指纹
      // （同一个 message 重复发出时 usage 对象完全相同）。
      // 去重键：DSH 的 assistant/message 事件结构（app.asar 类型定义）是
      //   { turn, step, message, stream[], usage? }
      // 同一 turn 内每个 step 是一次**独立模型请求**，各带各的报价——
      // 不能合并，也不能按 turn 累加同一 step 的重复帧。
      // 所以键 = turn + step：同一步重复发只计一次，不同步各计一次。
      // （v0.8.1 用 usage 指纹去重是错的：不同 step 的 usage 恰好相同就被误合并，
      //   实测 51.34 被算成 6.46。）
      const cr = usage.workbuddyCredits
      if (typeof cr === 'number' && Number.isFinite(cr) && cr >= 0) {
        const stepNo = Number(d.step)
        const key = Number.isFinite(stepNo) ? ('t' + turn + 's' + stepNo) : null
        if (!key || !agg.seenMsgIds.has(key)) {
          if (key) agg.seenMsgIds.add(key)
          agg.credited = round6((Number(agg.credited) || 0) + cr)
        }
      }

      const input = Number(usage.inputTokens) || 0
      const cacheRead = Number(usage.cacheReadTokens) || 0
      const output = Number(usage.outputTokens) || 0
      // DSH 保证 reasoningTokens ⊆ outputTokens，故不重复累加
      const tokens = input + cacheRead + output
      agg.tokens += tokens

      const key = provider + '|' + model
      const slot = agg.byModel[key] || (agg.byModel[key] = {
        provider, model, input: 0, cacheRead: 0, output: 0, cost: 0, billable: true,
      })
      slot.input += input
      slot.cacheRead += cacheRead
      slot.output += output

      // WorkBuddy 按积分计费，token 单价不适用，只累计 token 供展示
      const platform = resolvePlatform(provider, model, providerCache)
      slot.platform = platform
      if (platform === 'workbuddy') {
        slot.billable = false
      } else {
        const peak = peakIndexOf(platform, Math.floor(Date.now() / 1000))
        // 记下本段用的峰谷档，便于核对计价口径
        slot.peak = peak
        slot.cost = round6(slot.cost + costOf(priceForPlatform(platform), peak, {
          input, cacheRead, output,
        }))
      }
      // 便于诊断 provider 名与判定结果是否一致（debug 配置开启时才记）
      if (cfg.debugUsage === true) {
        log('usage: provider=' + (provider || '(empty)') + ' model=' + (model || '(empty)') +
          ' -> platform=' + platform + (slot.billable === false ? ' (非token计价)' : ' peak=' + slot.peak))
      }
    } catch (e) {
      warn('session event failed: ' + (e && e.message ? e.message : 'unknown'))
    }
  }

  /**
   * 记录一次请求失败，用于 /model-limits 展示额度状态。
   *
   * 关心的三类（来自 WorkBuddy 上游实测报文）：
   *   400 client     —— 上下文过长（"内容过长，请精简或新建任务"）
   *   402 hard_credit —— **积分余额不足**（WorkBuddy 的额度耗尽就是这个，不是 429）
   *   429 soft_rate   —— 触发频率限制，报文里带重置时间（UTC+8）
   *
   * 历史教训（2026-10-21）：之前只认 429，导致 WorkBuddy 积分真正耗尽时
   * （402）链路一声不响，用户看到的就是「莫名就用完了，还没报错」。
   */
  /**
   * 从错误文本里认出「到底是哪个模型出了问题」。
   *
   * 为什么需要：`agent/request-error` 的 payload 只给当前选中的模型，
   * 而限额/限流是**绑定在上游账户或具体模型**上的。用户切模型重试后，
   * 同一段 429 会被记到新模型头上，警告就说反了（2026-10-21 实测）。
   *
   * 只做保守匹配：先按已配置的模型清单做整词查找，命中唯一一个才采用；
   * 命中多个或有歧义时返回 undefined，退回调用方给的 model —— 宁可不说，
   * 也不要把警告安到错误的模型上。
   */
  function guessModelFromText(text) {
    try {
      const s = String(text || '')
      if (!s) return undefined
      // 候选：上游 catalog 里的模型 id + 本地已知的模型 id
      const candidates = new Set()
      try {
        const snap = credits.snapshot()
        for (const m of (snap && Array.isArray(snap.models) ? snap.models : [])) {
          if (m && m.id) candidates.add(String(m.id))
        }
      } catch { /* 忽略 */ }
      for (const k of Object.keys(limitsByModel)) candidates.add(String(k))
      if (!candidates.size) return undefined

      const hits = []
      for (const id of candidates) {
        if (!id) continue
        // 整词匹配：前后不能紧邻字母数字，避免 "hy3" 命中 "hy3-x"
        const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp('(^|[^A-Za-z0-9._-])' + esc + '($|[^A-Za-z0-9._-])', 'i')
        if (re.test(s)) hits.push(id)
      }
      // ⚠️ 429/限流归因必须「明确指向单一模型」才可信。
      // 全局报错的文本里如果罗列了模型清单（比如「可用模型: glm-5.3-flash,
      // hy4-preview…」），guessModelFromText 会命中多个 id，之前取「最靠前」
      // 直接记到那个模型头上——这是 2026-10-22 误标 glm/hy4 的直接路径。
      // 命中多个时视为不可归因，只记 lastFailure，不写任何模型标记。
      if (hits.length > 1) return undefined
      if (hits.length === 1) return hits[0]
      return undefined
    } catch { return undefined }
  }

  function recordFailure(provider, model, error) {
    try {
      // 诊断：把这次失败的**完整原始信息**留下来，供 /cost-tracker/last-failure 读取。
      // 为什么需要：上游 400「请求被拦截，请重新发送」这类错误，插件只把
      // 一段 message 抛出来，真正的 code / 响应体早被丢掉了。
      // 没有原始 code 就只能靠猜（我已经猜錯过几次：上下文过长、版本落后、
      // developer role —— 逐个被证伪）。这里存下来让证据说话。
      try {
        const seen = new WeakSet()
        const safe = (v, depth) => {
          if (depth > 4 || v == null) return v
          const t = typeof v
          if (t === 'string') return v.length > 1200 ? v.slice(0, 1200) + '…' : v
          if (t === 'number' || t === 'boolean') return v
          if (t === 'function') return '[fn]'
          if (t !== 'object') return String(v)
          if (seen.has(v)) return '[circular]'
          seen.add(v)
          if (Array.isArray(v)) return v.slice(0, 20).map((x) => safe(x, depth + 1))
          const out = {}
          for (const k of Object.keys(v)) {
            // 跳过明显的二进制/超大对象
            if (k === 'signal' || k === 'request' || k === 'response') continue
            out[k] = safe(v[k], depth + 1)
          }
          return out
        }
        state.lastFailure = {
          at: Date.now(),
          provider: String(provider || ''),
          model: String(model || ''),
          errorName: error && error.name ? String(error.name) : '',
          errorMessage: error && error.message ? String(error.message).slice(0, 2000) : '',
          errorCode: error && (error.code !== undefined) ? String(error.code) : '',
          errorCause: error && error.cause ? safe(error.cause, 0) : undefined,
          raw: safe(error, 0),
        }
        writeState(state)
      } catch { /* 诊断失败不影响主流程 */ }

      const text = String(
        (error && (error.message || error.text)) ||
        (typeof error === 'string' ? error : '') ||
        JSON.stringify(error || {}),
      )

      // ⚠️ 先尝试从**错误文本**里认出真正出问题的模型。
      //
      // 2026-10-21 实测故障：step-5-preview 触发 429，用户切到
      // deepseek-v4.1-flash 重试，事件里的 p.model 已经是 flash，
      // 于是限流被错记到 flash 头上，气泡还提示「flash 已限流，
      // 建议改用 Step-5-Preview」——正好说反，而真正限额的是 step。
      //
      // 上游报文里通常带模型标识（如 "... upstream soft_rate ... <model> ..."），
      // 能认出来就以它为准；认不出才退回事件给的 model。
      const guessed = guessModelFromText(text)

      const mid = String(guessed || model || '').trim()
      // 没有模型 id 的失败无从归属（旧状态文件里就有一条 "" 脏数据），
      // 写进去只会污染 freeExhaustedIds() 的判定，直接丢弃。
      if (!mid) return
      if (guessed && String(model || '') && guessed !== String(model || '').trim()) {
        log('failure model corrected by message text: ' + model + ' -> ' + guessed)
      }
      const now = Date.now()

      // ⚠️ 全局性错误必须**完全跳过**模型级标记。
      //
      // 2026-10-22 09:38 实测故障：WorkBuddy 上游通道集体报错（当时所有
      // workbuddy 模型都无法使用），错误文本里没有明确的单一责任模型，
      // guessModelFromText 却按文本里的模型字样把限流/额度尽记到了
      // glm-5.3-flash / hy4-preview 头上——用户模型明明能用，
      // 面板却坚称「额度已用尽」。全局故障是通道/网络的问题，
      // 不是某个模型的额度问题，一个字都不能写进 limitsByModel。
      // ⚠️ ① 账号池级限流：**绝不归因到任何单个模型**。
      //
      // 2026-10-23 实测：用户先用 hy4 发了一条，秒切 deepseek 后收到
      // 「hy4-preview 已限流，13 小时 35 分后恢复」——但 hy4 只用了
      // 一点点，真实情况是**账号池里 2 个账号都被限流**了：
      //   429: {"message":"...池中已无可用账号（2 个账号被限流）
      //          （code 6004）...您的使用量已超出频率限制...","type":"soft_rate"}
      //
      // 这条消息里**没有任何模型名**，旧逻辑会走到兜底分支
      // 「取会话内最近跑过的模型 = hy4」→ 把池级限流记到 hy4 头上。
      // 而两个账号都被限流时，**换任何模型都没用**（都是同一批账号），
      // 提示「改用 Hy3」是错的——Hy3 也用不了，是账号池整体不可用。
      //
      // 判据（上游原文特征，优先于下面所有规则）：
      //   · 池中已无可用账号
      //   · N 个账号被限流 / 全部账号 / 所有账号
      //   · no available account / pool exhausted
      const poolExhausted =
        /池中已无可用账号|账号池.*(?:已满|不可用|耗尽)|全部账号|所有账号|\d+\s*个账号被限流|no\s+available\s+account|pool\s*(?:exhausted|empty)|all\s+accounts/i.test(text)
      if (poolExhausted) {
        // 记到诊断里（last-failure 能看到），但**不写任何模型的 limits**
        log('pool exhausted, not attributed to any model: text=' + text.slice(0, 160))
        return
      }

      // ② 其他全局性错误（通道/网关层）也跳过，不写模型标记。
      //    ⚠️ 旧版这里带了 `&& !/429|限流/` 的互斥条件，是错的——
      //    网关故障的文本里**也可能含 429/限流字样**（比如池级限流就是
      //    code 6004 + soft_rate），加了互斥会让全局检测被整个绕过。
      //    现在池级已在 ① 单独拦截，这里只按关键字匹配即可。
      const globalErr =
        /请求被拦截|11128|channel.*(error|check)|service\s*unavailable|bad\s*gateway|网络错误|连接失败|timeout|aborted|ECONN|ENOTFOUND|fetch failed/i.test(text)
      if (globalErr) {
        log('global error ignored for limits: model=' + (model || '?') + ' text=' + text.slice(0, 120))
        return
      }

      // ②·5 模型级瞬时繁忙（14003 `model_busy`）/ 排队（6020-6022）——
      //      **都不是限流**，一个字都不能写进 limitsByModel。
      //
      // 2026-11-03 用户实测：deepseek-v4.1-flash 报
      //   本轮运行失败429: {"type":"model_busy","code":"model_busy",
      //     "message":"模型繁忙，请换模型或稍后重试（模型当前负载较高，
      //     code 14003，requestId …）。这不是账号被限流，也与积分、
      //     额度无关——同一凭据下换一个模型即可正常使用…"}
      // 旧逻辑用 `/soft_rate|429|频率限制|rate.?limit/` 判限流，
      // 消息开头那个 `429` 是 **HTTP 状态码**，于是把「等 1 分钟就好」的
      // 模型抖动记成了「限流 1 小时、建议改用 Hy3」——而账号额度一分没少。
      // 最讽刺的是匹配到的「限流」二字，出现在原文的否定句里。
      //
      // 插件的分类（dsh-connect-workbuddy）也印证了这点：
      //   soft_rate(6004)  → 429 + body 带「将在 … UTC+8 重置」= 账号级，
      //                      几小时后才恢复，重试预算救不了
      //   model_busy(14003) → 429 但 MODEL_BUSY_COOLDOWN_MS = 2 分钟，
      //                      且同一凭据同一秒实测 200/200/200/200/429，
      //                      是负载抖动，插件会原地重试
      // 两者的 HTTP 状态一样、时间量级差 30-100 倍，只能按 kind 分，不能按状态码分。
      //
      // 排队（6020/6021/6022）同理：那是等位置，不是额度问题。
      const modelBusy = /model[_-]?busy|"code"\s*:\s*14003|模型繁忙|模型当前负载较高/i.test(text)
      const modelQueue = /model[_-]?queue|"code"\s*:\s*602[0-2]/i.test(text)
      if (modelBusy || modelQueue) {
        log('model busy/queue, NOT a rate limit: model=' + (mid || '?')
          + ' text=' + text.slice(0, 140))
        return
      }

      const entry = limitsByModel[mid] || (limitsByModel[mid] = { id: mid })

      // ⚠️ 「输出被截断」必须**完全忽略**，只在判定里用来排除误判。
      //
      // 2026-10-21 hy3：用户看到「已达到输出 token 上限回答被截断，
      // 发送"继续"可让模型接着输出」。
      // 用户明确要求：这是该模型单轮输出长度的固有特性，**不针对某一次
      // 对话**，不能因为一个对话触发了就提示"这个模型不能用"。
      // 所以这里只拿 truncated 去**排除**上下文溢出的误判，
      // 不写任何字段、不出任何提示、不影响推荐。
      const truncated = /输出\s*token\s*上限|回答被截断|输出被截断|max_tokens.*(limit|exceed)|maxTokens.*(limit|exceed)/i.test(text)
      const overlong = !truncated
        && /内容过长|context.*(too\s*long|length)|context_length_exceeded/i.test(text)

      if (overlong) {
        entry.contextOverflowAt = now
        entry.note = '上次因上下文过长失败，请精简或新建任务'
      }

      // 积分余额不足（402 hard_credit）：额度耗尽，与 429 同样标 quotaExhaustedAt，
      // 但说明文案不同——这是「钱的问题」不是「频率的问题」，提示用户去充值/换模型。
      if (/402|hard_credit|积分不足|余额不足|insufficient.*(credit|balance|quota)/i.test(text)) {
        entry.quotaExhaustedAt = now
        entry.creditExhaustedAt = now
        entry.rateLimitedAt = now
        entry.kind = 'credit'
        entry.note = '积分/余额不足，请求被拒'
        log('credit exhausted: model=' + mid)
        persistLimits()
      }

      // 频率限制（账号级 soft_rate / code 6004）：报文里带
      // 「将在 YYYY-MM-DD HH:mm:ss UTC+8 重置」。
      //
      // ⚠️ 绝不认裸 `429` 或裸 `限流`：HTTP 429 同时也是 model_busy(14003)
      // 和排队(6020-6022) 的状态码，而「限流」二字常出现在**否定句**里
      // （"这不是账号被限流"）。上面 ②·5 已把这两类拦掉，这里再要求
      // 上游自己的限流证据，双重保险。
      const softRate = /soft_rate|code\s*6004|"code"\s*:\s*6004|频率限制|请求过于频繁|rate.?limit|已达(?:每日|每小时)|使用量已超出/i.test(text)
      if (softRate) {
        entry.rateLimitedAt = now
        // 免费模型报 429 = 每日赠额用尽（不是临时限流，要等次日重置）。
        // 标记后推荐引擎不再把它当免费，避免反复推荐一个用不了的模型。
        entry.quotaExhaustedAt = now
        if (!entry.kind) entry.kind = 'quota'
        const m = text.match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s*(?:UTC\+8)?/)
        if (m) {
          const t = Date.parse(m[1].replace(' ', 'T') + '+08:00')
          if (Number.isFinite(t)) entry.rateLimitedUntil = t
        }
        if (!entry.rateLimitedUntil) {
          // 报文没给时间就按 1 小时估算，界面上会显示「约」
          entry.rateLimitedUntil = now + 3600 * 1000
          entry.rateLimitedApprox = true
        }
        log('rate limited: model=' + mid + ' until=' + new Date(entry.rateLimitedUntil).toISOString())
        persistLimits()
      }
    } catch { /* 记录失败不影响主流程 */ }
  }

  /**
   * 判断一条限额记录现在是否仍然有效。
   *
   * ⚠️ 历史教训（2026-10-21，两次误报的根源）：
   * 上一版把「额度尽」徽章改成"quotaExhaustedAt 一经记录就长期显示"，
   * 结果把用户 10/20 **手动误标**的三个模型永久标成"额度尽"——
   * 而那些模型之后照样成功跑了 19 轮，用户看到的就是
   * 「你提示我用完了，但我还能对话」。
   *
   * 规则（关键：两类标记用**不同的时钟**，优先级从高到低）：
   *   1) 限流（rateLimitedUntil）——**以上游给的恢复时间为准**，优先级最高。
   *      用户明确说明：「限额的优先级在每日免费赠送之上，如果限额到明天
   *      早上 8 点，那么虽然过了 00:00 送了免费额度，但 00:00 到 08:00
   *      还在限额时间段，就是用不了」。所以限流期内即使过了 00:00、
   *      即使免费额度已重置，一律仍视为不可用。
   *   2) 免费额度用尽（quotaExhaustedAt）——**次日 00:00 重置**。
   *      WorkBuddy 的每日赠额每天零点刷新，用「标记时刻 + 24h」是错的：
   *      昨天 21:40 标的「用尽」到今天 21:40 才消，而额度凌晨就恢复了，
   *      中间十几小时一直在误报「已用尽，开始计费」（2026-10-22 实测）。
   *      正确做法：算到标记那天的**次日零点**，跨过零点即失效。
   *   3) 用户手动标记 → 24 小时硬过期。手标本质是猜测（上游 status 不返回
   *      额度状态），猜错必须能自动失效，不能永久污染推荐与徽章。
   *   4) 积分不足（creditExhaustedAt）—— 钱的问题不会自己好，不过期。
   */
  const MANUAL_MARK_TTL_MS = 24 * 3600 * 1000
  /** 标记时刻所在当天的次日 00:00（本地时间） */
  function nextLocalMidnight(ts) {
    const d = new Date(ts)
    d.setHours(24, 0, 0, 0)
    return d.getTime()
  }
  function limitEntryActive(st) {
    if (!st) return false
    const exhaustedAt = typeof st.quotaExhaustedAt === 'number' ? st.quotaExhaustedAt : 0
    const now = Date.now()

    // ① 限流优先：上游给了恢复时间且未到 → 一律有效（哪怕已跨 00:00）
    if (typeof st.rateLimitedUntil === 'number' && st.rateLimitedUntil > now) {
      return true
    }
    // ② 积分不足：钱的问题不过期
    if (typeof st.creditExhaustedAt === 'number' && st.creditExhaustedAt > 0) return true
    // ③ 手动标记：24h 硬过期
    if (st.manual === true) {
      const ttl = typeof st.manualUntil === 'number' ? st.manualUntil : exhaustedAt + MANUAL_MARK_TTL_MS
      return now < ttl
    }
    // ④ 免费额度用尽：次日 00:00 重置
    if (exhaustedAt > 0) {
      return now < nextLocalMidnight(exhaustedAt)
    }
    return false
  }

  /**
   * 免费额度已用尽的模型 id 列表（**只含当前仍有效**的标记）。
   * 判定依据：该模型报过 429/402，或用户手动标记且未过期。
   * 这些模型不再按「免费」参与推荐排序，改用付费替代倍率。
   */
  function freeExhaustedIds() {
    const out = []
    try {
      for (const id of Object.keys(limitsByModel || {})) {
        if (!String(id).trim()) continue
        const st = limitsByModel[id]
        if (limitEntryActive(st)) out.push(id)
      }
    } catch { /* 忽略 */ }
    return out
  }

  /**
   * 各模型的**实测均积分**：{ modelId: 平均每轮消耗 }。
   *
   * 为什么必须真实测：倍率只是「每 token 单价」，真实花费 = 倍率 × token 量。
   * Agent 每轮重发完整历史 + 工具 schema，token 量差异极大——
   * 2026-10-23 实测同一账号：
   *   deepseek-v4.1-flash  x0.11  均 143 万 token  均 1.03 积分（最省）
   *   minimax-m3.1-flash   x0.08  均 309 万 token  均 16.34 积分（最贵）
   * 倍率最低的反而贵 15.9 倍。用户「两个对话各发一个字符花了近 20 积分」
   * 就是后者造成的。只看倍率的推荐算法会把它排到前面，属于严重误导。
   *
   * 统计口径：
   *   - 只统计 workbuddy 平台的轮次（阿里云/官方口径不同，积分不可比）
   *   - **只采信 workbuddyCredits > 0 的轮次**（见下方注释，这条是排序能否生效的关键）
   *   - 至少 2 条有效记录才采信（单轮噪声太大）
   *
   * ⚠️ 2026-10-26 起按「当前时段」过滤（nowMs 决定白天/夜间）：
   *   hy4-preview 只在 23:00–08:00 免费、deepseek 有峰谷 5 折，
   *   把夜间轮次和白天轮次混在一起求均值会让推荐严重失真——实测 hy4 的
   *   37 条有效样本里 34 条来自夜间免费时段，混算得出「1.09 积分/轮」，
   *   于是白天也把它排到第一，而白天它其实是 x0.29（比 deepseek 贵 2.6 倍）。
   *   所以只统计与「当前时刻同类型」的轮次，跨时段样本直接丢弃。
   *
   * ⚠️ 同时剔除「积分/token 比例离群」的轮次：
   *   confirmed-late 的延迟确认会把上一轮的扣减记到当前轮，实测出现过
   *   「7.6 万 token 扣 7 分」「18 万 token 扣 19 分」（正常约 0.4 分）。
   *   不剔除会把这些模型抬成「最贵」或「最省」。
   */
  function avgCostByModel(nowMs) {
    const out = {}
    try {
      // 按「当前时段」过滤：夜间免费/峰谷折扣会让跨时段均值失真
      const at = Number(nowMs) || Date.now()
      const wantNight = isNight(at)
      const turns = Array.isArray(state.turns) ? state.turns : []
      const agg = {}
      for (const t of turns) {
        const models = (t && t.models) || []
        // 只取 workbuddy 平台的轮次
        const wbModels = models.filter((m) => m && m.model
          && String(m.platform || '') === 'workbuddy')
        if (!wbModels.length) continue
        // 时段过滤：只采信与当前时刻同类型（白天/夜间）的轮次
        const turnAt = Number(t && t.at) || 0
        if (turnAt && isNight(turnAt) !== wantNight) continue
        const ids = wbModels.map((m) => String(m.model))
        // ⚠️ 积分字段在 **t.workbuddy.spent**，不是 t.workbuddyCredits！
        // /cost-tracker/turns 路由返回的 workbuddyCredits 是它自己
        // `workbuddyCredits: r.workbuddy ? r.workbuddy.spent : null` 映射出来的
        // 展示字段——内存里的 state.turns 并没有这个键。
        // 2026-10-23 踩过两次：
        //   1) 读 t.workbuddyCredits → undefined → 统计永远为空
        //   2) 之前还用过 Number() 强转，null 变 0 把均值稀释到 0
        // 必须从 t.workbuddy.spent 取，且只采信正数。
        const raw = t && t.workbuddy ? t.workbuddy.spent : null
        const spent = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null
        if (spent === null) continue
        // 离群防护：confirmed-late 的延迟确认会把上一轮扣减记到当前轮，
        // 实测出现过「7.6 万 token 扣 7 分」（正常约 0.4）。正常区间约 0.3–8 分/1M token。
        const tokens = wbModels.reduce((sum, m) => sum + (Number(m && m.tokens) || 0), 0)
        if (tokens > 0 && spent / (tokens / 1e6) > 25) continue
        for (const id of ids) {
          if (!agg[id]) agg[id] = { n: 0, credits: 0 }
          agg[id].n += 1
          agg[id].credits += spent / ids.length
        }
      }
      for (const id of Object.keys(agg)) {
        const a = agg[id]
        // 少于 2 轮不采信：单轮可能是异常（超长上下文、重试）
        if (a.n >= 2) out[id] = a.credits / a.n
      }
    } catch { /* 统计失败则返回空，推荐回退到倍率排序 */ }
    return out
  }

  /** 把已过期的手动标记从内存与盘上清掉（幂等，启动与定时调用） */
  function pruneExpiredManualMarks() {
    try {
      let changed = false
      for (const id of Object.keys(limitsByModel || {})) {
        if (!String(id).trim()) continue
        const st = limitsByModel[id]
        if (!st || st.manual !== true) continue
        const ttl = typeof st.manualUntil === 'number' ? st.manualUntil : (st.quotaExhaustedAt || 0) + MANUAL_MARK_TTL_MS
        if (ttl > 0 && Date.now() >= ttl) {
          delete limitsByModel[id]
          changed = true
          log('pruned expired manual mark: ' + id)
        }
      }
      if (changed) persistLimits()
    } catch { /* 忽略 */ }
  }

  /**
   * 主动省钱提示。
   *
   * 输入：已经算好的推荐结果 + 模型列表
   * 输出：{ level, message, action, model } —— 一条可以直接展示给用户的建议
   *
   * level:
   *   'switch'  —— 强烈建议切换（当前模型不可用，或贵很多）
   *   'suggest' —— 建议切换（有更省的，但当前也能用）
   *   'ok'      —— 当前已是最优，附上「为什么最优」
   */
  function buildAdvice(result, models) {
    try {
      const now = Date.now()
      // 当前在用的模型 = 最近一轮用的模型
      const turns = Array.isArray(state.turns) ? state.turns : []
      let currentId = null
      for (let i = turns.length - 1; i >= 0; i--) {
        const mm = (turns[i] && turns[i].models) || []
        if (mm.length) { currentId = mm[0].model; break }
      }

      const byId = {}
      for (const m of models || []) if (m && m.id) byId[m.id] = m

      // 「最优」基准用**短对话场景**的第一名。
      //
      // ⚠️ 原来用长文场景（minContext ≥ 90 万），2026-10-23 用户实际收到
      // 「当前时段最优：Hy4 preview（x0.29）」——但 Hy4 x0.29 明显不是
      // 全场景最优，只是「能塞 90 万 token」这个子集里的第一名。
      // 对绝大多数对话（短问答、日常编码），拿长文场景的头名当"最优"
      // 是错的提示。短对话场景（minContext=0）才覆盖真实用法。
      const shortSc = (result.scenarios || []).find((s) => s.key === 'short')
      const best = shortSc && shortSc.models && shortSc.models[0] ? shortSc.models[0] : null

      // ① 当前模型被限流 → 强烈建议切换
      // ⚠️ 限流与「额度尽」必须用同一套时间标准，否则会自相矛盾：
      // 2026-10-22 实测，step-5-preview 昨天 21:40 被标限流、今天 11:16
      // 恢复。11:16 前面板说「step 已限流，建议改用 glm-5.3-flash」，
      // 而推荐列表又把 step 排第一（recommend 只排除 rateLimitedUntil
      // 未到的模型）——两句话同时出现，用户直接问「到底能不能用」。
      // 现在统一：只要当前模型仍在限流期内，best 也绝不选它自己。
      const st = currentId ? limitsByModel[currentId] : null
      const curLimited = !!(st && typeof st.rateLimitedUntil === 'number' && st.rateLimitedUntil > now)
      if (currentId && curLimited) {
        const leftMs = st.rateLimitedUntil - now
        // 若 best 恰是当前模型（限流期内它本不该出现在推荐里，兜底防呆），换一个
        let alt = best
        if (alt && alt.id === currentId) {
          const shortSc2 = (result.scenarios || []).find((s) => s.key === 'short')
          const altList = (shortSc2 && shortSc2.models || []).filter((m) => m.id !== currentId)
          alt = altList.length ? altList[0] : null
        }
        return {
          level: 'switch',
          currentId,
          model: alt ? alt.id : null,
          message: currentId + ' 已限流，' + fmtDuration(leftMs) + '后恢复'
            + (alt ? '，建议改用 ' + alt.name : ''),
          action: alt ? 'switch-to-' + alt.id : null,
        }
      }

      // ② 当前模型免费额度用尽 → 建议切换
      // 手动标记（猜测）不在此报警：用户 10/20 误标过 hy3 / step-5-preview，
      // 之后这两个模型照样成功跑了 19 轮，插件却斩钉截铁提示
      // 「已用尽，开始计费」——用户直接问「我还能对话啊，有在消耗积分吗」。
      // 手标只在悬停说明里以灰色「手标」低调提示，不当作事实播报。
      // ⚠️ best 不能是当前模型自己（「当前 X 已用尽，建议改用 X」）。
      const exhausted = freeExhaustedIds()
      const curSt = currentId ? limitsByModel[currentId] : null
      const curManual = !!(curSt && curSt.manual === true)
      if (currentId && exhausted.indexOf(currentId) !== -1 && !curManual) {
        const isCredit = !!(curSt && curSt.creditExhaustedAt)
        let alt = best
        if (alt && alt.id === currentId) {
          const shortSc2 = (result.scenarios || []).find((s) => s.key === 'short')
          const altList = (shortSc2 && shortSc2.models || []).filter((m) => m.id !== currentId)
          alt = altList.length ? altList[0] : null
        }
        return {
          level: 'switch',
          currentId,
          model: alt ? alt.id : null,
          message: isCredit
            ? (currentId + ' 积分/余额不足，请求已被上游拒绝，需充值'
              + (alt ? '，建议改用 ' + alt.name : ''))
            : (currentId + ' 免费额度已用尽，开始计费'
              + (alt ? '，建议改用 ' + alt.name : '')),
          action: alt ? 'switch-to-' + alt.id : null,
        }
      }

      // ③ 当前不是最优：比较实际倍率
      // best 同样不能是当前模型自己（"当前 X 比 X 贵"是无意义的）。
      //
      // ⚠️ 阈值从 1.5 倍降到 1.2 倍，并补上「重型模型」判定。
      // 2026-10-22 用 490 条真实请求复盘发现两处漏报：
      //   1) glm-5.3-flash(x0.08) vs space-bunny(x0.08) 倍率相同 →
      //      旧阈值永远不触发，但 space-bunny 单次 18.75 积分、
      //      glm 15.16，实际差距 24%。倍率相同的模型要靠单次消耗说话。
      //   2) 白天高峰时付费模型照常被推荐——而用户白天用了 800 积分
      //      （占 37.6%），其中大部分任务完全可以落到免费模型上。
      if (currentId && best && best.id !== currentId && byId[currentId]) {
        const cur = byId[currentId]
        const curFree = cur.free === true
        const bestFree = best.free === true
        if (!curFree && bestFree) {
          // 高峰期额外强调：白天计费 vs 免费模型，差距最大
          const peakNote = result.peak ? '（现在是工作日高峰，付费更不划算）' : ''
          return {
            level: 'suggest',
            currentId,
            model: best.id,
            message: '当前 ' + currentId + ' 消耗积分，' + best.name + ' 现在免费，切过去更省' + peakNote,
            action: 'switch-to-' + best.id,
          }
        }
        // ⚠️ 必须用**实际倍率**比较，不能用上游原始倍率。
        //
        // 2026-10-23 23:53 实测（夜间时段）：
        //   hy4-preview  free=true rate=0  discount=「夜间免费生效中」
        //   deepseek     rate=0.055（非高峰 5 折）
        // 但旧代码用 `cur.credits`（上游原始倍率 x0.29）去比 best.rate(0.055)，
        // 得出「hy4（x0.29）比 deepseek（x0.055）贵，切过去可省」——
        // 而 hy4 此时**完全免费**，deepseek 反而要钱。建议方向完全反了。
        //
        // 修正：当前模型也走 effectiveRate 拿到该时段的真实倍率。
        const curEff = effectiveRate(cur, now)
        const curRate = Number.isFinite(curEff.rate) ? curEff.rate : Number(
          cur.credits && String(cur.credits).replace(/^x/i, ''),
        )
        // 当前模型实际免费（夜间免费/赠额内）却建议换到付费模型 → 绝不提示。
        // 免费比任何付费都省，这是硬约束。
        if (curEff.free && !bestFree) return null

        // 当前模型是「重型」而候选不是 → 即使倍率相同也建议换
        const curHeavy = cur.heavy === true
        const bestHeavy = best.heavy === true
        if (curHeavy && !bestHeavy && !curFree) {
          return {
            level: 'suggest',
            currentId,
            model: best.id,
            message: '当前 ' + currentId + ' 单次消耗偏高（长上下文/高思考），'
              + best.name + ' 更轻量，切过去可省',
            action: 'switch-to-' + best.id,
          }
        }
        if (Number.isFinite(curRate) && Number.isFinite(best.rate) && best.rate > 0
          && curRate > best.rate * 1.2) {
          // 展示时用实际倍率 + 折扣说明，避免用户看到 x0.29 却说"比 x0.055 贵"的矛盾
          const curLabel = curEff.discount
            ? (curEff.free ? '免费' : 'x' + curRate + '（' + curEff.discount + '）')
            : 'x' + curRate
          return {
            level: 'suggest',
            currentId,
            model: best.id,
            message: '当前 ' + currentId + '（' + curLabel + '）比 ' + best.name
              + '（x' + best.rate + '）贵，切过去可省',
            action: 'switch-to-' + best.id,
          }
        }
      }

      // ④ 已经最优
      if (best) {
        return {
          level: 'ok',
          currentId,
          model: best.id,
          message: '当前时段最优：' + best.name + (best.free ? '（免费）' : best.rate ? '（x' + best.rate + '）' : ''),
          action: null,
        }
      }
      return { level: 'ok', currentId: null, model: null, message: '暂无推荐', action: null }
    } catch (e) {
      return { level: 'ok', currentId: null, model: null, message: '推荐计算异常', action: null }
    }
  }

  /** 毫秒转「X 小时 Y 分」 */
  function fmtDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '即将'
    const s = Math.floor(ms / 1000)
    const d = Math.floor(s / 86400)
    const h = Math.floor((s % 86400) / 3600)
    const m = Math.floor((s % 3600) / 60)
    if (d > 0) return d + ' 天 ' + h + ' 小时'
    if (h > 0) return h + ' 小时 ' + m + ' 分'
    if (m > 0) return m + ' 分'
    return s + ' 秒'
  }

  /**
   * 把一条超阈值告警放进队列（v0.8.5）。
   * 必须在「结算出数值」的那一刻入队，不能等前端来拉 lastTurn ——
   * 见 defaultState.pendingAlerts 的说明。
   */
  /** 会话标题解析器（懒加载 + 单例，供告警气泡显示「哪个对话」） */
  let _titleResolver = null
  function sessionTitleOf(sessionId) {
    try {
      if (!_titleResolver) {
        const homeDir = path.dirname(stateFileCandidates()[0])
        _titleResolver = makeTitleResolver(homeDir)
      }
      const t = _titleResolver(String(sessionId || ''))
      return typeof t === 'string' ? String(t).slice(0, 40) : ''
    } catch { return '' }
  }

  function enqueueAlert(sessionId, turn, spent, limit, kind) {
    if (!Array.isArray(state.pendingAlerts)) state.pendingAlerts = []
    // 诊断计数（v0.8.6）：确认入队到底有没有发生
    try {
      state.alertStats = state.alertStats || { enq: 0, ack: 0 }
      state.alertStats.enq += 1
    } catch { /* 忽略 */ }
    state.pendingAlerts.push({
      id: String(Date.now()) + '-' + String(turn) + '-' + Math.random().toString(36).slice(2, 6),
      sessionId: String(sessionId || '').slice(0, 12),
      // 气泡要能说出「是哪个对话超额」——标题在入队时解析一次
      sessionTitle: sessionTitleOf(sessionId),
      turn: turn,
      spent: round6(spent),
      limit: limit,
      kind: kind || 'turn',
      at: Date.now(),
    })
    // 只留最近 20 条，避免状态文件无限长
    if (state.pendingAlerts.length > 20) state.pendingAlerts = state.pendingAlerts.slice(-20)
    try { writeState(state) } catch { /* 落盘失败不影响内存队列 */ }
  }

  /**
   * 对一个账号 × 一个模型发真实探针（v0.9.7）。
   * 与 workbuddy-connect 的“只看 HTTP 200”不同：这里逐行读 SSE，
   * 只有 delta.content 或 delta.reasoning_content 真产出内容才算可用。
   * 绝不把 token 写进返回值或日志。
   */
  async function wbProbeOne(cred, acc, modelId) {
    const body = JSON.stringify({
      model: modelId,
      messages: [
        { role: 'system', content: 'You are a connectivity check. Reply with a single word.' },
        { role: 'user', content: 'Reply with a single word.' },
      ],
      max_tokens: 1,
      stream: true,
    })
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: 'https://copilot.tencent.com',
      Referer: 'https://copilot.tencent.com/',
      'User-Agent': 'WorkBuddy/5.16.0',
      Authorization: 'Bearer ' + cred.accessToken,
      ...cred.uid ? { 'X-User-Id': cred.uid } : {},
      ...cred.domain ? { 'X-Domain': cred.domain } : {},
    }
    let r
    try {
      r = await fetch('https://copilot.tencent.com/v2/chat/completions', {
        method: 'POST', headers, body, signal: AbortSignal.timeout(20000),
      })
    } catch (e) {
      return { outcome: 'unavailable', message: '连不上上游：' + String(e && e.message || e).slice(0, 80) }
    }
    const text = await r.text().catch(() => '')
    if (!r.ok) {
      const code = (/"code"\s*:\s*(\d+)/.exec(text) || [])[1] || ''
      const msg = (/"msg"\s*:\s*"([^"]{0,120})/.exec(text) || [])[1] || ''
      const resetAt = (/"resetAt"\s*:\s*(\d+)/.exec(text) || [])[1] || ''
      // v1.0.8：区分「网关边缘拒绝」和「真凭证失效」。
      // workbuddy-connect 的 isGatewayAuthRejection：401/403 且响应里出现
      // openresty / apisix / authorization required 时，是网关在边缘拦下，
      // 无法归因到账号或参数——不能显示「凭证失效，需重新登录」。
      const gatewayReject = (r.status === 401 || r.status === 403)
        && /openresty|apisix|authorization required/i.test(String(text))
      const outcome = r.status === 429 ? 'rate-limited'
        : gatewayReject ? 'gateway-rejected'
          : (r.status === 401 || r.status === 403) ? 'credential-rejected'
            : r.status === 402 ? 'out-of-credit'
              : r.status === 400 ? 'not-allowed' : 'failed'
      return { outcome, status: r.status, ...code ? { code } : {},
        ...resetAt ? { resetAt: Number(resetAt) * 1000 } : {},
        message: (msg || (gatewayReject ? '网关边缘拒绝（非凭证问题）' : 'HTTP ' + r.status)).slice(0, 120) }
    }
    // SSE 校验：必须有真实内容产出
    let hasContent = false
    let credit = null
    for (const line of String(text).split(/\r?\n/)) {
      const m = /^data:\s*(\{.*\})\s*$/.exec(line)
      if (!m) continue
      try {
        const o = JSON.parse(m[1])
        const delta = o.choices && o.choices[0] && o.choices[0].delta
        if (delta && (String(delta.content || '').length > 0 || String(delta.reasoning_content || '').length > 0)) {
          hasContent = true
        }
        const cm = /"credit"\s*:\s*(-?[0-9]*\.?[0-9]+)/.exec(m[1])
        if (cm) credit = Number(cm[1])
      } catch { /* 忽略单帧 */ }
    }
    if (!hasContent) return { outcome: 'empty-response', status: r.status,
      message: 'HTTP 200 但 SSE 无内容产出' }
    return { outcome: 'ok', status: r.status, ...credit === null ? {} : { credit } }
  }

  /** 只读加载某个账号的 WorkBuddy 凭证（绝不落盘 state、绝不返回前端） */
  function readWbCredential(accountId) {
    try {
      const vaultDir = path.join(path.dirname(stateFileCandidates()[0]), 'workbuddy-vault', 'cn')
      const f = path.join(vaultDir, String(accountId || '') + '.json')
      if (!fs.existsSync(f)) return null
      const j = JSON.parse(fs.readFileSync(f, 'utf8'))
      return j && j.auth && typeof j.auth.accessToken === 'string' ? {
        accessToken: j.auth.accessToken,
        domain: String(j.auth.domain || ''),
        uid: String((j.account && j.account.uid) || ''),
      } : null
    } catch { return null }
  }

  /**
   * 与 workbuddy-connect 卡片同款的「限时免费」判定（v1.0.6）。
   * 卡片用 effectiveRate() + promoChip() 决定显示 x0.00 和「限时免费」徽章，
   * 而不是目录里静态的 creditMultiplier===0（hy3/hy4free 因此被排除）。
   * 两者都以 /usage?detail=fast 的 models 为输入，不额外打上游。
   */
  function wbPromoActive(p, now) {
    const s = p && p.schedule
    if (!s) return true
    if (s.validFrom !== void 0 && now < s.validFrom) return false
    if (s.validUntil !== void 0 && now >= s.validUntil) return false
    if (s.dailyUnusable === true) return false
    if (!Array.isArray(s.daily) || s.daily.length === 0) return true
    let mins = 0
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: s.timezone || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(now))
      mins = Number(parts.find((x) => x.type === 'hour')?.value || 0) * 60
        + Number(parts.find((x) => x.type === 'minute')?.value || 0)
    } catch { return false }
    return s.daily.some((w) => {
      const a = /^(\d+):(\d+)$/.exec(String(w.start || ''))
      const b = /^(\d+):(\d+)$/.exec(String(w.end || ''))
      if (!a || !b) return false
      const from = +a[1] * 60 + +a[2], to = +b[1] * 60 + +b[2]
      return from === to ? true : to > from ? (mins >= from && mins < to) : (mins >= from || mins < to)
    })
  }

  function wbEffectiveRate(m, now) {
    const ps = Array.isArray(m.promos) ? [...m.promos].sort((a, b) => (b.priority || 0) - (a.priority || 0)) : []
    for (const p of ps) {
      if (!p.discount || p.discount.multiplier === void 0) continue
      if (p.discount.displayMode !== 'replace' && p.discount.displayMode !== 'strikethrough') continue
      if (!wbPromoActive(p, now)) continue
      return Number(p.discount.multiplier)
    }
    return Number(m.creditMultiplier)
  }

  function wbFreeBadge(m, now) {
    const ps = Array.isArray(m.promos) ? [...m.promos].sort((a, b) => (b.priority || 0) - (a.priority || 0)) : []
    return ps.find((p) => p.schedule !== void 0 && wbPromoActive(p, now))
      || ps.find((p) => p.badge && p.badge.display !== 'activeOnly' && wbPromoActive(p, now))
      || null
  }

  /** 卡片意义上是「限时免费」的模型：生效倍率 0 且有「限时免费」徽章 */
  function wbIsFreeTrial(m, now) {
    if (!m || typeof m.id !== 'string') return false
    const badge = wbFreeBadge(m, now)
    const label = String((badge && badge.badge && (badge.badge.label || badge.badge.shortLabel)) || '')
    return wbEffectiveRate(m, now) === 0 && /限时免费|free now/i.test(label)
  }

  /**
   * 真实报错驱动的被动更新（v1.0.3）。
   * 不再定时探测、也不在 resetAt 到点自动重测（v1.0.2 的到期 timer 已删）：
   * 只在真实对话撞到 429/402 时，把报错里的恢复时间写到
   * 「当前账号 × 该模型」这一格，并标记 source:'error'，平时零上游请求。
   * 账号取自 workbuddy-connect 的本地状态接口 detail=fast（不触发上游）。
   */
  let wbAccountCache = { at: 0, accountId: '', accountName: '' }
  async function currentWbAccount() {
    const now = Date.now()
    if (wbAccountCache.accountId && now - wbAccountCache.at < 60000) return wbAccountCache
    try {
      const base = originOf()
      if (!base) return null
      const r = await fetch(base + '/plugins/dsh-connect-workbuddy/usage?region=cn&detail=fast', {
        headers: { accept: 'application/json' },
      })
      if (!r.ok) return null
      const j = await r.json()
      if (!j || !j.accountId) return null
      wbAccountCache = {
        at: now,
        accountId: String(j.accountId),
        accountName: String(j.accountName || ''),
      }
      return wbAccountCache
    } catch { return null }
  }

  function parseResetAtFromText(text) {
    // 上游报文：「将在 2026-12-28 19:40:23 UTC+8 重置」
    const m = /(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(text || ''))
    if (!m) return 0
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5], +(m[6] || 0))
    return Number.isFinite(t) ? t : 0
  }

  async function noteProbeErrorFromFailure(text, model, provider) {
    try {
      const probe = state.freeModelProbe
      if (!probe || !Array.isArray(probe.rows)) return
      const models = Array.isArray(probe.models) ? probe.models : []
      if (!model || !models.includes(model)) return
      const isWb = String(provider || '').toLowerCase().includes('workbuddy')
        || String(text || '').toLowerCase().includes('workbuddy')
      if (!isWb) return
      const s = String(text || '')
      const isRate = /soft_rate|code\s*6004|使用量已超出频率限制|被限流|rate.?limit/i.test(s)
      const isCredit = /hard_credit|积分不足|余额不足|insufficient.*(credit|balance|quota)/i.test(s)
      if (!isRate && !isCredit) return
      const acc = await currentWbAccount()
      if (!acc) return
      const row = probe.rows.find((r) => r && String(r.accountId) === acc.accountId)
      if (!row || !row.cells || !row.cells[model]) return
      const resetAt = parseResetAtFromText(s)
      row.cells[model] = isCredit
        ? { outcome: 'out-of-credit', status: 402, message: s.slice(0, 160), source: 'error', checkedAt: Date.now() }
        : { outcome: 'rate-limited', status: 429, ...resetAt > 0 ? { resetAt } : {}, message: s.slice(0, 160), source: 'error', checkedAt: Date.now() }
      try { writeState(state) } catch { /* 忽略 */ }
    } catch { /* 忽略 */ }
  }

  /** 会话完成提示音入队（v0.9.0）：一个会话树只入队一次 */
  function enqueueChime(sessionId) {
    state.chimeStats = state.chimeStats || { enq: 0, ack: 0 }
    state.chimeStats.enq += 1
    if (!Array.isArray(state.pendingChimes)) state.pendingChimes = []
    const sid = String(sessionId || '').slice(0, 40)
    if (!sid) return
    // 同一会话未完成回执的 chime 只保留一条，避免重复响
    if (state.pendingChimes.some((c) => c && c.sessionId === sid)) return
    state.pendingChimes.push({
      id: String(Date.now()) + '-' + sid + '-' + Math.random().toString(36).slice(2, 6),
      sessionId: sid,
      at: Date.now(),
    })
    if (state.pendingChimes.length > 20) state.pendingChimes = state.pendingChimes.slice(-20)
    try { writeState(state) } catch { /* 落盘失败不影响内存队列 */ }
  }

  /** 惰性取可选 service：ctx.agents / ctx.subagents 未声明 inject，直接属性访问会抛错（T-21） */
  function optService(name) {
    try { return typeof ctx.get === 'function' ? ctx.get(name) : undefined } catch { return undefined }
  }

  /**
   * 会话完成提示音的静默窗口（v0.9.5）。
   * 一轮结算不立即响：先记下会话并重启计时器；期间任何新结算都会重置，
   * 直到整棵会话树（含子智能体）都静默 silenceMs，才合并入队一声。
   * 避免「一个会话连续几轮 + 子智能体各结算一次」响好多次。
   */
  const CHIME_SILENCE_MS = 15000
  const chimePendingSessions = new Set()
  let chimeSilenceTimer = null
  function scheduleChime(sessionId) {
    chimePendingSessions.add(String(sessionId || '').slice(0, 40))
    if (chimeSilenceTimer) clearTimeout(chimeSilenceTimer)
    chimeSilenceTimer = setTimeout(() => {
      chimeSilenceTimer = null
      const sessions = [...chimePendingSessions]
      chimePendingSessions.clear()
      void (async () => {
        try {
          const agents = optService('agents')
          const subs = optService('subagents')
          // 只保留根会话：子智能体的结算不单算一次
          const roots = []
          for (const sid of sessions) {
            const agent = typeof agents?.get === 'function' ? agents.get(sid) : null
            if (agent && typeof subs?.rootOf === 'function') {
              const root = subs.rootOf(agent)
              if (root && root.id !== sid) continue
            }
            roots.push(sid)
          }
          if (roots.length === 0) return
          // 静默窗口已过，再确认整棵树 idle（通常立即返回）
          if (subs && typeof subs.waitForTreeWork === 'function') {
            const agent0 = typeof agents?.get === 'function' ? agents.get(roots[0]) : null
            if (agent0) {
              const root0 = typeof subs.rootOf === 'function' ? (subs.rootOf(agent0) || agent0) : agent0
              await subs.waitForTreeWork(root0)
            }
          }
          enqueueChime(roots[0])
          try {
            state.chimeDiag = state.chimeDiag || {}
            state.chimeDiag.silenceFires = (state.chimeDiag.silenceFires || 0) + 1
            delete state.chimeDiag.error
            writeState(state)
          } catch { /* 忽略 */ }
        } catch (e) {
          try {
            state.chimeDiag = state.chimeDiag || {}
            state.chimeDiag.error = String(e && e.message || e)
            writeState(state)
          } catch { /* 忽略 */ }
        }
      })()
    }, CHIME_SILENCE_MS)
  }

  async function finalizeTurn(sessionId) {
    const agg = turnAggs.get(sessionId)
    if (!agg) return
    turnAggs.delete(sessionId)

    const models = Object.keys(agg.byModel)
    if (!models.length) return

    const tokenCost = round6(models.reduce((a, k) => a + (Number(agg.byModel[k].cost) || 0), 0))
    const hasWorkbuddy = models.some((k) => agg.byModel[k].platform === 'workbuddy')
    const hasAliyun = models.some((k) => agg.byModel[k].platform === 'aliyun')

    // WorkBuddy 本轮：**优先用上游报价**（v0.8.0）。
    // 余额差法有固有缺陷：跨轮间隔超过 staleMs 会判 baseline-stale 而不报数
    // （实测 2026-12-14：用户单轮 59.13 积分，插件判 baseline-stale 后 spent=null，
    //  导致超阈值告警永不触发）。上游 workbuddy-connect 在同一条 assistant/message
    //  事件里给了准确的结算金额，用它取代差值推算。
    // 余额差仅在「上游没报价」时兜底，并在 reason 里标明来源。
    let wb = { ok: false, spent: null, reason: 'not-applicable', source: null }
    if (hasWorkbuddy) {
      let diffWb = null
      try { diffWb = await credits.settleTurn() } catch (e) {
        diffWb = { ok: false, spent: null, reason: e && e.message ? e.message : 'settle-failed' }
      }
      const upstream = agg.credited
      if (typeof upstream === 'number' && Number.isFinite(upstream)) {
        // 上游有报价：以它为准。余额差仍保留在 before/after 里供参考。
        wb = {
          ok: true,
          spent: upstream,
          before: diffWb ? diffWb.before : null,
          after: diffWb ? diffWb.after : null,
          reason: 'upstream',
          source: 'upstream',
          diffSpent: diffWb ? diffWb.spent : null,
          diffReason: diffWb ? diffWb.reason : null,
        }
      } else {
        // 上游没报价（例如非 WorkBuddy 通道 / 老版本插件）：退回余额差
        wb = { ...diffWb, source: diffWb && diffWb.spent != null ? 'balance-diff' : null }
      }
    }

        // 阿里云不做 token 计价，也不估算余额。
    // 实测结论（2026-10-19）：按 token×峰谷价算出 0.09826 元，
    // 而阿里云同区间实际扣减 2.611903 元，差 26.6 倍 —— 阿里云账务层
    // 不是按 token 线性计费（请求级/分段级出账，且含附加功能费）。
    // 因此阿里云只累计 token 用量作参考，余额完全依赖 CSV 校准。
    let aliyunTokens = 0
    for (const k of models) {
      if (agg.byModel[k].platform === 'aliyun') aliyunTokens += Number(agg.byModel[k].tokens) || 0
    }

    const record = {
      at: Date.now(),
      session: String(sessionId).slice(0, 12),
      turn: agg.turn,
      tokens: agg.tokens,
      models: models.map((k) => ({
        platform: agg.byModel[k].platform,
        model: agg.byModel[k].model,
        provider: agg.byModel[k].provider,
        tokens: agg.byModel[k].input + agg.byModel[k].cacheRead + agg.byModel[k].output,
        input: agg.byModel[k].input,
        cacheRead: agg.byModel[k].cacheRead,
        output: agg.byModel[k].output,
        peak: agg.byModel[k].peak === undefined ? null : agg.byModel[k].peak,
        cost: agg.byModel[k].billable ? agg.byModel[k].cost : null,
      })),
      costTokenBased: tokenCost,
      workbuddy: hasWorkbuddy
        ? {
            spent: wb.spent,
            before: wb.before,
            after: wb.after,
            reason: wb.reason,
            source: wb.source || null,
            // 余额差法的结果保留下来，便于对照「上游报价 vs 差值」差多少
            diffSpent: wb.diffSpent === undefined ? null : wb.diffSpent,
            diffReason: wb.diffReason === undefined ? null : wb.diffReason,
          }
        : null,
      aliyun: hasAliyun ? { note: 'token-only，不做金额估算' } : null,
    }

    state.turns.push(record)
    // 只保留最近 2000 轮，避免状态文件无限增长
    if (state.turns.length > 2000) state.turns = state.turns.slice(-2000)

    // 累计
    const t = state.totals
    t.turns = (Number(t.turns) || 0) + 1
    t.costTokenBased = round6((Number(t.costTokenBased) || 0) + tokenCost)
    if (hasWorkbuddy && Number.isFinite(wb.spent)) {
      t.workbuddyCredits = (Number(t.workbuddyCredits) || 0) + wb.spent
    }
    writeState(state)
    log('turn settled: tokens=' + agg.tokens + ' tokenCost=' + tokenCost +
      (hasWorkbuddy ? ' wbSpent=' + (wb.spent === null ? 'n/a(' + wb.reason + ')' : wb.spent) : '') +
      (hasAliyun ? ' aliyunTokens=' + aliyunTokens : ''))

    // 单轮阈值告警入队（v0.8.5）：以结算好的 spent 为准。
    // 阈值 0 = 关闭该项。
    try {
      const _cfg = (state && state.alertCfg) || {}
      const _t1 = Number(_cfg.turnCredits) || 0
      if (_t1 > 0 && hasWorkbuddy && typeof wb.spent === 'number' && wb.spent > _t1) {
        enqueueAlert(sessionId, agg.turn, wb.spent, _t1, 'turn')
      }
    } catch { /* 告警失败不影响记账 */ }

    // 会话完成提示音（v0.9.9）：只给**有真实消耗**的会话响。
    // 零消耗 / 未入账的后台会话和子任务不参与计时，也不重置静默窗口；
    // 静默 15s 后才合并入队一声，避免「时不时响」。
    if (hasWorkbuddy && typeof wb.spent === 'number' && wb.spent > 0) {
      scheduleChime(sessionId)
    }

    // 扣减延迟复查：WorkBuddy 积分要几秒才入账，立即采样常读到 0。
    // 这里隔 8 秒再算一次，用「本轮开始前的余额」作基准回写该轮记录。
    // 延迟复查只在「退回余额差且为 0」时需要（v0.8.0）。
    // 上游报价（reason='upstream'）已经是确定的结算值，不必再等入账；
    // 走进去反而会用余额差覆盖掉准确值。
    // zero-pending 来自 credits.settleTurn 的「diff=0 但可能还没扣」判断，
    // 只在没有上游报价时才会出现。
    if (hasWorkbuddy && wb && wb.reason === 'zero-pending' && typeof wb.before === 'number') {
      scheduleConfirm(record, wb.before)
    }
  }

  /**
   * 延迟复查一轮的 WorkBuddy 消耗并回写。
   *
   * 为什么需要：WorkBuddy 积分扣减有延迟（实测 3 秒内才入账），
   * 轮次刚结束时采样读到的是「还没扣」的余额，diff=0 会被误判为免费。
   *
   * 回写时同时修正 totals，避免单轮和累计对不上。
   */
  function scheduleConfirm(record, before) {
    // 扣减入账实测 3 秒内；8 秒是保守值。复查失败自动重试（指数退避），
    // 直到拿到非零消耗或重试次数用尽——「结算中」不能无限挂着。
    const delay = 4000
    const maxRetries = 4
    let retries = 0
    // 退避复查计时器集合（插件卸载时可清理）
    const timers = []
    function attempt() {
      Promise.resolve()
        .then(() => credits.confirmTurn(before))
        .then((r) => {
          if (!r || !r.ok || !Number.isFinite(r.spent)) {
            if (++retries < maxRetries) { const t = setTimeout(attempt, delay * (retries + 1)); timers.push(t); try { t.unref && t.unref() } catch {} }
            return
          }
          if (r.spent <= 0) {
            // 复查仍为 0：保持 zero-pending 并继续慢速复查（积分可能隔轮才扣），
            // 不急着定「免费」——挂件对此显示「—」并提示未入账
            if (++retries < 12) {
              if (record.workbuddy) record.workbuddy.reason = 'zero-pending'
              writeState(state)
              const t = setTimeout(attempt, 15000)
              timers.push(t); try { t.unref && t.unref() } catch {}
            } else {
              if (record.workbuddy) record.workbuddy.reason = 'unconfirmed'
              writeState(state)
            }
            return
          }
          // 真实消耗到手：回写单轮与累计
          if (record.workbuddy) {
            record.workbuddy.spent = r.spent
            record.workbuddy.after = r.after
            record.workbuddy.reason = 'confirmed-late'
          } else {
            record.workbuddy = { spent: r.spent, before, after: r.after, reason: 'confirmed-late' }
          }
          const t2 = state.totals
          t2.workbuddyCredits = round6((Number(t2.workbuddyCredits) || 0) + r.spent)
          writeState(state)
          log('turn #' + record.turn + ' workbuddy spent confirmed: ' + r.spent + ' (延迟入账)')
        })
        .catch((e) => warn('confirm turn failed: ' + (e && e.message ? e.message : 'unknown')))
    }
    const timer = setTimeout(attempt, delay)
    timers.push(timer); try { timer.unref && timer.unref() } catch {}
    // 不阻止进程退出
    try { if (timer && typeof timer.unref === 'function') timer.unref() } catch { /* 忽略 */ }
  }

  // ---------- DeepSeek 官方余额（真钱） ----------
  /**
   * 官方余额经 deepseekAccount 服务读取，是三者中唯一的「真钱」数据。
   *
   * 契约来自 dsh-whale-widget 的实测用法（它已在生产环境读这个接口）：
   *   client metadata = { version, locale, timezoneOffsetSeconds }
   *   返回 { status: 'ready', value: [...充值钱包], bonusWallets: [...赠金钱包] }
   *   **钱包要两边一起看**：新用户/没充过值的账号常常只有赠金。
   *
   * 注意：必须用 ctx.get('deepseekAccount') 读可选服务，
   * 绝不能写进 inject —— 老宿主没这个服务时，进 inject 会让插件永远不 apply。
   * 失败一律返回 null 并记原因，不影响主流程。
   */
  let cachedDeepseekBalance = { available: null, at: null, error: 'not-fetched-yet' }
  let balanceFetchedAt = 0
  let balanceInFlight = null

  /** 数值化：非有限数返回 null（0 是合法余额，不能当缺失） */
  function numOrNull(v) {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }

  /**
   * deepseekAccount 是可选服务，必须在一个能看到它的注入作用域里取。
   * 把 ctx.get('deepseekAccount') 直接放在 apply 顶层会拿到 undefined——
   * 因为 ctx.get 只返回**当前作用域内可见**的服务。
   * 所以这里由 accountScopeCtx 持有注入作用域里的 ctx，取不到再退回顶层 ctx。
   */
  let accountScopeCtx = null
  /** 诊断：记录注入作用域是否进入、取服务的结果 */
  let accountScopeDiag = 'not-injected'

  /** 等待注入作用域就绪，最多等 timeoutMs（默认 2500ms） */
  function waitForAccountScope(timeoutMs) {
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 2500
    if (accountScopeCtx) return Promise.resolve(true)
    return new Promise((resolve) => {
      const t0 = Date.now()
      const tick = () => {
        if (accountScopeCtx) { resolve(true); return }
        if (Date.now() - t0 >= limit) { resolve(false); return }
        setTimeout(tick, 100)
      }
      tick()
    })
  }

  async function refreshDeepseekBalance(force) {
    const now = Date.now()
    if (!force && cachedDeepseekBalance.at && now - balanceFetchedAt < 60000) return cachedDeepseekBalance
    if (balanceInFlight) return balanceInFlight
    balanceInFlight = (async () => {
      // 重启后注入作用域需要几秒才进入；这里先等一会儿再取服务，
      // 否则第一次请求会误报 service-unavailable。
      await waitForAccountScope(2500)
      let err = null
      try {
        let svc = null
        const probes = []
        for (const [tag, c] of [['scope', accountScopeCtx], ['root', ctx]]) {
          if (!c || typeof c.get !== 'function') { probes.push(tag + ':no-get'); continue }
          try {
            const s = c.get('deepseekAccount')
            probes.push(tag + ':' + (s ? (typeof s.getBalance === 'function' ? 'ok' : 'no-method') : 'undefined'))
            if (s && typeof s.getBalance === 'function') { svc = s; break }
          } catch (e) { probes.push(tag + ':throw(' + (e && e.message) + ')') }
        }
        accountScopeDiag = probes.join(',')
        if (!svc) {
          cachedDeepseekBalance = { available: null, at: null, error: 'service-unavailable [' + accountScopeDiag + ']' }
          return cachedDeepseekBalance
        }
        const res = await svc.getBalance({
          version: String(process.env.DSH_CLIENT_VERSION || process.env.DSH_VERSION || '') || 'unknown',
          locale: String(process.env.DSH_LOCALE || '') || 'zh_CN',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        })
        if (!res) {
          cachedDeepseekBalance = { available: null, at: null, error: 'signed-out' }
          return cachedDeepseekBalance
        }
        if (res.status !== 'ready') {
          cachedDeepseekBalance = { available: null, at: null, error: 'not-ready:' + String(res.status || 'unknown') }
          return cachedDeepseekBalance
        }
        const normWallets = (Array.isArray(res.value) ? res.value : []).filter((w) => w && numOrNull(w.balance) !== null)
        const bonusWallets = (Array.isArray(res.bonusWallets) ? res.bonusWallets : []).filter((w) => w && numOrNull(w.balance) !== null)
        const all = normWallets.concat(bonusWallets)
        if (all.length === 0) {
          cachedDeepseekBalance = { available: null, at: null, error: 'no-wallet-data' }
          return cachedDeepseekBalance
        }
        const sum = (list) => list.reduce((a, w) => a + (numOrNull(w.balance) || 0), 0)
        const currency = (all.find((w) => String(w.currency || '').toUpperCase() === 'CNY') || all[0]).currency || 'CNY'
        cachedDeepseekBalance = {
          available: round6(sum(normWallets) + sum(bonusWallets)),
          recharged: round6(sum(normWallets)),
          bonus: round6(sum(bonusWallets)),
          currency: String(currency),
          at: new Date().toISOString(),
          error: null,
        }
      } catch (e) {
        err = e && e.message ? String(e.message).slice(0, 200) : 'fetch-failed'
      } finally {
        balanceFetchedAt = Date.now()
        balanceInFlight = null
      }
      if (err) cachedDeepseekBalance = { available: null, at: null, error: err }
      return cachedDeepseekBalance
    })()
    return balanceInFlight
  }

  // ---------- 阿里云余额视图 ----------
  /**
   * 阿里云抵用券余额。
   *
   * **只认 CSV 校准值**，不做 token 估算扣减。
   * 实测依据（2026-10-19）：token×峰谷价算出 0.09826 元，同区间阿里云实际
   * 扣减 2.611903 元，差 26.6 倍 —— 阿里云按请求级/分段级出账，且含附加
   * 功能费，token 单价完全推不出真实扣减。
   * 想刷新余额就重新导一次 CSV 校准，见 /cost-tracker/aliyun/calibrate。
   */
  function aliyunView() {
    const a = state.aliyun || {}
    const balance = Number.isFinite(Number(a.balance)) ? Number(a.balance) : null
    return {
      calibratedBalance: balance,
      calibratedAt: a.balanceAt || null,
      source: a.source || 'manual',
      note: '余额来自 CSV 校准，不做 token 估算；刷新请重新导出代金券流水校准',
    }
  }

  // ---------- 路由 ----------
  const JSON_HEADERS = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }
  function sendJson(res, code, obj) {
    try {
      res.writeHead(code, JSON_HEADERS)
      res.end(JSON.stringify(obj))
    } catch { /* 连接已断时忽略 */ }
  }

  function registerRoute(p, handler) {
    const ws = webServerRef
    if (!ws || typeof ws.register !== 'function') return
    disposers.push(ctx.effect(() => {
      const dispose = ws.register({ kind: 'exact', path: p, handler })
      return () => { try { dispose && dispose() } catch { /* 忽略 */ } }
    }))
  }

  /** 汇总视图：供前端读取 */
  function summaryView() {
    const turns = state.turns || []
    const byPlatform = {}
    for (const r of turns) {
      for (const m of r.models || []) {
        const p = m.platform || 'unknown'
        const s = byPlatform[p] || (byPlatform[p] = { turns: 0, tokens: 0, cost: 0, credits: 0 })
        s.turns++
        s.tokens += Number(m.tokens) || 0
        if (m.cost !== null && m.cost !== undefined) {
          s.cost = round6(s.cost + (Number(m.cost) || 0))
        }
        if (p === 'workbuddy' && r.workbuddy && Number.isFinite(r.workbuddy.spent)) {
          s.credits += Number(r.workbuddy.spent) || 0
        }
      }
    }
    const last = turns.length ? turns[turns.length - 1] : null
    const health = credits.health()
    const snap = credits.snapshot()
    return {
      ok: true,
      version: 2,
      totals: state.totals || {},
      byPlatform,
      lastTurn: last,
      aliyun: aliyunView(),
      deepseekBalance: cachedDeepseekBalance,
      workbuddy: {
        health: health.level,
        reason: health.reason,
        expiresAtMs: health.expiresAtMs || null,
        leftMs: health.leftMs || null,
        account: maskAccount(snap && snap.account),
        credits: snap ? snap.total : null,
      },
      // 前置插件状态：缺 WorkBuddy 连接插件时，前端据此给出安装指引
      // 而不是把「没数据」显示成「没登录/没用量」。
      dependency: providerDep,
      recentTurns: turns.slice(-20),
    }
  }

  /**
   * 注册全部 HTTP 路由。
   * 必须在 ctx.inject(['webServer']) 的作用域里调用——ctx.webServer
   * 只在注入作用域内可用，直接访问顶层 ctx 会抛
   * "cannot get property webServer without inject"。
   */
  function registerAllRoutes() {
    registerRoute('/cost-tracker/summary', (req, res) => sendJson(res, 200, summaryView()))

    registerRoute('/cost-tracker/turn', (req, res) => {
      const turns = state.turns || []
      sendJson(res, 200, { ok: true, turn: turns.length ? turns[turns.length - 1] : null })
    })

    registerRoute('/cost-tracker/health', async (req, res) => {
      // 顺带刷新一次 WorkBuddy 采样，便于前端拿到最新健康状态
      try { await credits.refresh() } catch { /* 采样失败也照常返回现有信息 */ }
      const h = credits.health()
      const snap = credits.snapshot()
      sendJson(res, 200, {
        ok: true,
        level: h.level,
        reason: h.reason,
        expiresAtMs: h.expiresAtMs || null,
        leftMs: h.leftMs || null,
        account: maskAccount(snap && snap.account),
        sampleError: credits.lastError,
        dependency: await probeProviderDep(),
      })
    })

    /**
     * 前置插件状态：本插件的 WorkBuddy 功能依赖 WorkBuddy 连接插件
     * （dsh-connect-workbuddy 或旧版 dsh-workbuddy-connect）。
     * DSH 没有声明式插件依赖机制，只能运行时探测；缺插件时前端
     * 显示安装指引，而不是把「无数据」误显示成「未登录/无用量」。
     * ?force=1 可绕过 60 秒缓存（用户装完插件后手动刷新用）。
     */
    registerRoute('/cost-tracker/dependency', async (req, res) => {
      const url = String(req.url || '')
      const force = url.indexOf('force=1') !== -1
      sendJson(res, 200, { ok: true, dependency: await probeProviderDep(force) })
    })

    /**
     * 等待用户操作的状态（审批 / 结构化提问）。
     *
     * Agent 停下来等审批或等回答时会静默阻塞，用户不在电脑前就不知道
     * 流程卡住了。前端轮询这个接口，发现 `seq` 增加就响一声提示音 +
     * 弹常驻气泡（带「去处理」按钮）。
     *
     * `seq` 是单调递增的计数器，前端只需记住上次看到的值——
     * 比时间戳可靠（同一毫秒内多次请求也不会漏）。
     */
    registerRoute('/cost-tracker/pending', (req, res) => {
      const now = Date.now()
      const cur = pendingGate.current(now)
      sendJson(res, 200, {
        ok: true,
        pending: cur,
        // 便于前端判断「有新等待」：比对自己的 lastSeq
        seq: pendingGate.seq,
      })
    })

    /** 阿里云抵用券余额视图 */
    registerRoute('/cost-tracker/aliyun', (req, res) => {
      sendJson(res, 200, { ok: true, aliyun: aliyunView() })
    })

    /**
     * 每轮消耗明细，按时间倒序。
     * 用于排查「积分/真钱掉得比预期快」时定位是哪一轮、哪个模型吃掉的。
     *
     * query: ?limit=50&platform=workbuddy
     */
    registerRoute('/cost-tracker/turns', (req, res) => {
      let limit = 50
      let platformFilter = ''
      try {
        const qs = typeof req.url === 'string' && req.url.indexOf('?') !== -1
          ? new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1))
          : new URLSearchParams()
        const l = Number(qs.get('limit'))
        if (Number.isFinite(l) && l > 0) limit = Math.min(l, 500)
        platformFilter = String(qs.get('platform') || '')
      } catch { /* 参数异常用默认值 */ }

      let list = (state.turns || []).slice()
      if (platformFilter) {
        list = list.filter((r) => (r.models || []).some((m) => m.platform === platformFilter))
      }
      list = list.slice(-limit).reverse()

      sendJson(res, 200, {
        ok: true,
        count: list.length,
        turns: list.map((r) => ({
          turn: r.turn,
          at: r.at,
          tokens: r.tokens,
          costTokenBased: r.costTokenBased,
          workbuddyCredits: r.workbuddy ? r.workbuddy.spent : null,
          models: (r.models || []).map((m) => ({
            platform: m.platform,
            model: m.model,
            tokens: m.tokens,
            cost: m.cost,
          })),
        })),
      })
    })

    /**
     * 按模型聚合的累计消耗。
     *
     * 给前端悬停说明用：在模型名旁显示「你已用：N 轮 · X 积分」。
     * 这是选模型时最直接的依据——倍率再低，用得多的模型总消耗也可能更高。
     *
     * 输出：{ ok, models: { [modelId]: { turns, tokens, credits, cost } } }
     * 阿里云不计入 credits（token 推算不可信），只累计 cost。
     */
    registerRoute('/cost-tracker/usage', async (req, res) => {
      const turns = Array.isArray(state.turns) ? state.turns : []
      const byModel = {}
      for (const t of turns) {
        if (!t || !Array.isArray(t.models)) continue
        // 一轮里同一模型可能多段，按轮计次（不重复计）
        const seen = {}
        for (const m of t.models) {
          if (!m || !m.model) continue
          const id = String(m.model)
          if (seen[id]) continue
          seen[id] = true
          const agg = byModel[id] || (byModel[id] = { turns: 0, tokens: 0, credits: 0, cost: 0 })
          agg.turns += 1
          agg.tokens += Number(t.tokens) || 0
          if (t.workbuddy && typeof t.workbuddy.spent === 'number') {
            agg.credits += t.workbuddy.spent
          }
          agg.cost += Number(t.costTokenBased) || 0
        }
      }
      const out = {}
      for (const k of Object.keys(byModel)) {
        const a = byModel[k]
        out[k] = {
          turns: a.turns,
          tokens: Math.round(a.tokens),
          credits: round6(a.credits),
          cost: round6(a.cost),
        }
      }
      sendJson(res, 200, { ok: true, at: Date.now(), models: out })
    })

    /** DeepSeek 官方余额（真钱），force=1 时跳过缓存 */
    registerRoute('/cost-tracker/deepseek-balance', async (req, res) => {
      const force = typeof req.url === 'string' && req.url.indexOf('force=1') !== -1
      const b = await refreshDeepseekBalance(force)
      // 附带诊断：注入作用域状态，便于排查取不到服务的情况
      sendJson(res, 200, { ok: true, deepseekBalance: b, scope: accountScopeDiag })
    })

    /**
     * 分时段省钱推荐。
     * 返回当前时段的峰谷状态，以及「短对话 / 长文」两个场景各 3 个推荐。
     */
    registerRoute('/cost-tracker/recommend', async (req, res) => {
      try { await credits.refresh() } catch { /* 用缓存 */ }
      const snap = credits.snapshot()
      const models = snap ? snap.models : []
      const result = recommendByTime(models, {
        timeMs: Date.now(),
        limit: 3,
        limits: limitsByModel,
        freeExhausted: freeExhaustedIds(),
        // 实测均积分：比倍率准确得多（倍率是每 token 单价，
        // 真实花费 = 倍率 × token 量，而 Agent 每轮 token 量差异极大）
        avgCost: avgCostByModel(),
        // 通用化：峰谷/额度/常用清单可由 patch config 覆盖
        peakModels: USER_CFG.peakModels || undefined,
        quotaModels: USER_CFG.quotaModels || undefined,
        preferred: USER_CFG.preferred || undefined,
        heavyModels: USER_CFG.heavyModels || undefined,
      })

      // 附上限流状态，前端可提示「该换模型了」
      const now = Date.now()
      const limited = []
      for (const id of Object.keys(limitsByModel || {})) {
        const st = limitsByModel[id]
        if (st && typeof st.rateLimitedUntil === 'number' && st.rateLimitedUntil > now) {
          limited.push({ id, until: st.rateLimitedUntil, leftMs: st.rateLimitedUntil - now })
        }
      }
      result.limited = limited

      // ===== 主动省钱提示 =====
      // 判断「当前正在用的模型」是否该换，而不是只给一个候选列表。
      // 依据：限流状态 > 是否已非最优 > 时段切换。
      result.advice = buildAdvice(result, models)

      sendJson(res, 200, result)
    })

    /**
     * 阿里云 CSV 校准。
     * POST body: { csv: "<原文>" } 或 { path: "<本地 CSV 路径>" }
     */
    registerRoute('/cost-tracker/aliyun/calibrate', async (req, res) => {
      let text = ''
      try {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const raw = Buffer.concat(chunks).toString('utf8')
        const body = raw.trim() === '' ? {} : JSON.parse(raw)
        if (typeof body.csv === 'string' && body.csv.trim() !== '') {
          text = body.csv
        } else if (typeof body.path === 'string' && body.path.trim() !== '') {
          // 只允许读用户显式指定的单个文件
          text = fs.readFileSync(body.path.trim(), 'utf8')
        } else {
          sendJson(res, 400, { ok: false, reason: 'need csv or path' })
          return
        }
      } catch (e) {
        sendJson(res, 400, { ok: false, reason: e && e.message ? String(e.message) : 'bad-request' })
        return
      }

      const r = calibrateFromCsv(text, { balance: state.aliyun.balance })
      if (!r.ok) {
        sendJson(res, 400, { ok: false, reason: r.reason })
        return
      }
      state.aliyun = {
        ...state.aliyun,
        balance: r.balance,
        balanceAt: r.at,
        calibratedAtMs: r.atMs,
        source: 'csv',
      }
      writeState(state)
      sendJson(res, 200, {
        ok: true,
        balance: r.balance,
        at: r.at,
        rows: r.rows,
        products: r.products,
        spentSincePreviousCalibration: r.spentSince,
      })
    })

    /** WorkBuddy 模型排序 + 徽章（免费状态实时读 status 接口） */
    /**
     * 全平台模型清单：WorkBuddy + 阿里云 + DeepSeek 官方。
     *
     * 用户要求「把其他 API 的也弄进去，包括阿里云的、deepseek 官方的，
     * 然后在分类里面，把没用的模型整理起来不展开显示」。
     *
     * 数据来源：
     * - 阿里云 / DeepSeek 官方：宿主 llm 服务（listProviders + listModels）
     * - WorkBuddy：走它的 /status 路由（与积分追踪同源，见 credits）
     *
     * 每条模型都带上用过的统计（turns / tokens / cost），前端据此把
     * 「没用过」的收进折叠区——用户不想看到一屏用不上的模型。
     */
    /**
     * 最近一次请求失败的完整诊断信息。
     *
     * 用途：上游报 400 / 429 时，插件只往外抛一段给人看的 message，
     * 真正的 code 与响应体在包装过程中就丢了。没有它只能靠猜，
     * 而猜错的代价是用户反复试错。这里把抓到的原始 error 原样吐出来。
     */
    registerRoute('/cost-tracker/last-failure', (req, res) => {
      sendJson(res, 200, { ok: true, failure: state.lastFailure || null })
    })

    registerRoute('/cost-tracker/models', async (req, res) => {
      try { await credits.refresh() } catch { /* 采样失败用缓存 */ }
      const snap = credits.snapshot()
      const models = snap ? snap.models : []
      sendJson(res, 200, {
        ok: true,
        ranked: rankWorkbuddyModels(models),
        badges: Object.fromEntries(
          models
            .filter((m) => m && m.id)
            .map((m) => [String(m.id), badgeOf(m)]),
        ),
        globalPriority: GLOBAL_PRIORITY,
        // 模型官方信息（限时活动/免费时段）：内置公告 + 用户/AI 覆盖
        modelNotes: effectiveModelNotes(state),
        // 同一份数据以 promoDesc 之名下发给 client 半身：模型列表悬停直接显示公告
        promoDesc: effectiveModelNotes(state),
        // 客户端设置面板的模型下拉清单：id + 当前显示名（来自上游 catalog）
        modelCatalog: models
          .filter((m) => m && m.id)
          .map((m) => ({ id: String(m.id), name: String(m.name || m.id) })),
        // 通用化：把用户配置的档位透传给 client 半身（空则前端用内置兜底）
        tiers: clientConfig.tiers || null,
        quotaModels: clientConfig.quotaModels || null,
        heavyModels: clientConfig.heavyModels || null,
      })
    })

    /**
     * 保存某个模型的官方信息（限时活动/免费时段）。
     *
     * 设置面板的「模型信息」编辑器走这里；用户把官方公告贴给 AI 后，
     * AI 也通过同一路由写入，保证面板与 AI 看到的是同一份数据。
     *
     * body: { id: "hy3", note: "限时免费：…" } 或 { notes: { hy3: "…" } }
     */
    registerRoute('/cost-tracker/model-notes', async (req, res) => {
      try {
        let raw = ''
        try {
          const chunks = []
          await new Promise((resolve) => {
            req.on('data', (c) => chunks.push(c))
            req.on('end', resolve)
            req.on('error', resolve)
          })
          raw = Buffer.concat(chunks).toString('utf8')
        } catch { /* 空 body */ }

        let body = {}
        try { body = raw.trim() === '' ? {} : JSON.parse(raw) } catch { body = {} }
        if (!body || typeof body !== 'object') {
          sendJson(res, 400, { ok: false, error: 'invalid body' })
          return
        }
        if (!state.modelNotes || typeof state.modelNotes !== 'object') state.modelNotes = {}
        const incoming = {}
        if (typeof body.id === 'string' && typeof body.note === 'string') {
          incoming[body.id] = body.note
        }
        if (body.notes && typeof body.notes === 'object' && !Array.isArray(body.notes)) {
          for (const k of Object.keys(body.notes)) {
            if (typeof body.notes[k] === 'string') incoming[String(k)] = body.notes[k]
          }
        }
        const changed = []
        for (const k of Object.keys(incoming)) {
          // 空串 = 显式清空（不再显示内置公告），保留空串而不是删除
          state.modelNotes[k] = String(incoming[k]).trim()
          changed.push(k)
        }
        if (!changed.length) {
          sendJson(res, 400, { ok: false, error: 'nothing to update' })
          return
        }
        writeState(state)
        sendJson(res, 200, {
          ok: true,
          changed,
          modelNotes: effectiveModelNotes(state),
        })
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : 'save failed' })
      }
    })

    /**
     * 模型额度与限制状态。
     * 给前端详情浮层用：积分倍率、上下文上限、限流解除时间、上下文溢出记录。
     */
    registerRoute('/cost-tracker/model-limits', async (req, res) => {
      try { await credits.refresh() } catch { /* 用缓存 */ }
      const snap = credits.snapshot()
      const models = snap ? snap.models : []
      const now = Date.now()
      const list = models.filter((m) => m && m.id).map((m) => {
        const st = limitsByModel[m.id] || {}
        const limited = typeof st.rateLimitedUntil === 'number' && st.rateLimitedUntil > now
        const active = limitEntryActive(st)
        return {
          id: m.id,
          name: m.name,
          credits: m.credits || '',
          free: m.free === true,
          badges: m.badges || [],
          contextWindow: m.contextWindow || null,
          declaredEfforts: m.declaredEfforts || [],
          defaultEffort: m.defaultEffort || '',
          rateNote: m.free === true
            ? '免费模型，不消耗积分'
            : '倍率为 WorkBuddy 上游当前值；部分模型按自身时段或促销浮动',
          rateLimited: limited,
          rateLimitedUntil: limited ? st.rateLimitedUntil : null,
          rateLimitedApprox: limited ? st.rateLimitedApprox === true : false,
          // 额度用尽标记（免费模型 429）：即使 rateLimitedUntil 已过期也保留，
          // 因为「每日赠额用尽」要到次日才重置，不是 1 小时。
          // active=false 表示这条已失效（手动标记过期），前端不得据此报警。
          quotaExhaustedAt: active && typeof st.quotaExhaustedAt === 'number' ? st.quotaExhaustedAt : null,
          // 积分/余额不足（402 hard_credit）：钱的问题，要充值或换模型。
          creditExhaustedAt: active && typeof st.creditExhaustedAt === 'number' ? st.creditExhaustedAt : null,
          // 来源区分：manual=true 是用户手标的（可能是误判），
          // 前端必须显示「（手动标记，可能不准）」而不是斩钉截铁的「已用尽」。
          manual: st.manual === true,
          manualUntil: st.manual === true
            ? (typeof st.manualUntil === 'number' ? st.manualUntil : (st.quotaExhaustedAt || 0) + MANUAL_MARK_TTL_MS)
            : null,
          contextOverflowAt: st.contextOverflowAt || null,
          note: st.note || '',
        }
      })
      sendJson(res, 200, { ok: true, at: now, models: list })
    })

    /**
     * 手动标记模型的可用状态。
     *
     * 为什么需要：WorkBuddy 的 status 接口**不返回**额度/限流状态，
     * 只有真的触发 429 时 DSH 才能感知到。如果用户已经知道某个模型
     * 用尽（比如在 WorkBuddy 客户端看到的），需要能手动标记。
     *
     * POST body:
     *   { model: 'hy3', state: 'exhausted', hours: 12 }  标记额度用尽，12 小时后自动解除
     *   { model: 'hy3', state: 'exhausted', kind: 'credit' }  标记积分/余额不足（不自动解除）
     *   { model: 'hy3', state: 'clear' }                 清除标记
     */
    registerRoute('/cost-tracker/model-state', async (req, res) => {
      let body = ''
      try {
        const chunks = []
        await new Promise((resolve) => {
          req.on('data', (c) => chunks.push(c))
          req.on('end', resolve)
          req.on('error', resolve)
        })
        body = Buffer.concat(chunks).toString('utf8')
      } catch { /* 空 body */ }

      let payload = {}
      try { payload = JSON.parse(body || '{}') } catch { payload = {} }

      const model = String(payload.model || '').trim()
      const state = String(payload.state || '').trim()
      if (!model) { sendJson(res, 400, { ok: false, reason: 'model required' }); return }

      const entry = limitsByModel[model] || (limitsByModel[model] = { id: model })
      const now = Date.now()

      if (state === 'exhausted') {
        const isCredit = String(payload.kind || '') === 'credit'
        const hours = Number(payload.hours)
        const h = Number.isFinite(hours) && hours > 0 ? hours : 12
        entry.quotaExhaustedAt = now
        entry.rateLimitedAt = now
        entry.manual = true
        // 手动标记一律 24 小时硬过期：WorkBuddy 的 status 接口不返回额度状态，
        // 手标本质是猜测，猜错必须能自动失效（10/20 的三个误标就是这样
        // 把两个明明能用的模型永久标成"额度尽"的）。
        entry.manualUntil = now + MANUAL_MARK_TTL_MS
        entry.rateLimitedUntil = now + h * 3600 * 1000
        entry.rateLimitedApprox = true
        if (isCredit) {
          // 积分不足：钱的问题不会自己好，不设自动解除时间
          entry.creditExhaustedAt = now
          entry.note = '手动标记：积分/余额不足'
        } else {
          entry.note = '手动标记：额度已用尽'
        }
        log('manual mark exhausted: ' + model + ' for ' + h + 'h kind=' + (isCredit ? 'credit' : 'quota'))
        persistLimits()
      } else if (state === 'clear') {
        delete entry.quotaExhaustedAt
        delete entry.creditExhaustedAt
        delete entry.rateLimitedAt
        delete entry.rateLimitedUntil
        delete entry.rateLimitedApprox
        delete entry.manual
        entry.note = ''
        log('manual clear: ' + model)
        persistLimits()
      } else {
        sendJson(res, 400, { ok: false, reason: 'state must be exhausted or clear' })
        return
      }

      sendJson(res, 200, { ok: true, model, state, entry })
    })

    /**
     * 本次会话花费。
     *
     * 按 `session` 字段（sessionId 前 12 位）聚合最近记录。
     * `?session=` 不传时取「最近一轮所属的会话」——即当前正在用的会话。
     *
     * 三平台口径不同，返回值里分开列：
     *   - deepseek：token × 官方峰谷单价，**准确**（实测与账单吻合）
     *   - workbuddy：积分余额差，**准确**（但不是钱）
     *   - aliyun：token 数**仅供参考**，不给金额（实测偏差 26.6 倍，见 README）
     */
    registerRoute('/cost-tracker/session', async (req, res) => {
      const url = String(req.url || '')
      const m = url.match(/[?&]session=([^&]+)/)
      const wanted = m ? decodeURIComponent(m[1]) : null

      const turns = Array.isArray(state.turns) ? state.turns : []
      // 不指定就取最近一轮的会话
      const sid = wanted || (turns.length ? turns[turns.length - 1].session : null)

      if (!sid) {
        sendJson(res, 200, { ok: true, session: null, turns: 0, note: '暂无会话记录' })
        return
      }

      const mine = turns.filter((t) => t && t.session === sid)
      let cost = 0
      let credits = 0
      let aliyunTokens = 0
      let tokens = 0
      const byModel = {}
      for (const t of mine) {
        cost += Number(t.costTokenBased) || 0
        tokens += Number(t.tokens) || 0
        const wb = t.workbuddy
        if (wb && typeof wb.spent === 'number') credits += wb.spent
        for (const mm of t.models || []) {
          if (!mm) continue
          if (mm.platform === 'aliyun') aliyunTokens += Number(mm.tokens) || 0
          const key = (mm.platform || '?') + '/' + (mm.model || '?')
          if (!byModel[key]) byModel[key] = { platform: mm.platform, model: mm.model, tokens: 0, cost: 0, count: 0 }
          byModel[key].tokens += Number(mm.tokens) || 0
          byModel[key].cost += Number(mm.cost) || 0
          byModel[key].count += 1
        }
      }

      sendJson(res, 200, {
        ok: true,
        session: sid,
        turns: mine.length,
        tokens: tokens,
        costTokenBased: round6(cost),
        workbuddyCredits: round6(credits),
        aliyunTokens: aliyunTokens,
        startedAt: mine.length ? mine[0].at : null,
        lastAt: mine.length ? mine[mine.length - 1].at : null,
        models: Object.keys(byModel).map((k) => byModel[k]).sort((a, b) => b.cost - a.cost),
        note: 'aliyun 只统计 token，不给金额（实测偏差 26.6 倍）',
      })
    })

    /**
     * 记账：单轮费用 + 当天 / 当月汇总（仿小鲸鱼 usage-records 的双档结构）。
     *
     * 口径（刻意收窄，不给就是没有）：
     *   - DeepSeek：token×峰谷单价，**准确** → 金额
     *   - WorkBuddy：积分余额差，**准确** → 积分（不是钱，单列）
     *   - 阿里云：**不统计**。token 推算偏差 26.6 倍，无 CSV 校准就没有可信金额。
     *
     * 北京时区按「自然日/自然月」聚合。
     */
    /**
     * 告警配置读写（v0.7.3 P2）。
     *
     * GET  → { ok:true, cfg:{turnCredits,dayCredits,monthCredits} }
     * POST { turnCredits?:number, dayCredits?:number, monthCredits?:number }
     *
     * 只接受有限非负数；0 表示关闭该项。其他值一律忽略（不清空原值），
     * 这样用户传错东西不会把已设好的阈值抹掉。
     */
    /** 前端弹完告警后回执，把它从待提醒队列移除（v0.8.5） */
    registerRoute('/cost-tracker/alerts/ack', async (req, res) => {
      let body = ''
      await new Promise((resolve) => {
        req.on('data', (c) => { body += c })
        req.on('end', resolve)
        req.on('error', resolve)
      })
      let ids = []
      try { ids = JSON.parse(body || '{}').ids || [] } catch { ids = [] }
      if (!Array.isArray(ids)) ids = []
      try {
        state.alertStats = state.alertStats || { enq: 0, ack: 0 }
        state.alertStats.ack += 1
      } catch { /* 忽略 */ }
      const drop = new Set(ids.map(String))
      if (Array.isArray(state.pendingAlerts)) {
        state.pendingAlerts = state.pendingAlerts.filter((a) => !a || !drop.has(String(a.id)))
        try { writeState(state) } catch { /* 忽略 */ }
      }
      sendJson(res, 200, { ok: true, left: (state.pendingAlerts || []).length })
    })

    registerRoute('/cost-tracker/alerts', async (req, res) => {
      const cur = () => {
        const c = (state && state.alertCfg) || {}
        const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d)
        return {
          turnCredits: num(c.turnCredits, 50),
          dayCredits: num(c.dayCredits, 2000),
          monthCredits: num(c.monthCredits, 20000),
        }
      }
      if (req.method === 'GET' || !req.method) {
        const _st = (state && state.alertStats) || { enq: 0, ack: 0 }
        res.end(JSON.stringify({ ok: true, cfg: cur(), stats: _st, pending: (state.pendingAlerts || []).length }))
        return
      }
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        let patch = {}
        try { patch = JSON.parse(body || '{}') || {} } catch { patch = {} }
        const next = cur()
        for (const k of ['turnCredits', 'dayCredits', 'monthCredits']) {
          if (Object.prototype.hasOwnProperty.call(patch, k)) {
            const v = Number(patch[k])
            if (Number.isFinite(v) && v >= 0) next[k] = v
          }
        }
        state.alertCfg = next
        try { writeState(state) } catch { /* 落盘失败不影响内存值 */ }
        res.end(JSON.stringify({ ok: true, cfg: next }))
      })
    })

    /**
     * 按会话归因（v0.7.3 P2）。
     *
     * 回答「这个对话一共花了多少」。用户在大项目里会开很多会话，
     * 想知道每个会话的成本，而不是只有一个总数。
     *
     * GET /cost-tracker/by-session?days=7
     *   → { ok:true, sessions:[{ session, turns, credits, tokens,
     *                            firstAt, lastAt, models:[...] }], days }
     *
     * 数据来源：state.turns 里每条都带 session 字段（前 12 位）。
     * credits 只用 workbuddy.spent 求和；没有 workbuddy 的轮次不计入积分
     * （阿里云不折算金额，见 iron T-02）。
     */
    /**
     * 会话标题解析（v0.7.4 P2-1）。
     *
     * 用户要求：「这个记录怎么没有会话的名字，能改成对应对话名字吗」。
     *
     * 两条来源，按代价从低到高：
     *   1. DSH 投影缓存的 session projcache（普通 JSON，读一次几毫秒）
     *   2. 兜底：会话日志首个含 user/message 的 zstd 帧，取第一条真人发言
     *
     * 只读，不写任何 DSH 数据。拿不到就返回空串，调用方退回 sessionId 缩写。
     * 结果缓存：标题不会变，同一会话不必重复解析。
     */
    /**
     * 免费模型可用性（v0.9.7）：自动识别全量账号 × 实时 0 倍率模型，
     * 读 workbuddy-connect 的只读凭证自己发真实探针，并校验 SSE 是否真有
     * 内容产出（content 或 reasoning_content），不只看 HTTP 200。
     * 凭证只读、绝不落盘 state、绝不返回前端。
     */
    registerRoute('/cost-tracker/free-models', async (req, res) => {
      if (req.method !== 'POST') {
        return sendJson(res, 200, { ok: true, probe: state.freeModelProbe || null })
      }
      const base = originOf()
      if (!base) return sendJson(res, 503, { ok: false, error: 'webServer origin unavailable' })
      try {
        const useRes = await fetch(base + '/plugins/dsh-connect-workbuddy/usage?region=cn&detail=fast', {
          headers: { accept: 'application/json' },
        })
        if (!useRes.ok) {
          return sendJson(res, 502, { ok: false,
            error: 'usage=' + useRes.status + '，请确认 WorkBuddy 连接插件正常' })
        }
        const useJson = await useRes.json()
        const accounts = Array.isArray(useJson.accounts) ? useJson.accounts : []
        // v1.0.7：免费模型改用 workbuddy-connect 卡片同款「限时免费」判定
        // （effectiveRate===0 且生效的限时免费徽章），不再用静态
        // creditMultiplier===0——hy3/hy4free 静态倍率 0 但没有限时免费徽章。
        // 按限免活动分组：同一活动只算一个模型，代表 id 优先最近真实对话用过的
        //（当前 hy4.1-flash；同活动的 hy4.1flashctrl / hy4flash-free 不再单列）。
        // 限额状态照常显示，不因限额过滤模型。
        const now = Date.now()
        const free = (Array.isArray(useJson.models) ? useJson.models : [])
          .filter((m) => wbIsFreeTrial(m, now))
        const recentModels = []
        for (let i = (Array.isArray(state.turns) ? state.turns.length : 0) - 1;
          i >= 0 && recentModels.length < 20; i--) {
          const t = state.turns[i]
          for (const mm of (Array.isArray(t && t.models) ? t.models : [])) {
            if (mm && mm.model && !recentModels.includes(mm.model)) recentModels.push(mm.model)
          }
        }
        const groups = new Map()
        for (const m of free) {
          // 同一限免活动下的所有别名视为同一个模型（v1.0.7）
          const badge = wbFreeBadge(m, now)
          const promoId = String((badge && badge.id) || m.id)
          const list = groups.get(promoId) || []
          list.push(m)
          groups.set(promoId, list)
        }
        const models = [...groups.values()].map((list) => {
          const hit = list.find((m) => recentModels.includes(m.id))
          return (hit || list[0]).id
        })
        if (!accounts.length) return sendJson(res, 200, { ok: true, models: [], rows: [], at: Date.now() })
        if (!models.length) return sendJson(res, 200, { ok: true, models: [], rows: [], at: Date.now(),
          note: '当前实时目录没有 0 倍率免费模型' })

        const rows = []
        for (const acc of accounts) {
          const accountId = String(acc.id || '')
          const cred = readWbCredential(accountId)
          const cells = {}
          for (const modelId of models) {
            cells[modelId] = cred
              ? await wbProbeOne(cred, acc, modelId)
              : { outcome: 'credential-rejected', message: '本机无可用凭证' }
          }
          rows.push({
            accountId,
            accountName: String(acc.accountName || ''),
            source: String(acc.source || acc.credentialOwner || ''),
            cells,
          })
        }
        const data = { ok: true, models, rows, at: Date.now() }
        state.freeModelProbe = data
        try { writeState(state) } catch { /* 忽略 */ }
        return sendJson(res, 200, data)
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: String(e && e.message || e) })
      }
    })

    /** 会话完成提示音队列（v0.9.0）：前端 poll 取走响一声 */
    registerRoute('/cost-tracker/chimes', async (req, res) => {
      sendJson(res, 200, {
        ok: true,
        chimes: Array.isArray(state.pendingChimes) ? state.pendingChimes.slice() : [],
        stats: state.chimeStats || { enq: 0, ack: 0 },
        diag: state.chimeDiag || {},
        pending: (state.pendingChimes || []).length,
      })
    })

    registerRoute('/cost-tracker/chimes/ack', async (req, res) => {
      let body = ''
      await new Promise((resolve) => {
        req.on('data', (c) => { body += c })
        req.on('end', resolve)
        req.on('error', resolve)
      })
      let ids = []
      try { ids = JSON.parse(body || '{}').ids || [] } catch { ids = [] }
      if (!Array.isArray(ids)) ids = []
      const drop = new Set(ids.map(String))
      state.chimeStats = state.chimeStats || { enq: 0, ack: 0 }
      state.chimeStats.ack += 1
      if (Array.isArray(state.pendingChimes)) {
        state.pendingChimes = state.pendingChimes.filter((c) => !c || !drop.has(String(c.id)))
        try { writeState(state) } catch { /* 忽略 */ }
      }
      sendJson(res, 200, { ok: true, left: (state.pendingChimes || []).length })
    })

    registerRoute('/cost-tracker/by-session', async (req, res) => {
      try {
        const q = String((req.url || '').split('?')[1] || '')
        const qs = new URLSearchParams(q)
        const daysRaw = Number(qs.get('days'))
        const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(90, daysRaw) : 7
        const since = Date.now() - days * 86400000

        const map = new Map()
        for (const t of (Array.isArray(state.turns) ? state.turns : [])) {
          if (!t || Number(t.at) < since) continue
          const sid = String(t.session || 'unknown')
          let e = map.get(sid)
          if (!e) {
            e = {
              session: sid, turns: 0, credits: 0, tokens: 0,
              firstAt: Number(t.at), lastAt: Number(t.at), models: new Set(),
            }
            map.set(sid, e)
          }
          e.turns += 1
          e.tokens += Number(t.tokens) || 0
          const sp = Number(t.workbuddy && t.workbuddy.spent)
          if (Number.isFinite(sp) && sp > 0) e.credits += sp
          const at = Number(t.at)
          if (at < e.firstAt) e.firstAt = at
          if (at > e.lastAt) e.lastAt = at
          for (const m of (t.models || [])) {
            if (m && m.model) e.models.add(String(m.model))
          }
        }

        // 会话标题（v0.7.4）：让用户看到「对话名字」而不是 session-xxxx。
        // 解析器绑定到 state 文件所在目录——那就是 DSH home。
        let resolveTitle = null
        try {
          const homeDir = path.dirname(stateFileCandidates()[0])
          resolveTitle = makeTitleResolver(homeDir)
        } catch { resolveTitle = null }

        const sessions = Array.from(map.values())
          .map((e) => ({
            session: e.session,
            title: (() => {
              try { return resolveTitle ? resolveTitle(e.session) : '' } catch { return '' }
            })(),
            turns: e.turns,
            credits: Math.round(e.credits * 100) / 100,
            tokens: e.tokens,
            firstAt: e.firstAt,
            lastAt: e.lastAt,
            models: Array.from(e.models),
          }))
          .sort((a, b) => b.credits - a.credits || b.lastAt - a.lastAt)

        res.end(JSON.stringify({ ok: true, days, sessions }))
      } catch (e) {
        res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }))
      }
    })

    registerRoute('/cost-tracker/ledger', async (req, res) => {
      // 采样一次拿模型 free 状态（allFree 判定用）
      try { await credits.refresh() } catch { /* 失败用缓存 */ }
      const snap = credits.snapshot()
      const turns = Array.isArray(state.turns) ? state.turns : []
      const pad = (n) => String(n).padStart(2, '0')
      const bjDay = (ms) => {
        const d = new Date(Number(ms) + 8 * 3600 * 1000)
        return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())
      }
      const bjMonth = (ms) => bjDay(ms).slice(0, 7)

      const today = bjDay(Date.now())
      const thisMonth = bjMonth(Date.now())

      const summarize = (list) => {
        let cost = 0
        let credits = 0
        let turnCount = 0
        const models = {}
        for (const t of list) {
          turnCount += 1
          cost += Number(t.costTokenBased) || 0
          const wb = t.workbuddy
          if (wb && typeof wb.spent === 'number') credits += wb.spent
          for (const mm of t.models || []) {
            if (!mm || mm.platform === 'aliyun') continue // 阿里云不记账
            const key = mm.model || '?'
            if (!models[key]) models[key] = { model: key, platform: mm.platform, turns: 0, tokens: 0, cost: 0 }
            models[key].turns += 1
            models[key].tokens += Number(mm.tokens) || 0
            models[key].cost += Number(mm.cost) || 0
          }
        }
        return {
          turns: turnCount,
          costTokenBased: round6(cost),
          workbuddyCredits: round6(credits),
          models: Object.keys(models).map((k) => models[k]).sort((a, b) => b.cost - a.cost),
        }
      }

      const dayTurns = turns.filter((t) => t && t.at && bjDay(t.at) === today)
      const monthTurns = turns.filter((t) => t && t.at && bjMonth(t.at) === thisMonth)

      // ⚠️ 日/月消耗改用**余额轨迹首末差**（2026-12-07 核心修复）。
      //
      // 为什么：逐轮 spent 只统计「turn/end 采样窗口内」的降幅，实测当天
      // 真实降幅 1135，逐轮累加只有 210（18%）——差额 914 全在轮与轮之间
      // （打字、工具调用、其他会话、后台扣费），根本不在任何采样窗口里。
      // 这是观测点太少导致的系统性漏记，不是算法误差。
      //
      // 余额每回合都能查到，当日首末余额差就是当日真实消耗，
      // 天然闭合、不依赖轮内窗口。逐轮 spent 降级为「本轮大概花了多少」的展示。
      const dayStartMs = (() => {
        // 当日 00:00（北京时间）对应的 UTC 毫秒
        const d = new Date(today + 'T00:00:00+08:00')
        return d.getTime()
      })()
      const monthStartMs = (() => {
        const d = new Date(thisMonth + '-01T00:00:00+08:00')
        return d.getTime()
      })()
      // ⚠️ 轨迹可能缺「窗口起点」（2026-12-07 实测）：
      // 轨迹从本次启动才开始记，而当天更早已有轮次。若直接算首末差，
      // 只会得出「启动后这几分钟」的消耗（实测 11.21，真实 1100+），
      // 用户看到的就是「计费突然变得很小 / 之前全丢了」。
      //
      // 补法：从当日**最早的 turn 的 before** 取一个起点，插进轨迹。
      // before 是那一轮开始前的真实余额，正是窗口起点的正确值。
      // ⚠️ 日/月消耗的正确口径（2026-12-07 最终定稿）。
      //
      // 用户原话：「积分数值我能每回合结束查到，只要能查到，就能反推这次花了多少」。
      // 所以最直接的口径就是——**窗口内首条余额 − 当前余额**，一个减法。
      //
      // 为什么不逐轮 spent 累加：只统计 turn/end 窗口内的降幅，
      // 实测当天只累到 209.97，真实 1300+，漏掉的全在轮与轮之间。
      //
      // 为什么不用轨迹首末差：轨迹从本次启动才开始记，
      // 重启后首末差只有 43.39，同样远小于真实值。除非轨迹覆盖整个窗口，
      // 否则不能用——而历史轨迹是断的，回填又会被历史脏值（6 个 8426.12）污染。
      //
      // 这个减法只用两个可信数值：窗口内最早一条 turn 的 before、
      // 当前实时余额。两个都是「某一时刻的真实余额」，不依赖任何历史累加。
      //
      // 充值补偿：若窗口内某轮 after > before（余额上升），把上升量加回来，
      // 否则会把充值误算成「少花了」。真实充值极少，命中就累计。
      function windowSpent(list, nowTotal) {
        if (!Array.isArray(list) || !list.length) return null
        if (!Number.isFinite(nowTotal) || nowTotal <= 0) return null
        const sorted = list.slice().sort((a, b) => a.at - b.at)
        let startTotal = null
        let startAt = 0
        for (const t of sorted) {
          const wb = t && t.workbuddy
          const bv = Number(wb && wb.before)
          if (Number.isFinite(bv) && bv > 0) { startTotal = bv; startAt = t.at; break }
        }
        if (startTotal === null) return null
        let charged = 0
        for (const t of sorted) {
          const wb = t && t.workbuddy
          const bv = Number(wb && wb.before)
          const av = Number(wb && wb.after)
          if (!Number.isFinite(bv) || !Number.isFinite(av)) continue
          // 只认「明显上升」为充值：> 1 且不是采样残缺造成的假值。
          // 历史 after 里有 6 个 8426.12（账号池没返回全余额），
          // 这类值的特征是「比 before 低几百」，方向是下降，不会被误判成充值；
          // 但下一轮 before 会「跳回」8700，这才被误判成充值。
          // 因此只信任**相邻两轮衔接**的上升，不信任跨轮跳跃：
          // 要求本轮的 after 与下一轮的 before 量级接近（差 < 1）。
          // ⚠️ before=0 / after=0 是「采样失败」的哨兵值（credits.js 返回
          // invalid-total 时 before 记 0），不是真的余额 0。
          // 拿它算 rise = av - 0 会被当成一笔几千积分的「充值」，
          // 把当日合计直接抬到 5000+（实测 2026-12-15：今日真实 219，
          // 显示 5061.69，中间正好多了 4849.33 这笔假充值）。
          if (!(bv > 0) || !(av > 0)) continue
          const rise = av - bv
          if (rise <= 1 || rise > 5000) continue
          const idx = sorted.indexOf(t)
          const next = sorted[idx + 1]
          const nv = Number(next && next.workbuddy && next.workbuddy.before)
          if (Number.isFinite(nv) && Math.abs(nv - av) > 1) continue // 不衔接，跳过
          charged += rise
        }
        const spent = startTotal + charged - nowTotal
        if (!Number.isFinite(spent)) return null
        return {
          spent: spent < 0 ? null : spent,
          start: startTotal, end: nowTotal, charged,
          startAt, samples: sorted.length,
        }
      }

      // 当前实时余额（credits.refresh() 已在本路由开头执行过）
      const nowTotal = snap && Number.isFinite(Number(snap.total)) ? Number(snap.total) : null
      const dayTrack = windowSpent(dayTurns, nowTotal)
      const monthTrack = windowSpent(monthTurns, nowTotal)
      persistSamples()

      // 用轨迹值覆盖 day/month 的 workbuddyCredits（真实消耗）
      const dayView = summarize(dayTurns)
      const monthView = summarize(monthTurns)
      // 最终值 = 轨迹段（首末差，含轮间） + 轨迹起点之前的旧段（按 spent）
      if (dayTrack && typeof dayTrack.spent === 'number') {
        dayView.workbuddyCredits = round6(dayTrack.spent)
        dayView.trackedBy = 'balance-delta'
        dayView.trackSamples = dayTrack.samples
        dayView.trackFirst = round6(dayTrack.start)
        dayView.trackLast = round6(dayTrack.end)
        if (dayTrack.charged) dayView.trackCharged = round6(dayTrack.charged)
      } else {
        dayView.trackedBy = 'turn-sum'
      }
      if (monthTrack && typeof monthTrack.spent === 'number') {
        monthView.workbuddyCredits = round6(monthTrack.spent)
        monthView.trackedBy = 'balance-delta'
        monthView.trackSamples = monthTrack.samples
      } else {
        monthView.trackedBy = 'turn-sum'
      }

      sendJson(res, 200, {
        ok: true,
        date: today,
        month: thisMonth,
        // 轨迹口径说明：balance-delta = 首末余额差（含轮间消耗，准确）
        //              turn-sum = 逐轮累加（仅轮内，会漏报）
        trackNote: 'workbuddyCredit 按余额首末差计算（含轮与轮之间的消耗）',
        // 最后一轮的单次费用（含分模型明细），即「本次对话这一轮花了多少」
        // 附模型免费状态：前端据此区分「免费模型轮」与「付费轮但没采到消耗」
        lastTurn: turns.length ? {
          at: turns[turns.length - 1].at,
          turn: turns[turns.length - 1].turn,
          // ⚠️ sessionId 必须下发：turn 是**单会话轮次号**，不是全局序号。
          // 多会话并行时 lastTurn.turn 会在各会话间跳（实测 19→177→20→178），
          // 前端若只用 turn 变化判断「新回合」，会被别的会话触发误弹、
          // 也会漏掉同一会话的连续轮次。必须按 sessionId+turn 组合判断。
          // 注意：turn 记录里的字段名是 `session`（不是 sessionId），
          // 这里统一以 sessionId 之名下发给前端。
          sessionId: turns[turns.length - 1].session || turns[turns.length - 1].sessionId || '',
          tokens: turns[turns.length - 1].tokens,
          costTokenBased: round6(Number(turns[turns.length - 1].costTokenBased) || 0),
          workbuddy: turns[turns.length - 1].workbuddy,
          models: turns[turns.length - 1].models,
          // 「免费」判定必须基于模型的实时 free 状态（上游接口），
          // 不能用 cost===null —— WorkBuddy 积分模型的 cost 恒为 null
          // （积分制不做 token 计价），按它判会把付费积分模型也标成免费。
          // 免费清单从 credits 快照的 free 标志来。
          // ⚠️ 「夜间免费」类模型上游**不给** free=true 标志。
          // 实测（2026-10-22 23:12）：hy4-preview 的 free 是 undefined，
          // credits=x0.29，只有 badges=["夜间免费"]。
          // 按旧的 `info.free === true` 判定，夜间实际免费的一轮会被判成
          // 「未入账/消耗积分」——用户看到的就是错误提示。
          //
          // 免费判定的三条依据（满足任一即可）：
          //   1. 上游明确 free === true（如 hy3、step-5-preview）
          //   2. credits 为 0（x0.00，倍率为零即不扣积分）
          //   3. badge 含「免费」且当前处在它标注的免费时段
          //      （夜间免费 → 23:00–次日 08:00）
          // 免费清单从 credits 快照的 free 标志来。
          allFree: (turns[turns.length - 1].models || []).length > 0
            && (turns[turns.length - 1].models || []).every((m) => {
              if (!m) return false
              if (m.platform !== 'workbuddy') return false
              const info = (snap ? snap.models : []).find((x) => x && x.id === m.model)
              if (!info) return false
              if (info.free === true) return true
              // 倍率为 0 → 不扣积分
              const rate = String(info.credits || '').trim()
              if (/^x?0(\.0+)?$/i.test(rate)) return true
              // badge 标了免费，且现在正处在该时段
              const badges = Array.isArray(info.badges) ? info.badges.map(String) : []
              const nightFree = badges.some((b) => b.indexOf('夜间免费') !== -1)
              if (nightFree && isNightNow()) return true
              return false
            }),
        } : null,
        day: dayView,
        month: monthView,
        // 待提醒队列（v0.8.5）：按服务端结算时刻入队，不依赖前端 poll 时序
        pendingAlerts: Array.isArray(state.pendingAlerts) ? state.pendingAlerts.slice() : [],
        note: '阿里云不参与记账（token 推算偏差 26.6 倍，无可信金额）',
        /**
         * 结算健康度：最近 N 轮里有多少轮的 WorkBuddy 积分**没结清**。
         *
         * 为什么需要：WorkBuddy 的积分扣减有延迟（实测几秒），也有轮次
         * 根本没扣（免费模型 / 未计费）。以前这些轮次的 reason
         * （unconfirmed / zero-pending）只躺在状态文件里，面板一个字都不提，
         * 用户看到的就是「一切正常，但钱莫名在掉 / 莫名就不能用了」。
         * 现在把统计结果显式下发，面板据此给一句实话。
         */
        settlement: (() => {
          const recent = turns.slice(-12)
          // 未结清 = 真的还不知道花了多少的轮次。
          // covered-by-earlier / confirmed-late 都已结清（前者消耗已记在
          // 更早那轮上），不参与统计；unresolvable 是充值导致无法归因，
          // 单独一类，提示方式不同。
          const bad = recent.filter((t) => {
            const r = t && t.workbuddy && t.workbuddy.reason
            return r === 'unconfirmed' || r === 'zero-pending'
          })
          const unresolvable = recent.filter((t) => {
            return t && t.workbuddy && t.workbuddy.reason === 'unresolvable'
          })
          return {
            recent: recent.length,
            unsettled: bad.length,
            unresolvable: unresolvable.length,
            reasons: bad.map((t) => ({
              at: t.at,
              turn: t.turn,
              model: (t.models && t.models[0] && t.models[0].model) || '',
              reason: t.workbuddy.reason,
            })),
          }
        })(),
      })
    })

    /**
     * 手动结算未结清的 WorkBuddy 轮次（面板上的「刷新积分」按钮）。
     *
     * 为什么需要：WorkBuddy 积分扣减有延迟，而「这一轮到底花了多少积分」
     * 只能靠余额差反推。delay 复查失败/重试用尽后，轮次会停在
     * zero-pending / unconfirmed，面板就一直显示「N 轮积分未结清」——
     * 用户看到的是一条永远消不掉的警告。
     *
     * 做法：拿当前积分余额，与每一条未结清轮次的 before 基准逐个相减，
     * 差额即为该轮真实消耗；回写单轮与 totals，reason 改为 confirmed-late。
     *
     * 关键取舍：**余额上升时不回写**。充值/发放权益会让余额变大，
     * 此时 diff < 0，无法判断消耗，只能把 reason 标成 unresolvable
     * 并给出说明，绝不编一个数出来。
     *
     * POST body: { } 或 { limit: 50 }
     */
    registerRoute('/cost-tracker/reconcile', async (req, res) => {
      let body = ''
      try {
        const chunks = []
        await new Promise((resolve) => {
          req.on('data', (c) => chunks.push(c))
          req.on('end', resolve)
          req.on('error', resolve)
        })
        body = Buffer.concat(chunks).toString('utf8')
      } catch { /* 空 body */ }
      let payload = {}
      try { payload = JSON.parse(body || '{}') } catch { payload = {} }
      const limit = Number(payload.limit) > 0 ? Math.min(Number(payload.limit), 200) : 50

      // 先采样一次拿当前积分总额（失败就用上次的缓存，总比不做好）
      let snap = null
      try { snap = await credits.refresh() } catch { /* 用缓存 */ }
      if (!snap) snap = credits.snapshot()
      const nowTotal = snap ? snap.total : null
      // 总额 0/无效 = 账号池没返回余额，此时算出的差额是整个余额，绝不能入账
      if (!Number.isFinite(nowTotal) || nowTotal <= 0) {
        sendJson(res, 200, { ok: false, reason: 'invalid-total', message: '读到的 WorkBuddy 积分总额为 0 或无效（账号池可能未返回余额），本次不结算，避免把整笔余额误记成消耗' })
        return
      }

      const turns = Array.isArray(state.turns) ? state.turns : []
      // 只处理「有 before 基准且仍未结清」的轮次
      const pending = turns.filter((t) => {
        const wb = t && t.workbuddy
        if (!wb) return false
        if (wb.reason !== 'zero-pending' && wb.reason !== 'unconfirmed') return false
        return typeof wb.before === 'number' && Number.isFinite(wb.before)
      }).slice(-limit)

      let settled = 0
      let credited = 0
      let unresolved = 0
      const details = []

      // ⚠️ 归因方式（关键，容易算错）：
      // 每轮只记了「该轮开始前的余额」before，没有记该轮结束后的余额。
      // 现在只有一个当前余额 nowTotal，所以：
      //   - 最早那条未结清轮次的 before 与 nowTotal 的差，
      //     就是**从那时到现在**的总消耗（含中间所有已结清轮次的消耗）。
      //   - 因此不能每轮都减一遍（会把同一段消耗重复计数）。
      // 正确做法：把总差额一次性记到**最早**那条未结清轮次上，
      // 其余轮次标记为「已被前序轮次覆盖」，不再重复计。
      // 若期间余额上升（充值/发放），差额为负，无法归因 → 全部标记待确认。
      if (pending.length > 0) {
        const first = pending[0]
        const totalDiff = first.workbuddy.before - nowTotal
        // ⚠️ 口径一致性防护（2026-11-10 实测故障）。
        // totalDiff 是「多轮合并」的差额，绝对值大是正常的，不能用 MAX_TURN_SPEND
        // 直接卡。但**每轮平均**超过合理上限，说明 before 与 nowTotal 采样口径不同
        // （某次账号池只返回了部分账号），差额不是消耗。
        // 宁可标记待确认，也不虚记几百积分。
        const perTurn = pending.length > 0 ? totalDiff / pending.length : totalDiff
        if (totalDiff < 0) {
          for (const t of pending) {
            t.workbuddy.reason = 'unresolvable'
            t.workbuddy.after = nowTotal
            unresolved += 1
            details.push({ turn: t.turn, spent: null, reason: 'balance-increased' })
          }
        } else if (perTurn > MAX_TURN_SPEND) {
          for (const t of pending) {
            t.workbuddy.reason = 'unresolvable'
            t.workbuddy.after = nowTotal
            unresolved += 1
            details.push({ turn: t.turn, spent: null, reason: 'implausible-jump' })
          }
        } else {
          // 总差额记到最早那条
          first.workbuddy.spent = totalDiff
          first.workbuddy.after = nowTotal
          first.workbuddy.reason = 'confirmed-late'
          settled += 1
          credited += totalDiff
          details.push({ turn: first.turn, spent: totalDiff, reason: 'confirmed-late' })
          // 其余轮次：消耗已包含在上一行的总差额里，标记为已覆盖，不再计
          for (let i = 1; i < pending.length; i++) {
            const t = pending[i]
            t.workbuddy.spent = 0
            t.workbuddy.after = nowTotal
            t.workbuddy.reason = 'covered-by-earlier'
            settled += 1
            details.push({ turn: t.turn, spent: 0, reason: 'covered-by-earlier' })
          }
        }
      }

      // 回写累计：只加这次真实拿到的部分
      if (credited > 0) {
        const t2 = state.totals
        t2.workbuddyCredits = round6((Number(t2.workbuddyCredits) || 0) + credited)
      }
      // 同步基准，避免下一轮 settleTurn 把这段差值又算一遍
      try {
        const cur = credits.snapshot()
        if (cur) credits.last = { ...cur, total: nowTotal, at: Date.now() }
      } catch { /* 忽略 */ }
      if (settled > 0 || unresolved > 0) writeState(state)

      log('reconcile: settled=' + settled + ' credited=' + credited + ' unresolved=' + unresolved
        + ' (scanned ' + pending.length + ')')
      sendJson(res, 200, {
        ok: true,
        at: Date.now(),
        balance: nowTotal,
        scanned: pending.length,
        settled,
        credited: round6(credited),
        unresolved,
        details,
        message: settled > 0
          ? ('已结算 ' + settled + ' 轮，补记 ' + round6(credited) + ' 积分'
            + (unresolved > 0 ? '；' + unresolved + ' 轮因余额上升无法归因' : ''))
          : (unresolved > 0
            ? ('有 ' + unresolved + ' 轮因余额上升（充值/发放）无法归因，已标记待人工确认')
            : '没有需要结算的轮次'),
      })
    })

    /** 费用挂件脚本（供注入的页面读取） */
    registerRoute('/cost-tracker/widget.js', (req, res) => {
      try {
        const src = fs.readFileSync(path.join(PKG_ROOT, 'widget.js'), 'utf8')
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(src)
      } catch (e) {
        sendJson(res, 404, { ok: false, reason: 'widget.js not found' })
      }
    })

    /**
     * 清空统计（v1.1.3）：必须 POST 且带 {"confirm":"reset"}。
     * 之前 GET/POST 都能一键清掉 turns/samples/alerts，且前端并无调用，
     * 任何能访问本机端口的页面都能误触清空，不可逆。
     */
    registerRoute('/cost-tracker/reset', async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      let body = ''
      await new Promise((resolve) => {
        req.on('data', (c) => { body += c })
        req.on('end', resolve)
        req.on('error', resolve)
      })
      let confirm = ''
      try { confirm = String((JSON.parse(body || '{}') || {}).confirm || '') } catch { confirm = '' }
      if (confirm !== 'reset') return sendJson(res, 400, { ok: false, error: 'confirm required: {"confirm":"reset"}' })
      const aliyun = state.aliyun
      state = { ...defaultState(), aliyun }
      writeState(state)
      sendJson(res, 200, { ok: true })
    })
  }

  /**
   * 等待用户操作的「闸门」状态。
   *
   * Agent 停下来等审批 / 等回答时，前端需要：
   *   1. 响一声提示（用户可能不在电脑前）
   *   2. 显示常驻气泡，说明卡在哪、等你做什么
   *
   * 这里只记录「最新一次等待」的信息和一个递增的 seq；
   * 前端轮询 /cost-tracker/pending 发现 seq 变化就响铃 + 弹气泡。
   *
   * 状态带 **自动过期**（默认 10 分钟）：用户可能直接关掉页面或手动
   * 取消了审批，后端收到不到「已解决」的通知（waterfall 只给了
   * next() 的返回，无法可靠区分「用户批准」和「用户拒绝」）。
   * 过期后不再提示，避免气泡永久挂着。
   */
  const PENDING_TTL_MS = 10 * 60 * 1000
  const pendingGate = {
    seq: 0,
    kind: null,       // 'approval' | 'question'
    title: null,
    detail: null,
    at: 0,
    note(kind, payload) {
      try {
        // 同一次等待会被多个 answerer 询问，用 seq 去重由前端做；
        // 这里每次请求都刷新时间戳和内容（内容可能不同：多个工具同时等）
        this.seq += 1
        this.kind = kind
        this.at = Date.now()
        if (kind === 'approval') {
          const r = payload || {}
          // ApprovalRequestEvent 的字段名在不同版本略有差异，全部兜底
          const tool = r.tool || r.toolName || (r.request && r.request.tool) || ''
          const cmd = r.command || r.summary
            || (r.request && (r.request.command || r.request.summary)) || ''
          this.title = tool ? ('需要审批：' + String(tool)) : '需要你审批'
          this.detail = cmd ? String(cmd).slice(0, 200) : ''
        } else {
          const q = payload || {}
          const list = Array.isArray(q.questions) ? q.questions : []
          const first = list[0] || {}
          this.title = '需要你回答'
          this.detail = String(first.question || first.header || '').slice(0, 200)
        }
      } catch { /* 忽略 */ }
    },
    current(now) {
      if (!this.at) return null
      if (now - this.at > PENDING_TTL_MS) return null
      return {
        seq: this.seq,
        kind: this.kind,
        title: this.title,
        detail: this.detail,
        at: this.at,
        ageMs: now - this.at,
      }
    },
  }

  // ---------- 事件订阅 ----------
  if (typeof ctx.on === 'function') {
    disposers.push(ctx.on('session/event', (session, event) => {
      const sid = session && session.id ? session.id : 'default'
      handleSessionEvent(sid, event)
    }))
    // 兜底结算：agent/turn-stopping 语义是「本轮即将收尾，模型不会再回复」
    disposers.push(ctx.on('agent/turn-stopping', (agent) => {
      const sid = agent && agent.id ? agent.id : null
      if (sid) finalizeTurn(sid)
    }))
    disposers.push(ctx.on('session/disposed', (session) => {
      if (session && session.id) turnAggs.delete(session.id)
    }))
    // 请求失败：记录限流 / 上下文溢出，供模型详情页展示
    //
    // ⚠️ 归因规则（2026-10-21 实测踩坑后确定）：
    // 不能用 payload 里的 p.model 就下结论。step-5-preview 触发 429 后，
    // 用户切到 deepseek-v4.1-flash 重试，此时 p.model 已是 flash，
    // 但 429 仍是 step 的额度 —— 记到 flash 头上就会提示「flash 已限流，
    // 建议改用 Step-5-Preview」，正好说反。
    // 归因优先级：
    //   1. 错误文本里能认出的模型（最可靠）
    //   2. 该会话内最近一轮**真正跑过**的模型（比 p.model 可信：
    //      p.model 是「当前选中」，而 request-error 发生时可能已经切换）
    //   3. p.model（最后兜底）
    disposers.push(ctx.on('agent/request-error', (payload) => {
      try {
        const p = payload || {}
        const err = p.failure || p.error
        const text = String(
          (err && (err.message || err.text)) || (typeof err === 'string' ? err : '') || '',
        )
        let provider = String(p.provider || '')
        const model = attributeFailure(text, p)
        recordFailure(provider, model, err)
        // v1.0.3：被动更新矩阵——真实对话撞到限流/额度用尽时写进当前账号那一格
        if (model) void noteProbeErrorFromFailure(text, model, provider)
      } catch { /* 忽略 */ }
    }))
    // 补听 agent/error：有些耗尽不以请求失败出现，而是 step 直接 error 收尾。
    disposers.push(ctx.on('agent/error', (payload) => {
      try {
        const p = payload || {}
        const err = p.error || p.failure
        const text = String(
          (err && (err.message || err.text)) || (typeof err === 'string' ? err : '') || '',
        )
        let provider = String(p.provider || '')
        const model = attributeFailure(text, p)
        if (model) recordFailure(provider, model, err)
        if (model) void noteProbeErrorFromFailure(text, model, provider)
      } catch { /* 忽略 */ }
    }))

    // ---------- 等待用户审批 / 回答 的提示 ----------
    //
    // 为什么需要：Agent 跑到需要审批（工具调用确认）或结构化提问时会
    // **静默等待**——用户离开电脑就完全不知道流程卡住了。用户要求
    // 「等待审批时也响一声，提示我回来检查」。
    //
    // ⚠️ 这两个都是 **waterfall** 事件，监听器**必须调用 next()**，
    // 否则会挂起整个审批链（Agent 永远等不到结果）。
    // 所以这里只做「记录状态 + 立刻放行」，绝不拦截、不修改结果。
    disposers.push(ctx.on('approval/request', (req, next) => {
      try {
        pendingGate.note('approval', req)
      } catch { /* 记录失败不影响审批 */ }
      return next()
    }))
    disposers.push(ctx.on('user-questions/request', (request, next) => {
      try {
        pendingGate.note('question', request)
      } catch { /* 忽略 */ }
      return next()
    }))
  }

  /**
   * 把一次失败归因到具体模型。
   *
   * ⚠️ 优先级顺序（2026-10-23 修正，之前是错的）：
   *   1. **p.model** —— 本次请求**实际在跑**的模型
   *   2. 错误文本里能认出的模型（上游有时会把模型名写进 message）
   *   3. 该会话内最近一轮真正跑过的模型（兜底）
   *
   * 为什么 1 必须排第一：
   *   2026-10-23 用户先用 hy4 发一条，秒切 deepseek 后收到 429。
   *   旧顺序是「文本模型名 → 最近跑过的 → p.model」：
   *   这条 429 的文本里**没有模型名**（只有 code 6004），于是走到
   *   「最近跑过的 = hy4」→ 限流被记到 hy4 头上。但实测
   *   `probe hy4 → ok`，真正被限流的是 deepseek（p.model 才是真相）。
   *
   * 反过来会不会错？考虑旧注释里的场景（step-5 触发 429，用户切到
   * flash 重试）：那时 429 是**上一次** step-5 请求产生的，p.model 是
   * flash。但 `agent/request-error` 的 payload 对应**本次**请求，
   * 本次请求失败时 p.model 就是真正在跑的那个模型——所以 p.model 优先
   * 是对的。文本模型名作为补充（上游确实会在部分错误里写明模型）。
   */
  function attributeFailure(text, payload) {
    const p = payload || {}
    // 1) 本次请求实际在跑的模型（最可靠）
    const direct = String(p.model || '').trim()
    // 2) 错误文本里能认出的模型
    const guessed = guessModelFromText(text)
    // 若两者都有且不同，以 p.model 为准（它是这次请求真正跑的）
    if (direct) {
      if (guessed && guessed !== direct) {
        log('failure attribution: using p.model=' + direct + ' (text said ' + guessed + ')')
      }
      return direct
    }
    if (guessed) return guessed
    // 3) 兜底：会话内最近真正跑过的模型
    return lastTurnModelFor(p)
  }

  /**
   * 取「该会话最近一轮真正跑过的模型」。
   *
   * 比 payload 里的 model 可信：payload 给的是**当前选中**的模型，
   * 而失败往往发生在用户刚切换模型之后（旧模型的额度限制仍在生效）。
   * 拿不到会话信息时退回全局最近一轮。
   */
  function lastTurnModelFor(payload) {
    try {
      const sid = payload && payload.agent && payload.agent.sessionId
        ? String(payload.agent.sessionId) : ''
      const turns = Array.isArray(state.turns) ? state.turns : []
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i]
        if (!t) continue
        if (sid && String(t.session || '') !== sid) continue
        const m = Array.isArray(t.models) ? t.models[0] : null
        if (m && m.model) return String(m.model)
        if (!sid) break
      }
      return ''
    } catch { return '' }
  }

  // ---------- 清理 ----------
  ctx.effect(() => () => {
    stopped = true
    for (const d of disposers) {
      try { typeof d === 'function' && d() } catch { /* 忽略 */ }
    }
  })

  // 节假日表未覆盖当前年份时提醒一次，避免 silently 高估费用
  try {
    const y = new Date().getFullYear()
    if (!hasHolidayTable(y)) {
      warn('holiday table has no entry for ' + y + '; peak/off-peak falls back to off-peak')
    }
  } catch { /* 忽略 */ }

  // webServer 只在 inject 作用域内可用，注册路由必须放在这里
  // 注意：inject 回调是异步进入的，所以挂载时的首次采样放到回调里再做，
  // 否则此刻 webServerRef 还是 null，originOf() 拿不到端口。
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (webCtx) => {
        webServerRef = webCtx && webCtx.webServer ? webCtx.webServer : null
        if (!webServerRef) {
          warn('webServer service unavailable; routes not registered')
          return
        }
        registerAllRoutes()
        // 启动即清理：把上次运行留下的、已过期的手动标记删掉。
        // 不删的话这些误标会一直显示「额度尽」——10/20 的三个误标
        // 就把两个明明能正常对话的模型永久标成了用尽。
        pruneExpiredManualMarks()
        // 之后每小时再清一次，保证手动标记到期后一定消失
        const pruneTimer = setInterval(() => pruneExpiredManualMarks(), 3600 * 1000)
        if (typeof pruneTimer.unref === 'function') pruneTimer.unref()
        // 拿到端口后再采样，确保 workbuddy status 能取到数
        Promise.resolve()
          .then(() => credits.refresh())
          .then((s) => {
            if (s) log('workbuddy sampled: credits=' + s.total + ' models=' + s.models.length)
            else warn('workbuddy sample failed: ' + credits.lastError)
          })
          .catch((e) => warn('workbuddy sample threw: ' + (e && e.message ? e.message : 'unknown')))
        // 官方余额也顺手拉一次（失败不影响其他功能）
        Promise.resolve()
          .then(() => refreshDeepseekBalance(false))
          .then((b) => {
            if (b && b.error) warn('deepseek balance unavailable: ' + b.error)
            else if (b) log('deepseek balance: ' + b.available + ' ' + b.currency)
          })
          .catch(() => { /* 忽略 */ })
      })
    } catch (e) {
      warn('webServer inject failed: ' + (e && e.message ? e.message : 'unknown'))
    }

    // deepseekAccount 是「可选服务」：不写进 inject（老宿主没有它会永远不 apply），
    // 但要在一个能看到它的作用域里取。这里单独开一个作用域只保存 ctx 引用，
    // refreshDeepseekBalance 会优先用它。
    try {
      ctx.inject(['deepseekAccount'], (accountCtx) => {
        accountScopeCtx = accountCtx || null
        accountScopeDiag = accountCtx ? 'scope-ready' : 'scope-null'
        log('deepseekAccount scope ready')
        // 作用域就绪后立刻重试一次余额，覆盖之前 service-unavailable 的缓存
        Promise.resolve()
          .then(() => refreshDeepseekBalance(true))
          .then((b) => {
            if (b && b.error) warn('deepseek balance retry failed: ' + b.error)
            else if (b) log('deepseek balance: ' + b.available + ' ' + b.currency)
          })
          .catch(() => { /* 忽略 */ })
      })
    } catch (e) {
      warn('deepseekAccount inject failed: ' + (e && e.message ? e.message : 'unknown'))
    }
  }

  log('mounted (pricing: deepseek+aliyun, credits: workbuddy sampling, aliyun csv calibration)')
}

export { NAME as name, inject, apply }
