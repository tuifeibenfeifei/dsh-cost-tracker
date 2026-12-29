/**
 * dsh-cost-tracker — 浏览器半身：三平台余额挂件 + 每轮计费 + 费用面板。
 *
 * 手写 ModuleLoader bundle：无构建步骤，只依赖 shell 已提供的 react。
 *
 * ⚠️ 2026-11-10 功能范围缩减：**模型列表/标签的展示交给 dsh-connect-workbuddy**
 * （它自己在维护模型 catalog 与徽标），本插件不再注册
 * `conversation.input.model.label`，也不提供「全平台模型清单」卡片。
 * 本插件只负责计费：余额挂件、每轮消耗结算、费用面板、省钱建议。
 *
 * 下方仍保留 tierOf/buildTags/buildHoverLines/HoverTip 等辅助函数与
 * TIER_MAIN、HEAVY_MODELS、SUITABILITY 等清单：宿主侧推荐引擎与
 * /cost-tracker/models 路由仍在使用同一批模型信息，删掉会造成两侧不同步。
 */
window.__ModuleLoader__.load({
  id: 'dsh-cost-tracker',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { createElement: h, useState, useEffect, useRef, useCallback } = React

    /**
     * 档位/清单默认值（兜底）。全部可被宿主 /models 路由下发的
     * tiers / quotaModels / peakModels 配置覆盖——每个人的模型清单不同，
     * 硬编码只是开箱示例。促销时间窗**不做硬编码**：上游 badge 本身就是
     * 实时状态（「夜间免费」「限时免费」），悬停直接展示 badge 文字。
     *
     * ⚠️ 2026-10-22 按 490 条真实请求重排：
     *   - TIER_MAIN 原来放 deepseek-v4.1-flash，8 天烧掉 777 积分（36.5%）。
     *     「主力」是使用频度分档，不是「贵模型」认证，不能把最贵的当主力推。
     *   - TIER_COMMON 原来把 space-bunny / glm-5.3-flash 列为「常用」，
     *     而它俩单次 18.75 / 15.16 积分，是最贵的两个常用模型。
     *   现在按「实际花费 + 使用频度」重新分档。
     */
    // 2026-11-05 WorkBuddy 更新：hy4-preview 拆成 hy4free（免费版）/hy4std（标准版）。
    // 两者 name 都叫「Hy4」，靠下面的 DISPLAY_SUFFIX 在下拉里区分。
    let TIER_MAIN = ['hy4free', 'hy3', 'step-5-preview']
    let TIER_COMMON = ['hy4std', 'deepseek-v4.1-flash', 'hy3-x']

    /** 档位配色：高饱和实心块 */
    const TIER_VIEW = {
      free:   { text: '免费', bg: '#15803d' },
      main:   { text: '主力', bg: '#1d4ed8' },
      common: { text: '常用', bg: '#b45309' },
      rare:   { text: '少用', bg: '#4b5563' },
      // 重型模型：倍率不高但单次实际花得多（长上下文/高思考强度）。
      // 2026-10-22 实测 space-bunny x0.08 单次 18.75、glm-5.3-flash x0.08 单次 15.16。
      // 用暗红 + 描边感，让用户一眼看出「这个别乱用」。
      heavy:  { text: '重型', bg: '#9f1239' },
    }

    /**
     * 高单次消耗模型：显示「重型」标签（可被配置覆盖）。
     * 与 recommend.js 的 HEAVY_MODELS 保持一致——两处必须同步，
     * 否则推荐里降权的模型在界面上没有对应标识。
     */
    let HEAVY_MODELS = ['space-bunny', 'minimax-m3.1-flash', 'minimax-m3', 'glm-5.3', 'glm-5.3-flash']

    /**
     * 模型适用场景（正面描述「适合干什么」）。
     * 内容来自公开评测与社区反馈（2026-10 检索）。
     * 与 recommend.js 的 SUITABILITY 保持一致——两处必须同步，
     * 否则推荐理由和悬停说明会说不同的话。
     *
     * ⚠️ 只在悬停说明里展示，**不做成标签**：用户 2026-10-22 明确要求
     * 「标签不要太多」，档位（免费/主力/常用/重型）+ 上游 badge 已经够多了。
     */
    const SUITABILITY = {
      // 与 recommend.js 的 SUITABILITY 保持一致——两处必须同步。
      // 2026-11-05 更新：hy4-preview → hy4free / hy4std；补齐新模型。
      'hy4free': '长文档、大代码库、跨文件分析、带排版的 PPT/表格',
      'hy4std': '长文档、大代码库、跨文件分析、带排版的 PPT/表格',
      'hy3': '日常办公、高频问答、简单内容处理',
      'hy3-x': '日常办公、高频问答（Hy3 额度用尽后的付费延续）',
      'deepseek-v4.1-flash': '编码、Agent 工作流、长上下文检索、成本敏感的重复调用',
      'deepseek-v4-pro': '复杂推理、高质量编码、长程 Agent 交付',
      'glm-5.2': '编码任务、错峰批处理（夜间 23:00 后 5 折更省）',
      'glm-5.3-flash': '文档/PDF 推理、多模态读图、高吞吐后台批处理',
      'glm-5.3': '编码/终端 Agent、凭记忆的事实问答、正式交付物',
      'kimi-k3.1-pro': '编码/长程 Agent、3D 建模与 CAD、金融建模与投研、严谨事实核查',
      'kimi-k3-1': '长文档问答、通用对话、大上下文检索',
      'kimi-k2.8-preview': '通用问答、轻量 Agent 任务',
      'mimo-v2.6-pro': '3D 空间推理、多模态感知、低成本批量任务',
      'space-bunny': '跨 SaaS 业务流自动化、软件工程、电脑操作、安全审计',
      'minimax-m3.1-flash': '跨 SaaS 业务流自动化、软件工程、电脑操作、安全审计',
      'minimax-m3': '跨 SaaS 业务流自动化、软件工程、电脑操作',
      'step-5-preview': '长程 Agent、复杂软件工程、金融分析、深度研究',
      'wb-lite': '极简问答、格式转换',
      'hy-image3.5-preview': '图片生成',
    }

    /** 峰谷规则模型（上游不给 badge，按官方峰谷本地推算；可被配置覆盖） */
    /**
     * 峰谷规则模型：**只放真正遵循官方峰谷规则的模型**。
     *
     * 2026-10-23 用户明确要求：「deepseek 不要有夜间折扣这个标签，只要有谷、峰期」。
     * 上游 badge 的「夜间折扣」会让人以为只有半夜才打折，而 deepseek 官方规则是
     * 工作日 9-12/14-18 高峰原价，其余（含中午、晚间、周末、法定节假日全天）
     * 谷时 5 折——「谷时5折 / 高峰原价」才是用户需要的决策信息。
     * 所以这些模型过滤掉上游折扣 badge，强制走本地峰谷推算。
     *
     * ⚠️ glm-5.2 也曾带「夜间折扣」badge，但**没有纳入本清单**：
     * 峰谷规则是 DeepSeek 官方的，不能假设智谱模型遵循同一套规则，
     * 更不能替它虚构 5 折——倍率算错比标签含糊更糟。glm-5.2 的
     * 「夜间折扣」是上游实时状态，按 badge 原样展示。
     */
    let NIGHT_DISCOUNT = ['deepseek-v4.1-flash', 'deepseek-v4-pro']

    /** 每日赠额类模型：显示「额度限制」标签（可被配置覆盖）。
     *  2026-11-05：hy4free 也是「每日赠送免费额度」的限免模型。 */
    let QUOTA_MODEL = ['hy4free', 'hy3']

    /** 应用宿主下发的配置（/models 路由的 tiers / quotaModels / peakModels） */
    let PROMO_DESC = {}
    function applyModelConfig(cfg) {
      const c = cfg || {}
      if (Array.isArray(c.tiers)) {
        if (Array.isArray(c.tiers.main)) TIER_MAIN = c.tiers.main.map(String)
        if (Array.isArray(c.tiers.common)) TIER_COMMON = c.tiers.common.map(String)
      }
      if (Array.isArray(c.quotaModels) && c.quotaModels.length) QUOTA_MODEL = c.quotaModels.map(String)
      if (Array.isArray(c.peakModels) && c.peakModels.length) NIGHT_DISCOUNT = c.peakModels.map(String)
      if (Array.isArray(c.heavyModels)) HEAVY_MODELS = c.heavyModels.map(String)
      // 促销说明：可选配置（promoDesc: { 模型id: 文案 }）；不配则悬停显示 badge 原文
      if (c.promoDesc && typeof c.promoDesc === 'object') {
        PROMO_DESC = {}
        for (const k of Object.keys(c.promoDesc)) PROMO_DESC[String(k)] = String(c.promoDesc[k])
      }
    }

    let badgeCache = null
    let badgeFetchedAt = 0
    let badgeInFlight = null
    const REFRESH_MS = 30000

    /** 限流/限额状态缓存：modelId -> { rateLimited, rateLimitedUntil, quotaExhaustedAt, creditExhaustedAt, ... } */
    let limitCache = null
    let limitFetchedAt = 0
    let limitInFlight = null

    function fetchJson(path) {
      return fetch(path, { headers: { accept: 'application/json' } }).then(r => (r.ok ? r.json() : null))
    }

    /**
     * 拉取限流/限额状态。
     * 悬停说明要用它显示「什么时候能再用」。
     * 失败时保留上一次的缓存，不阻断其他功能。
     */
    function refreshLimits() {
      if (limitInFlight) return limitInFlight
      if (limitCache !== null && Date.now() - limitFetchedAt < REFRESH_MS) return Promise.resolve(limitCache)
      limitInFlight = fetchJson('/cost-tracker/model-limits')
        .then(json => {
          const models = json && Array.isArray(json.models) ? json.models : []
          const map = {}
          for (const m of models) {
            if (!m || !m.id) continue
            map[m.id] = {
              rateLimited: m.rateLimited === true,
              rateLimitedUntil: typeof m.rateLimitedUntil === 'number' ? m.rateLimitedUntil : null,
              rateLimitedApprox: m.rateLimitedApprox === true,
              // 宿主只在标记**仍有效**时才下发这两个字段；已过期的手动标记
              // 会被置 null，前端据此不显示任何警告。
              quotaExhaustedAt: typeof m.quotaExhaustedAt === 'number' ? m.quotaExhaustedAt : null,
              creditExhaustedAt: typeof m.creditExhaustedAt === 'number' ? m.creditExhaustedAt : null,
              // 来源：true = 用户手标（WorkBuddy 的 status 接口不返回额度状态，
              // 手标本质是猜测，可能误判），false = 上游真的 402/429 拒绝。
              manual: m.manual === true,
              manualUntil: typeof m.manualUntil === 'number' ? m.manualUntil : null,
              contextOverflowAt: typeof m.contextOverflowAt === 'number' ? m.contextOverflowAt : null,
              note: typeof m.note === 'string' ? m.note : '',
            }
          }
          limitCache = map
          limitFetchedAt = Date.now()
          return map
        })
        .catch(() => limitCache)
        .finally(() => { limitInFlight = null })
      return limitInFlight
    }

    function refreshBadges() {
      if (badgeInFlight) return badgeInFlight
      if (badgeCache !== null && Date.now() - badgeFetchedAt < REFRESH_MS) return Promise.resolve(badgeCache)
      badgeInFlight = fetchJson('/cost-tracker/models')
        .then(json => {
          // 宿主下发的可配置清单：档位/额度/峰谷/促销说明
          applyModelConfig(json)
          const ranked = json && Array.isArray(json.ranked) ? json.ranked : []
          const map = {}
          for (const m of ranked) {
            if (!m || !m.id) continue
            map[m.id] = {
              free: m.free === true,
              credits: m.credits ? String(m.credits) : '',
              badges: Array.isArray(m.badges) ? m.badges : [],
              contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
            }
          }
          // ⚠️ ranked 为空时回退到 modelCatalog。
          // ranked 依赖 credits.snapshot().models，而 WorkBuddy 登录态抖动、
          // 采样失败时它会是空数组 —— 那会让所有模型的「免费/常用」标签
          // 一起消失（用户 2026-10-21 报的「图标没了」就是这个）。
          // modelCatalog 用的是同一份数据但更宽松，至少能保住模型 id 清单，
          // 让 buildTags 的档位兜底逻辑还能跑。
          if (!ranked.length && json && Array.isArray(json.modelCatalog)) {
            for (const m of json.modelCatalog) {
              if (!m || !m.id) continue
              if (!map[m.id]) map[m.id] = { free: false, credits: '', badges: [], contextWindow: null, fallback: true }
            }
          }
          badgeCache = map
          badgeFetchedAt = Date.now()
          return map
        })
        .catch(() => badgeCache)
        .finally(() => { badgeInFlight = null })
      return badgeInFlight
    }

    /**
     * 拉取「我在每个模型上的累计消耗」。
     * 失败时保留旧值，不阻断标签与悬停说明的其他内容。
     */
    function refreshUsage() {
      return fetchJson('/cost-tracker/usage')
        .then(json => {
          if (json && json.ok && json.models && typeof json.models === 'object') {
            myUsage = json.models
          }
          return myUsage
        })
        .catch(() => myUsage)
    }

    function isWorkbuddy(provider) {
      const pid = String((provider && provider.id) || '')
      return pid.indexOf('workbuddy') !== -1
    }

    function tierOf(provider, model) {
      if (!isWorkbuddy(provider)) return null
      const id = String((model && model.id) || '')
      const meta = badgeCache && badgeCache[id]
      // 重型优先于免费/主力/常用：这是「警告」性质的身份，必须最显眼。
      // 免费模型也可能同时是重型（倍率 0 不放大成本，但 token 吃得多的
      // 模型响应慢、额度消耗快），此时仍标重型。
      if (HEAVY_MODELS.indexOf(id) !== -1) return 'heavy'
      if (meta && meta.free) return 'free'
      if (TIER_MAIN.indexOf(id) !== -1) return 'main'
      if (TIER_COMMON.indexOf(id) !== -1) return 'common'
      return 'rare'
    }

    /** 去掉 dsh-workbuddy-connect 拼进 name 的「 · x0.11 · 夜间免费」后缀 */
    function baseName(raw) {
      const s = String(raw || '')
      const i = s.indexOf(' · ')
      return i === -1 ? s : s.slice(0, i).trim()
    }

    /**
     * 同名变体的可区分显示名后缀（2026-11-05 WorkBuddy 更新）。
     *
     * 上游把 Hy4 拆成 hy4free（限时免费·每日赠额）与 hy4std（x0.29 标准版），
     * 把 Hy3 拆成 hy3（限时免费）与 hy3-x（x0.05 付费版）。**四个 ID 的 name
     * 完全相同**（都叫 "Hy4" / "Hy3"），baseName 又砍掉倍率后缀，下拉列表里
     * 就成了两个一模一样的「Hy4」、两个一模一样的「Hy3」——用户反馈
     * 「这两个模型在模型列表同时有两个」。它们确实是不同模型（计费档不同），
     * 不该合并，但必须能一眼区分。用 modelId 补一个后缀即可。
     */
    const DISPLAY_SUFFIX = {
      'hy4free': ' · 免费版',
      'hy4std': ' · 标准版',
      'hy3': ' · 免费版',
      'hy3-x': ' · 付费版',
    }

    /** 0.11x 倍率 */
    function fmtRate(credits) {
      const s = String(credits || '').trim()
      if (!s) return ''
      const m = s.match(/^x?([\d.]+)$/i)
      return m ? m[1] + 'x 倍率' : s
    }

    /** 数字紧凑显示：1234.5 → 1.2k */
    function fmtNum(n) {
      const v = Number(n)
      if (!isFinite(v) || v <= 0) return '0'
      if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
      if (v >= 10000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
      if (v >= 1000) return String(Math.round(v))
      return String(Math.round(v * 100) / 100)
    }

    /** token 数紧凑显示：2630956 → 2.63M */
    function fmtTokens(n) {
      const v = Number(n)
      if (!isFinite(v) || v <= 0) return '0 tokens'
      if (v >= 1000000) return (v / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M tokens'
      if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K tokens'
      return String(Math.round(v)) + ' tokens'
    }

    /**
     * 我在每个模型上的累计消耗。
     * 由宿主 /cost-tracker/usage 路由下发（按模型聚合）。
     * 悬停说明里显示「你已用：N 轮 · X 积分」，让用户知道这个模型
     * 对自己到底有多贵——这是选模型时最直接的依据。
     */
    let myUsage = {}

    /** 北京时间现在是否处于 deepseek 官方非高峰（5 折）时段 */
    function isOffPeakNow() {
      const d = new Date(Date.now() + 8 * 3600 * 1000)
      const hour = d.getUTCHours()
      const dow = d.getUTCDay()
      if (dow === 0 || dow === 6) return true
      return !((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))
    }

    /** 北京时间现在是否处于「夜间」时段（23:00–次日 8:00） */
    function isNightNow() {
      const d = new Date(Date.now() + 8 * 3600 * 1000)
      const hour = d.getUTCHours()
      return hour >= 23 || hour < 8
    }

    /** 组装标签 */
    function buildTags(tier, modelId, meta) {
      const tags = []

      const view = TIER_VIEW[tier]
      tags.push({ text: view.text, bg: view.bg, title: '使用频度分档' })

      // 促销：上游 badges 实时值（badge 文字本身即实时状态，不做时间窗硬编码）
      // ⚠️ deepseek 系（NIGHT_DISCOUNT 清单）例外：上游给的是「夜间折扣」，
      // 但它实际遵循的是官方峰谷规则——工作日 9-12/14-18 高峰原价，
      // 其余（含中午、晚间、周末、法定节假日全天）谷时 5 折。
      // 「夜间折扣」会让人以为只有半夜才打折，中午和晚间也打折却看不出来。
      // 2026-10-23 用户反馈「应该提示谷期和峰期，而不是夜间折扣」——
      // 所以这类模型跳过上游 badge，改走下面的峰谷推算。
      const badges = Array.isArray(meta.badges) ? meta.badges : []
        .filter((b) => NIGHT_DISCOUNT.indexOf(modelId) === -1
          || String(b).indexOf('折扣') === -1)
      for (const b of badges) {
        if (!b) continue
        const text = String(b)
        // 免费模型已有「免费」档位标签，冗余的免限字样跳过
        if (meta.free && (text.indexOf('免费') !== -1 || text.indexOf('限免') !== -1)) continue
        const bg = text.indexOf('免费') !== -1 ? '#0e7490'
          : text.indexOf('折扣') !== -1 ? '#7c3aed'
          : '#6d28d9'
        tags.push({ text, bg, title: text })
      }

      // 峰谷折扣：按官方峰谷规则推算（模型清单可配置）。
      // 注意**不能叫「夜间折扣」**——非高峰包含中午 12-14、18-次日 9 点、
      // 以及周末与法定节假日全天，夜间只是其中一段。
      if (NIGHT_DISCOUNT.indexOf(modelId) !== -1) {
        const offPeak = isOffPeakNow()
        tags.push({
          text: offPeak ? '谷时5折' : '高峰原价',
          bg: offPeak ? '#7c3aed' : '#9ca3af',
          title: '周一至周五 09:00–12:00、14:00–18:00 属高峰原价；中午、晚间与周末节假日为谷时 5 折',
        })
      }

      // 额度限制
      if (QUOTA_MODEL.indexOf(modelId) !== -1) {
        tags.push({ text: '额度限制', bg: '#0369a1', title: '每日赠送额度过期或用尽后转付费' })
      }

      return tags
    }

    /** 剩余时间人类可读 */
    function fmtLeftMs(ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '已恢复'
      const s = Math.floor(ms / 1000)
      const d = Math.floor(s / 86400)
      const h = Math.floor((s % 86400) / 3600)
      const m = Math.floor((s % 3600) / 60)
      if (d > 0) return d + ' 天 ' + h + ' 小时'
      if (h > 0) return h + ' 小时 ' + m + ' 分'
      if (m > 0) return m + ' 分'
      return s + ' 秒'
    }

    /** 精确到分钟的恢复时刻，例如「2026-10-20 18:07」 */
    function fmtUntil(ts) {
      try {
        const d = new Date(ts)
        const pad = (n) => String(n).padStart(2, '0')
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
          ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
      } catch { return '' }
    }

    /**
     * 悬停说明：把一个 WorkBuddy 模型的所有有用信息一次讲全。
     *
     * 为什么重写：以前只有「倍率 + 促销 + 可用状态」三行，且：
     *   - 上下文窗口（决定能塞多长的历史）一个字都不提
     *   - 「每天送多少免费额度」只有 hy3/step-5-preview 两个手写文案
     *   - 免费时段型模型（旧 hy4-preview，现已拆成 hy4free/hy4std）不显示时段就一句笼统的「免费」
     *   - 用户自己花了多少在这个模型上，完全不显示
     * 用户要求「每一个 workbuddy 模型都告诉我模型信息」，所以这里按
     * 统一模板输出，缺的字段自动跳过，不会出现空白行。
     *
     * 输出行序（有才显示）：
     *   1. 计费方式：免费 / x倍率（+当前时段是否免费/折扣）
     *   2. 上下文窗口
     *   3. 免费额度政策（夜间型给时段，每日赠额型给重置规则）
     *   4. 促销 / 峰谷说明
     *   5. 你在该模型上的累计消耗
     *   6. 可用状态：额度尽 / 限流 / 上下文溢出
     */
    function buildHoverLines(modelId, meta) {
      const lines = []
      const isNightFree = (meta.badges || []).some((b) => String(b).indexOf('夜间免费') !== -1)
      const isHeavy = HEAVY_MODELS.indexOf(modelId) !== -1

      // ---- 1) 计费方式 ----
      // 重型模型要把「倍率低但实际贵」讲清楚：用户看到 x0.08 会疑惑它为什么
      // 排在 x0.11 的模型后面。倍率是每 token 单价，这类模型每次塞的 token
      // 特别多，所以实际花费高得多。
      if (meta.free === true) {
        lines.push(isHeavy
          ? '免费（当前不消耗积分），但单次消耗的额度/耗时偏高'
          : '免费（当前不消耗积分）')
      } else if (isNightFree) {
        lines.push(isNightNow()
          ? '夜间免费中（23:00–次日 8:00）'
          : fmtRate(meta.credits) + '（仅 23:00–次日 8:00 免费）')
      } else if (isHeavy) {
        lines.push(fmtRate(meta.credits) + '，单次消耗高（长上下文/高思考，实际成本更高）')
      } else {
        lines.push(fmtRate(meta.credits) || '倍率未知')
      }

      // ---- 1b) 适用场景 ----
      // 正面描述「适合干什么」（用户 2026-10-22 明确要求不写负面评价）。
      // 内容来自公开评测与社区反馈，与 recommend.js 的 SUITABILITY 同步。
      const suit = SUITABILITY[modelId]
      if (suit) {
        lines.push('适合：' + suit)
      }

      // ---- 2) 上下文窗口 ----
      if (meta.contextWindow) {
        const k = Math.round(meta.contextWindow / 1000)
        lines.push('上下文 ' + k + 'K tokens（历史过长会被截断或报错）')
      }

      // ---- 3) 免费额度政策 ----
      // 夜间免费型：明确时段；每日赠额型：明确重置规则。
      // 两者都可能不在 QUOTA_MODEL 清单里（清单可配置），所以按特征判断而非查表。
      if (isNightFree) {
        lines.push('免费时段：每晚 23:00 — 次日 08:00（其余时段按倍率计费）')
      } else if (meta.free === true) {
        lines.push('每日赠送免费额度，当日用尽后需等次日 00:00 重置')
      }

      // ---- 4) 促销 / 峰谷说明 ----
      const desc = PROMO_DESC[modelId]
      if (desc) {
        lines.push(desc)
      } else if (NIGHT_DISCOUNT.indexOf(modelId) !== -1) {
        lines.push('周一至周五 09:00–12:00、14:00–18:00 属高峰原价；中午、晚间与周末节假日为谷时 5 折')
      } else if (meta.badges && meta.badges.length) {
        // badge 是上游实时状态（限时免费/夜间折扣/订阅优先/限时折扣…）。
        // 本地不编造时间窗——那些日期会过期且与上游不同步。
        // ⚠️ 已被第 3 段覆盖的「夜间免费」不再重复，否则同一信息出现多次。
        const extra = meta.badges
          .map(String)
          .filter((b) => !(isNightFree && b.indexOf('夜间免费') !== -1))
        if (extra.length) {
          lines.push(extra.join(' · '))
          // 2026-11-05：glm-5.2 等真实「夜间折扣」是**每日周期**促销
          // （每晚 23:00—次日 8:00 五折，discount.multiplier=0.5），
          // 不是限期活动——补准确时段，但别误报「结束后恢复原价」。
          // 上游 promo.hover 原文即「每晚 23:00—次日 8:00 积分限时立减，错峰用更省」。
          if (extra.some((b) => b.indexOf('夜间折扣') !== -1)) {
            lines.push('每晚 23:00 — 次日 08:00 积分 5 折，错峰用更省')
          }
          // 「⚠ 限时活动」只对真正有期限的促销（限时/限免/独家）生效。
          if (extra.some((b) => /限时|限免|独家/.test(b))) {
            lines.push('⚠ 限时活动：有期限限制，结束后恢复原价/按倍率计费，以官方公告为准')
          }
        }
      }

      // ---- 5) 用户在该模型上的累计消耗 ----
      const usage = myUsage && myUsage[modelId]
      if (usage) {
        const parts = []
        parts.push(usage.turns + ' 轮')
        if (usage.credits > 0) parts.push(fmtNum(usage.credits) + ' 积分')
        if (usage.cost > 0) parts.push('¥' + fmtNum(usage.cost))
        if (usage.tokens > 0) parts.push(fmtTokens(usage.tokens))
        if (parts.length > 1) lines.push('你已用：' + parts.slice(1).join(' · '))
      }

      // ---- 6) 可用状态 ----
      // ⚠️ 历史教训（2026-10-21）：这里原来只认「rateLimitedUntil 还没到」，
      // 于是手动标记 12 小时过期后，hy3 / step-5-preview 的「额度已用尽」
      // 提示**整条消失**——用户看到的就是「莫名就用完了，还没任何提示」。
      // 现在改成：quotaExhaustedAt / creditExhaustedAt 一经记录就长期展示，
      // 与「还有多久恢复」解耦；恢复时间只作为附加信息。
      const lim = (limitCache && limitCache[modelId]) || {}
      const now = Date.now()
      const until = lim.rateLimitedUntil
      const left = typeof until === 'number' ? until - now : null

      if (left !== null && left > 0) {
        // 免费模型 429 = 每日赠额用尽；付费模型 = 临时限流
        const label = meta.free ? '额度已用尽' : '已限流'
        const approx = lim.rateLimitedApprox ? '（估算）' : ''
        lines.push('⛔ ' + label + '：' + fmtUntil(until) + ' 恢复' + approx
          + '，还剩 ' + fmtLeftMs(left))
      } else if (lim.quotaExhaustedAt || lim.creditExhaustedAt) {
        // 恢复时间已过 / 从未给过：额度用尽的事实仍然有效。
        // 免费模型要等次日重置；积分不足型是钱的问题，要充值或换模型。
        if (lim.creditExhaustedAt) {
          lines.push('⛔ 积分/余额不足：请求已被上游拒绝，需充值或改用其他模型')
        } else {
          lines.push('⛔ 免费额度已用尽，等待每日重置后才能再用')
        }
      } else if (lim.rateLimited && left !== null && left <= 0) {
        lines.push('✅ 限流已结束，可正常使用')
      }

      // 手动标记一律附「可能不准」的免责说明。
      // ⚠️ 2026-10-21 的两次误报都源于此：用户 10/20 手标了 hy3 /
      // step-5-preview，之后这两个模型照样成功跑了 19 轮，
      // 而插件斩钉截铁地显示「额度尽」——用户看到的就是
      // 「你提示我用完了，但我还能对话」。
      if ((lim.quotaExhaustedAt || lim.creditExhaustedAt) && lim.manual) {
        lines.push('ℹ 以上为手动标记（上游不返回额度状态，仅供参考）；'
          + '24 小时后自动失效，也可在面板里手动清除')
      }

      if (lim.contextOverflowAt) {
        lines.push('⚠ 上次因上下文过长失败，请精简或新建任务')
      }

      return lines
    }

    /**
     * 模型项：模型名 + 内联标签；悬停显示两行说明。
     * **只在 placement === 'option'（下拉列表）时生效**，
     * 主界面（trigger / menu）原样返回，绝不改动。
     */
    /**
     * 悬停说明面板。
     *
     * 位置策略：**固定在模型列表右侧之外**，不跟随鼠标、不跟随当前模型项。
     * 这样无论悬停哪个模型，信息都出现在同一个地方，绝不遮挡列表本身。
     *
     * 为什么必须 portal：模型列表容器是 `position:fixed; overflow:hidden`
     * （内核 .menu 样式），插在列表项内部的内容会被裁掉或顶开下面的项。
     *
     * 如何找到「列表右边界」：从锚点（模型项）向上找最近的可滚动/定位祖先，
     * 也就是 .menu 容器；拿它的 getBoundingClientRect()。找不到就退回
     * 锚点自身位置。
     */
    function HoverTip({ anchorEl, lines }) {
      const tipRef = useRef(null)
      const [pos, setPos] = useState(null)

      /** 往上找模型列表容器（overflow hidden 的那个 .menu） */
      const findMenuRect = useCallback(() => {
        let el = anchorEl
        let best = null
        while (el && el !== document.body) {
          const style = window.getComputedStyle(el)
          if (style.position === 'fixed' && style.overflow === 'hidden') {
            best = el.getBoundingClientRect()
            break
          }
          el = el.parentElement
        }
        if (!best && anchorEl && anchorEl.getBoundingClientRect) {
          best = anchorEl.getBoundingClientRect()
        }
        return best
      }, [anchorEl])

      const place = useCallback(() => {
        const menuRect = findMenuRect()
        if (!menuRect) return
        const MARGIN = 10
        const el = tipRef.current
        const w = el ? el.offsetWidth : 300
        const hh = el ? el.offsetHeight : 100

        // 水平：贴列表右边界外；右侧放不下就贴左边界外
        let left = menuRect.right + 10
        if (left + w > window.innerWidth - MARGIN) left = menuRect.left - w - 10
        if (left < MARGIN) left = Math.min(Math.max(MARGIN, menuRect.right + 10), window.innerWidth - w - MARGIN)

        // 垂直：与列表顶部对齐（固定位置，不跟随具体模型项）
        let top = menuRect.top
        if (top + hh > window.innerHeight - MARGIN) top = window.innerHeight - hh - MARGIN
        if (top < MARGIN) top = MARGIN

        setPos({ left, top })
      }, [findMenuRect])

      React.useLayoutEffect(() => { place() }, [place])

      useEffect(() => {
        const onScroll = () => place()
        window.addEventListener('scroll', onScroll, true)
        window.addEventListener('resize', onScroll)
        return () => {
          window.removeEventListener('scroll', onScroll, true)
          window.removeEventListener('resize', onScroll)
        }
      }, [place])

      /**
       * 面板固定宽度、自适应高度。
       * 配色用深底浅字，和模型列表的浅底拉开对比，避免文字与背景融合。
       */
      const box = {
        position: 'fixed',
        zIndex: 10001,
        left: pos ? pos.left + 'px' : '-9999px',
        top: pos ? pos.top + 'px' : '-9999px',
        width: '300px',
        maxWidth: 'calc(100vw - 24px)',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '14px 16px',
        borderRadius: '10px',
        // 深色底：与列表的浅色背景强对比
        background: '#1f2937',
        border: '1px solid rgba(255,255,255,.16)',
        boxShadow: '0 10px 32px rgba(0,0,0,.35)',
        // 浅色字
        color: '#ffffff',
        fontSize: '18px',
        lineHeight: '26px',
        fontWeight: 600,
        pointerEvents: 'none',
        whiteSpace: 'normal',
      }

      const node = h('div', { ref: tipRef, style: box }, lines.map((ln, i) => {
        // 限流/失败提示行：红底高亮，和普通说明区分开
        if (typeof ln === 'string' && ln.indexOf('⚠') === 0) {
          return h('span', {
            key: 'l' + i,
            style: {
              marginTop: '4px',
              padding: '6px 9px',
              borderRadius: '6px',
              background: 'rgba(220,38,38,.18)',
              border: '1px solid rgba(248,113,113,.45)',
              color: '#fecaca',
              fontSize: '17px',
              lineHeight: '24px',
              fontWeight: 600,
            },
          }, ln)
        }
        return h('span', {
          key: 'l' + i,
          style: i === 0
            ? { fontWeight: 800, fontSize: '20px', lineHeight: '28px', color: '#ffffff' }
            : { color: '#e5e7eb', fontSize: '18px', lineHeight: '26px', fontWeight: 400 },
        }, ln)
      }))

      const reactDom = require('react-dom')
      if (reactDom && reactDom.createPortal && typeof document !== 'undefined' && document.body) {
        return reactDom.createPortal(node, document.body)
      }
      return node
    }

    // ======================================================================
    // 费用面板页面（sidebar.panellist 行点击后由宿主渲染进 main 区域）
    //
    // 这里用宿主主题令牌（--dsw-alias-*）而不是 widget.js 的硬编码深色，
    // 因为面板是宿主页面的一部分，必须跟随明/暗主题。
    // 数据全部来自 /cost-tracker/* 路由，与浮层同源，不会出现两份口径。
    // ======================================================================

    const PANEL_CSS = [
      // ⚠️ 必须有滚动：面板内容比一屏高（余额/记账/模型清单/编辑器/设置卡），
      // 早期只写 max-width 没有高度约束与 overflow，超出部分直接被裁掉，
      // 用户滚轮也滚不动，最底下的设置卡根本看不到。
      // 用 height:100% + min-height:0 + overflow-y:auto 撑满宿主给的面板区，
      // 让滚动发生在面板内部，而不是靠整个页面滚。
      '.dshctp-root{display:flex;flex-direction:column;gap:20px;padding:20px 24px;',
      '  box-sizing:border-box;width:100%;height:100%;min-height:0;',
      '  overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;',
      '  scrollbar-gutter:stable;',
      '  color:var(--dsw-alias-text-primary,inherit);font-size:13px;line-height:1.6}',
      // 滚动条样式：跟随主题，不让它看起来像外来的
      '.dshctp-root::-webkit-scrollbar{width:10px}',
      '.dshctp-root::-webkit-scrollbar-track{background:transparent}',
      '.dshctp-root::-webkit-scrollbar-thumb{background:#3d4553;',
      '  border-radius:6px;border:2px solid transparent;background-clip:content-box}',
      '.dshctp-root::-webkit-scrollbar-thumb:hover{background:#4f596a;',
      '  background-clip:content-box}',
      // 内容限宽并居中，超宽屏幕上不至于拉成一整行
      '.dshctp-inner{display:flex;flex-direction:column;gap:24px;width:100%;max-width:860px;',
      '  margin:0 auto;flex:0 0 auto}',
      '.dshctp-root h2{margin:0;font-size:16px;font-weight:700}',
      '.dshctp-root h3{margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:.04em;',
      '  color:var(--dsw-alias-text-secondary,#9ca3af);text-transform:uppercase}',
      // 卡片：黑底上用实色面 + 亮边框分层（不再靠半透明灰）
      '.dshctp-card{padding:14px 16px;border-radius:10px;',
      '  background:var(--dsw-alias-bg-layer-2,#1b1f27);',
      '  border:1px solid var(--dsw-alias-border-primary,#333a47)}',
      '.dshctp-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px 18px}',
      '.dshctp-kv{display:flex;align-items:baseline;justify-content:space-between;gap:10px}',
      '.dshctp-kv .k{color:var(--dsw-alias-text-secondary,#9ca3af);font-size:12px}',
      '.dshctp-kv .v{font-weight:700;font-variant-numeric:tabular-nums}',
      '.dshctp-kv .v.free{color:#3f9e72}',
      '.dshctp-kv .v.warn{color:var(--dsw-alias-state-error-primary,#d92d20)}',
      '.dshctp-sep{height:1px;background:var(--dsw-alias-border-primary,#333a47);margin:8px 0}',
      '.dshctp-tip{padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.55;',
      '  background:var(--dsw-alias-state-warning-primary,rgba(251,191,36,.12));',
      '  border:1px solid var(--dsw-alias-state-warning-primary,rgba(251,191,36,.35))}',
      '.dshctp-tip.bad{background:var(--dsw-alias-state-error-primary,rgba(217,45,32,.1));',
      '  border-color:var(--dsw-alias-state-error-primary,rgba(217,45,32,.32))}',
      '.dshctp-tip.good{background:rgba(30,107,72,.12);',
      '  border-color:rgba(45,138,95,.32)}',
      '.dshctp-models{display:flex;flex-direction:column;gap:8px}',
      '.dshctp-mrow{display:grid;grid-template-columns:1fr auto;gap:10px;align-items:start;',
      '  padding:9px 11px;border-radius:8px;',
      '  background:var(--dsw-alias-bg-layer-1,#151920);',
      '  border:1px solid var(--dsw-alias-border-primary,#2b323d)}',
      // 模型清单里的一行：更紧凑，不要每行都像卡片
      '.dshctp-mrow.tight{grid-template-columns:1fr;gap:0;padding:6px 9px;margin-bottom:3px;',
      '  background:transparent;border:none;',
      '  border-bottom:1px solid var(--dsw-alias-border-primary,#2b323d)}',
      '.dshctp-group{margin-bottom:14px}',
      '.dshctp-grouphd{display:flex;align-items:center;gap:6px;margin-bottom:6px;',
      '  padding-bottom:4px;border-bottom:1px solid var(--dsw-alias-border-primary,#333a47)}',
      '.dshctp-dot2{width:8px;height:8px;border-radius:50%;flex:none}',
      '.dshctp-mname{font-weight:700;word-break:break-all}',
      '.dshctp-mmeta{font-size:11px;color:var(--dsw-alias-text-secondary,#9ca3af);margin-top:2px}',
      '.dshctp-mnote{font-size:11px;margin-top:5px;white-space:pre-wrap;',
      '  color:var(--dsw-alias-text-secondary,#9ca3af)}',
      '.dshctp-pill{display:inline-block;padding:1px 7px;border-radius:4px;font-size:10px;',
      '  font-weight:700;letter-spacing:.06em;color:#fff;margin-right:5px}',
      '.dshctp-form{display:flex;flex-direction:column;gap:8px}',
      '.dshctp-form select,.dshctp-form textarea{width:100%;box-sizing:border-box;',
      '  padding:6px 8px;font-size:12px;font-family:inherit;border-radius:6px;',
      '  color:var(--dsw-alias-text-primary,inherit);',
      '  background:var(--dsw-alias-bg-base,transparent);',
      '  border:1px solid var(--dsw-alias-border-strong,#4a5464)}',
      '.dshctp-form textarea{min-height:64px;resize:vertical;line-height:1.55;white-space:pre-wrap}',
      '.dshctp-actions{display:flex;align-items:center;gap:8px;justify-content:flex-end}',
      // 按钮：实色底 + 比底面亮一档的边框。原先用透明灰，黑底上几乎看不见边缘。
      '.dshctp-btn{cursor:pointer;padding:5px 13px;font-size:12px;border-radius:6px;',
      '  font-weight:600;line-height:1.5;',
      '  border:1px solid var(--dsw-alias-border-strong,#4a5464);',
      '  background:var(--dsw-alias-bg-layer-3,#2a303c);',
      '  color:var(--dsw-alias-text-primary,#e6e9ef);',
      '  transition:background .12s,border-color .12s}',
      '.dshctp-btn:hover{background:#353d4c;border-color:#5d6879}',
      '.dshctp-btn:active{background:#232935}',
      // 选中/主操作：绿色实底，与未选中的深灰明确区分
      // 主按钮：2026-12-07 用户反馈「绿色太亮，伤眼」，故写死暗绿并去掉发光阴影。
      // 不用 var(--dsw-alias-state-success-primary) 是因为宿主令牌若存在会覆盖兜底值，
      // 改了兜底也不生效——这里必须确保颜色可控。
      '.dshctp-btn.primary{background:#1e6b48;',
      '  border-color:#2d8a5f;color:#eafff4}',
      '.dshctp-btn.primary:hover{background:#237a53;border-color:#37a071}',
      // 选中态（非主按钮）：用于筛选 chip，避免与两个主按钮抢视觉权重
      '.dshctp-btn.sel{background:var(--dsw-alias-bg-layer-3,#2a303c);',
      '  border-color:var(--dsw-alias-state-success-primary,#2d8a5f);',
      '  color:var(--dsw-alias-state-success-primary,#34d399)}',
      '.dshctp-btn.danger{background:#a72a2a;border-color:#d94a4a;color:#fff}',
      '.dshctp-hint{font-size:11px;color:var(--dsw-alias-text-secondary,#98a2b3);line-height:1.55}',
      // 提示开关（2026-12-07）：一行一项，左勾选框、中间名称、右侧灰说明
      '.dshctp-switches{display:flex;flex-direction:column;gap:2px}',
      '.dshctp-switch{display:flex;align-items:baseline;gap:8px;padding:6px 8px;min-height:44px;',
      '  border-radius:6px;cursor:pointer;font-size:13px;line-height:1.4}',
      '.dshctp-switch:hover{background:#222835}',
      '.dshctp-switch input[type=checkbox]{flex:0 0 auto;margin:0;cursor:pointer;width:14px;height:14px;align-self:center}',
      '.dshctp-sw-name{flex:0 0 auto;font-weight:500}',
      '.dshctp-sw-desc{flex:1 1 auto;font-size:11px;color:var(--dsw-alias-text-secondary,#9ca3af)}',
      '.dshctp-saved{font-size:11px;color:#3f9e72}',
      // ===== 2026-12-07 面板重排：建立视觉主体 =====
      '.dshctp-hero{padding:18px 16px 14px;border-radius:12px;',
      // 视觉主体：绿色只留一道细边表示「这是好消息」，不再用大面积绿渐变
      '  background:linear-gradient(180deg,rgba(30,107,72,.13),rgba(30,107,72,.02));',
      '  border:1px solid rgba(45,138,95,.4)}',
      '.dshctp-hero-label{font-size:11px;font-weight:700;letter-spacing:.08em;',
      '  color:var(--dsw-alias-text-secondary,#9ca3af);text-transform:uppercase}',
      '.dshctp-hero-num{font-size:32px;font-weight:800;line-height:1.15;margin:6px 0 2px;',
      '  font-variant-numeric:tabular-nums;letter-spacing:-.02em;color:#fff}',
      '.dshctp-hero-unit{font-size:13px;font-weight:600;opacity:.8;margin-left:4px}',
      '.dshctp-hero-sub{font-size:12px;color:var(--dsw-alias-text-secondary,#9ca3af);',
      '  display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:8px}',
      '.dshctp-hero-sub b{font-weight:700;color:#fff;font-variant-numeric:tabular-nums}',
      '.dshctp-hero-act{margin-top:12px;display:flex;align-items:center;gap:10px}',
      '.dshctp-hero-act .dshctp-btn{padding:7px 16px;font-size:13px;font-weight:600;border-radius:7px}',
      '.dshctp-inline{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 8px;font-size:13px}',
      '.dshctp-inline .sep{color:var(--dsw-alias-text-secondary,#9ca3af);opacity:.5}',
      '.dshctp-inline .v{font-weight:700;font-variant-numeric:tabular-nums;color:#fff}',
      // 折叠区：边框加亮 + 标题栏给底色，展开后内容区更深一档
      '.dshctp-fold{border:1px solid var(--dsw-alias-border-strong,#3a4352);',
      '  border-radius:10px;overflow:hidden;',
      '  background:var(--dsw-alias-bg-layer-1,#151920)}',
      '.dshctp-fold>summary{cursor:pointer;padding:11px 14px;font-size:12.5px;font-weight:700;',
      '  color:var(--dsw-alias-text-primary,#cfd6e0);list-style:none;user-select:none;',
      '  background:var(--dsw-alias-bg-layer-2,#1b1f27)}',
      '.dshctp-fold>summary::-webkit-details-marker{display:none}',
      '.dshctp-fold>summary::before{content:"▸ ";display:inline-block;margin-right:2px}',
      '.dshctp-fold[open]>summary::before{content:"▾ "}',
      '.dshctp-fold>summary:hover{background:#232935}',
      '.dshctp-fold[open]>summary{border-bottom:1px solid var(--dsw-alias-border-strong,#3a4352)}',
      '.dshctp-fold-body{padding:14px;background:var(--dsw-alias-bg-base,#0f1218)}',
      // 自定义气泡的数值输入区
      '.dshctp-custom{margin-top:8px;padding:10px 12px;border-radius:8px;',
      '  background:var(--dsw-alias-bg-layer-1,#151920);',
      '  border:1px dashed var(--dsw-alias-border-strong,#4a5464)}',
      '.dshctp-numrow{display:flex;flex-wrap:wrap;gap:10px;margin-top:6px}',
      '.dshctp-num{display:flex;align-items:center;gap:6px;font-size:12px;',
      '  color:var(--dsw-alias-text-secondary,#9ca3af)}',
      '.dshctp-num input{width:78px;box-sizing:border-box;padding:4px 6px;font-size:12px;',
      '  border-radius:6px;font-family:inherit;',
      '  color:var(--dsw-alias-text-primary,inherit);',
      '  background:var(--dsw-alias-bg-base,transparent);',
      '  border:1px solid var(--dsw-alias-border-strong,#4a5464)}',
      '.dshctp-num input:focus{outline:none;',
      '  border-color:#2d8a5f)}',
      '.dshctp-num span.dshctp-hint{margin-left:2px}',
      // —— 主动提示（常驻条 + 帧级气泡）——
      // 常驻条位于 conversation.input.dock（输入框上方），用宿主令牌配色
      '.dshctn-dock{display:flex;flex-direction:column;gap:4px;padding:2px 0;',
      '  align-items:flex-start}',
      '.dshctn-tip{display:inline-block;max-width:100%;box-sizing:border-box;',
      '  padding:5px 10px;border-radius:8px;font-size:12px;line-height:1.45;',
      '  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
      '  color:var(--dsw-alias-text-primary,inherit)}',
      '.dshctn-tip.warn{background:var(--dsw-alias-state-warning-primary,rgba(251,191,36,.12));',
      '  border:1px solid var(--dsw-alias-state-warning-primary,rgba(251,191,36,.35))}',
      '.dshctn-tip.bad{background:var(--dsw-alias-state-error-primary,rgba(217,45,32,.1));',
      '  border:1px solid var(--dsw-alias-state-error-primary,rgba(217,45,32,.32))}',
      '.dshctn-tip.ok{background:rgba(30,107,72,.14);',
      '  border:1px solid rgba(45,138,95,.3)}',
      // 免费模型可用性表格（v0.9.3）：语义变量 + 非颜色标记（✓/✗）
      '.dshctp-fm{width:100%;border-collapse:collapse;font-size:12px;line-height:1.5}',
      // 重点2：与 hero 并列的明度层，标题比普通卡片 h3 高一档（20 vs 12）
      '.dshctp-fm-hero{background:var(--dsw-alias-bg-layer-3,#222834);',
      '  border:1px solid var(--dsw-alias-border-strong,#3a4352)}',
      '.dshctp-fm-title{margin:0;font-size:20px;font-weight:800;line-height:1.2;letter-spacing:-.02em;',
      '  color:var(--dsw-alias-text-primary,#e6e9ef)}',
      '.dshctp-fm-sum{font-size:13px;font-weight:600;margin:0 0 12px;',
      '  color:var(--dsw-alias-text-primary,#e6e9ef)}',
      '.dshctp-fm th{text-align:left;font-size:12px;font-weight:600;white-space:normal;word-break:break-word;',
      '  color:var(--dsw-alias-text-secondary,#98a2b3);',
      '  padding:0 0 8px;border-bottom:1px solid var(--dsw-alias-border-primary,#333a47)}',
      '.dshctp-fm td{padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-primary,#333a47);word-break:break-word;',
      '  vertical-align:middle}',
      // 次级异常区：默认收起，不占主表高度
      '.dshctp-fm-sub{margin-top:12px;padding-top:12px;',
      '  border-top:1px solid var(--dsw-alias-border-primary,#333a47)}',
      '.dshctp-fm-sub summary{cursor:pointer;list-style:none;user-select:none;',
      '  font-size:12px;color:var(--dsw-alias-text-secondary,#98a2b3);min-height:44px;',
      '  display:flex;align-items:center}',
      '.dshctp-fm-sub summary::-webkit-details-marker{display:none}',
      '.dshctp-fm-sub summary::before{content:"▸ ";margin-right:6px}',
      '.dshctp-fm-sub[open] summary::before{content:"▾ "}',
      '.dshctp-fm-sub-body{padding:4px 0 0}',
      '.dshctp-fm-sub-row{display:flex;justify-content:space-between;gap:12px;',
      '  padding:6px 0;font-size:12px;line-height:1.5}',
      '.dshctp-fm-sub-row+.dshctp-fm-sub-row{border-top:1px solid var(--dsw-alias-border-primary,#333a47)}',
      '.dshctp-fm tr:last-child td{border-bottom:none}',
      '.dshctp-fm-ok{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:700;',
      '  color:var(--dsw-alias-state-success-primary,#34d399)}',
      '.dshctp-fm-bad{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:700;',
      '  color:var(--dsw-alias-state-error-primary,#f87171)}',
      '.dshctp-fm-why{margin-top:2px;font-size:11px;line-height:1.5;',
      '  color:var(--dsw-alias-text-secondary,#98a2b3)}',
      // 帧级气泡：位置/尺寸由 toastStyle() 以**内联样式**下发（用户可配），
      // 帧级气泡：位置/尺寸由 toastStyle() 以**内联样式**下发（用户可配），
      // 这里只留与位置无关的外观，避免两处 left/top 打架。
      // align-items 用 flex-start：多行文本从顶部起排，不会像 center 那样被裁。
      //
      // 配色按「类别」区分（用户要求「调成显眼的，把背景边框颜色做区分」）：
      //   spend   花积分 → 琥珀色背景 + 左侧竖条，提醒「这轮在花钱」
      //   free    免费   → 绿色背景，让人放心
      //   pending 未入账 → 红色背景，需要留意
      // 每类都同时改 背景/边框/文字色 三重信号，而不只是边框——
      // 只描边在深色主题下几乎看不出来。
      '.dshctn-float{display:inline-flex;align-items:flex-start;gap:6px;',
      '  border-radius:10px;line-height:1.45;font-weight:700;',
      '  white-space:normal;word-break:break-word;text-align:left;',
      '  box-shadow:0 8px 26px rgba(0,0,0,.38);',
      '  border-width:1px;border-style:solid;',
      '  border-left-width:4px;',          /* 左侧色条：最强的视觉区分 */
      '  color:var(--dsw-alias-text-primary,#f5f5f5);',
      '  background:var(--dsw-alias-bg-layer-2,#1f2430);',
      '  border-color:var(--dsw-alias-border-strong,#4a5464);',
      '  animation:dshctn-in .18s ease-out}',
      '@keyframes dshctn-in{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:none}}',
      // 花积分：琥珀警告色（文字也提亮，不只是边框）
      '.dshctn-float.spend{',
      '  background:rgba(120,66,18,.92);',
      '  border-color:rgba(251,191,36,.85);',
      '  border-left-color:#fbbf24;',
      '  color:#fef3c7}',
      // 免费：绿色
      '.dshctn-float.free{',
      '  background:rgba(20,83,45,.92);',
      '  border-color:rgba(52,211,153,.75);',
      '  border-left-color:#34d399;',
      '  color:#d1fae5}',
      // 未入账：红色
      '.dshctn-float.pending{',
      '  background:rgba(110,26,26,.92);',
      '  border-color:rgba(248,113,113,.8);',
      '  border-left-color:#f87171;',
      '  color:#fee2e2}',
      // 超阈值告警（v0.8.7）：比 spend 更重的红橙，带发光边框，
      // 与「普通消耗」区分开——用户说之前「颜色不够突出」。
      '.dshctn-float.alert{',
      '  display:flex;flex-direction:column;gap:0;align-items:stretch;',
      '  width:100%;box-sizing:border-box;',
      '  background:linear-gradient(135deg,rgba(150,28,22,.97),rgba(120,40,10,.97));',
      '  border-color:rgba(255,170,90,.95);',
      '  border-left-color:#ff7a45;',
      '  border-left-width:6px;',
      '  color:#fff1e6;',
      '  box-shadow:0 0 0 1px rgba(255,122,69,.35),0 10px 30px rgba(255,90,40,.35)}',
      '  .dshctn-float.alert .dshctn-alert-badge{',
      '  display:inline-block;padding:1px 6px;border-radius:4px;',
      '  background:rgba(255,122,69,.28);font-size:10px;font-weight:800;',
      '  letter-spacing:.4px}',
      // 普通信息
      '.dshctn-float.info{',
      '  background:rgba(31,36,48,.95);',
      '  border-color:rgba(127,127,127,.45);',
      '  border-left-color:#94a3b8}',
    ].join('')

    let panelCssMounted = false
    function mountPanelCss() {
      if (panelCssMounted) return
      try {
        if (typeof document === 'undefined') return
        if (document.getElementById('dshctp-css')) { panelCssMounted = true; return }
        const s = document.createElement('style')
        s.id = 'dshctp-css'
        s.textContent = PANEL_CSS
        ;(document.head || document.documentElement).appendChild(s)
        panelCssMounted = true
      } catch { /* 样式失败不影响功能 */ }
    }

    /** 面板数字格式：整数不留小数点 */
    function pNum(n) {
      const v = Number(n)
      if (!isFinite(v) || v <= 0) return '0'
      return v >= 100 ? String(Math.round(v)) : (Math.round(v * 100) / 100).toString()
    }

    function pTokens(n) {
      const v = Number(n)
      if (!isFinite(v) || v <= 0) return '0'
      if (v >= 1e6) return (v / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M'
      if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K'
      return String(Math.round(v))
    }

    /** 取一次 JSON；失败返回 null，由调用方兜底 */
    /**
     * 拉插件接口。
     *
     * ⚠️ opts 必须透传（2026-12-08 修）：以前这个函数只接一个参数，
     * 把第二个参数整个丢掉——写请求（save/set）全都变成 GET，
     * 服务端按读处理，什么都没保存，前端却显示「已保存」。
     * 这类「静默变成别的请求」的 bug 语法检查查不出来，
     * 只能靠实际调用对照服务端状态发现。
     */
    function pFetch(path, opts) {
      const init = {
        cache: 'no-store',
        headers: { accept: 'application/json' },
        ...(opts || {}),
      }
      // 合并头，不要因为传了 opts 就丢掉 accept
      init.headers = { accept: 'application/json', ...((opts && opts.headers) || {}) }
      return fetch(path, init)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
    }

    /** 主动建议条：拉一次 /recommend，把「该换模型了」这类话讲出来 */
    function RecoTip() {
      const [advice, setAdvice] = useState(null)
      useEffect(() => {
        let alive = true
        pFetch('/cost-tracker/recommend').then((j) => {
          if (alive && j && j.advice) setAdvice(j.advice)
        })
        return () => { alive = false }
      }, [])
      if (!advice || !advice.message) return null
      const cls = advice.level === 'switch' ? 'bad' : (advice.level === 'suggest' ? '' : 'good')
      const icon = advice.level === 'switch' ? '⚠ ' : (advice.level === 'suggest' ? '💡 ' : '✓ ')
      return h('div', { className: 'dshctp-tip ' + cls }, icon + advice.message)
    }

    function CostTrackerPanel() {
      mountPanelCss()
      const [summary, setSummary] = useState(null)
      const [ledger, setLedger] = useState(null)
      const [models, setModels] = useState(null)
      const [limits, setLimits] = useState(null)
      const [usage, setUsage] = useState(null)
      // 模型信息编辑器
      const [pick, setPick] = useState('')
      const [text, setText] = useState('')
      const [saved, setSaved] = useState('')
      // 手动结算状态
      const [reconciling, setReconciling] = useState(false)
      const [recoMsg, setRecoMsg] = useState('')
      // 前置插件（WorkBuddy 连接插件）状态：缺插件时面板顶部给出安装指引
      const [dep, setDep] = useState(null)

      // 派生值（2026-12-07 重排）：标题与折叠区要用同一份结论，
      // 分开算会出现「标题有 ⚠ 但没展开」这类不一致。
      const DEP_MISSING = !!(dep && dep.available === false)
      const UNSETTLED = !!(ledger && ledger.settlement && ledger.settlement.unsettled > 0)
      const dayCredits = Number((ledger && ledger.day || {}).workbuddyCredits) || 0
      const monCredits = Number((ledger && ledger.month || {}).workbuddyCredits) || 0
      const dayTurns = Number((ledger && ledger.day || {}).turns) || 0
      const lastSpent = (() => {
        const wb2 = (ledger && ledger.lastTurn && ledger.lastTurn.workbuddy) || null
        const v = Number(wb2 && wb2.spent)
        return Number.isFinite(v) ? v : 0
      })()

      const load = useCallback(() => {
        pFetch('/cost-tracker/summary').then(setSummary)
        pFetch('/cost-tracker/ledger').then(setLedger)
        pFetch('/cost-tracker/models').then(setModels)
        pFetch('/cost-tracker/dependency').then((j) => { if (j && j.ok) setDep(j.dependency) })
        pFetch('/cost-tracker/model-limits').then((j) => {
          if (j && j.ok) {
            const map = {}
            for (const m of j.models || []) map[m.id] = m
            setLimits(map)
          }
        })
        pFetch('/cost-tracker/usage').then((j) => {
          if (j && j.ok) setUsage(j.models || {})
        })
      }, [])

      useEffect(() => {
        load()
        const t = setInterval(load, 60000)
        return () => clearInterval(t)
      }, [load])

      // 选中模型变化时，把当前已保存的文案填进编辑框
      useEffect(() => {
        if (!pick) { setText(''); return }
        const notes = (models && models.modelNotes) || {}
        setText(typeof notes[pick] === 'string' ? notes[pick] : '')
      }, [pick, models])

      const save = useCallback(() => {
        if (!pick) return
        fetch('/cost-tracker/model-notes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: pick, value: text }),
        })
          .then((r) => r.json())
          .then((j) => {
            setSaved(j && j.ok ? '已保存' : '保存失败')
            setTimeout(() => setSaved(''), 2000)
            load()
          })
          .catch(() => setSaved('保存失败'))
      }, [pick, text, load])

      /**
       * 手动结算未结清轮次（面板「刷新积分」按钮）。
       * 服务端用当前余额与最早未结清轮次的基准相减，补记消耗并回写 totals。
       * 成功后重新拉数据，警告条会因 unsettled 归零而自动消失。
       */
      const reconcile = useCallback(() => {
        setReconciling(true)
        setRecoMsg('')
        fetch('/cost-tracker/reconcile', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
          .then((r) => r.json())
          .then((j) => {
            setRecoMsg(j && j.message ? j.message : (j && j.reason ? '结算失败：' + j.reason : '结算失败'))
            load()
          })
          .catch((e) => setRecoMsg('结算失败：' + (e && e.message ? e.message : '网络错误')))
          .then(() => { setReconciling(false); setTimeout(() => setRecoMsg(''), 8000) })
      }, [load])

      const db = summary && summary.deepseekBalance
      const al = summary && summary.aliyun
      const wb = summary && summary.workbuddy
      const ranked = (models && models.ranked) || []
      const notes = (models && models.modelNotes) || {}

      const kv = (k, v, cls) => h('div', { key: k, className: 'dshctp-kv' }, [
        h('span', { key: 'k', className: 'k' }, k),
        h('span', { key: 'v', className: 'v' + (cls ? ' ' + cls : '') }, v),
      ])

      // 外层 .dshctp-root 负责撑满 + 滚动，内层 .dshctp-inner 负责限宽居中。
      // 两层分开是因为在同一元素上同时做「撑满滚动」和「限宽居中」会互相干扰：
      // max-width 会让滚动条内缩，看起来像内容被截断。
      return h('div', { className: 'dshctp-root' }, [
        h('div', { key: 'inner', className: 'dshctp-inner' }, [
        h('h2', { key: 't' }, '费用追踪'),

        // ---- 前置插件缺失提示 ----
        // DSH 没有声明式插件依赖，只装本插件而不装 WorkBuddy 连接插件时，
        // 积分/模型/推荐全是空——以前只显示「—」，用户完全看不出原因。
        // 这里给出明确的安装指引 + 一键重新检测（装完插件点一下即可）。
        dep && dep.available === false
          ? h('div', { key: 'dep', className: 'dshctp-tip bad' }, [
              h('div', { key: 'txt', style: { fontWeight: 700 } },
                '⚠ 缺少前置插件：WorkBuddy 连接插件未安装'),
              h('div', { key: 'why', style: { marginTop: '4px', fontSize: '0.92em' } },
                '本插件的 WorkBuddy 积分、模型清单、倍率与省钱推荐，全部依赖 '
                + 'WorkBuddy 连接插件提供数据。未安装时这些功能不可用（不影响阿里云 / DeepSeek 官方的轮次统计）。'),
              h('div', { key: 'how', style: { marginTop: '4px', fontSize: '0.92em' } },
                '安装方式：在 DSH 插件市场搜索并安装「DSH Connect WorkBuddy」'
                + '（包名 dsh-connect-workbuddy，或旧版 dsh-workbuddy-connect），'
                + '装完重启 DSH。'),
              h('div', { key: 'act', className: 'dshctp-actions', style: { marginTop: '8px', justifyContent: 'flex-start' } }, [
                h('button', {
                  key: 're',
                  className: 'dshctp-btn',
                  type: 'button',
                  style: { minHeight: '44px' },
                  onClick: () => pFetch('/cost-tracker/dependency?force=1')
                    .then((j) => { if (j && j.ok) setDep(j.dependency) }),
                }, '装好了，重新检测'),
              ]),
            ])
          : null,

        // ============================================================
        // 2026-12-07 面板重排：建立视觉主体
        //
        // 用户原话：「主要按钮，或者主要的界面显示不够突出，换言之就是重点不够突出，
        // 需要总体重新排版设计费用界面」。
        //
        // 之前所有信息同权重平铺（余额/记账/开关同一张卡片），眼睛不知道该看哪。
        // 现在：今天已花 = 32px 大数字 + 主按钮紧跟其下；余额并成一行；
        // 阿里云轮次与说明文字全部下沉到折叠区。
        // ============================================================

        // ---- 视觉主体：今天已花 ----
        h('div', { key: 'hero', className: 'dshctp-hero' }, [
          h('div', { key: 'lb', className: 'dshctp-hero-label' }, '今天已花'),
          h('div', { key: 'num', className: 'dshctp-hero-num' }, [
            pNum(dayCredits),
            h('span', { key: 'u', className: 'dshctp-hero-unit' }, '积分'),
          ]),
          h('div', { key: 'sub', className: 'dshctp-hero-sub' }, [
            h('span', { key: 'm' }, ['本月 ', h('b', { key: 'mb' }, pNum(monCredits)), ' 积分']),
            h('span', { key: 't' }, ['今日 ', h('b', { key: 'tb' }, String(dayTurns)), ' 轮']),
            lastSpent > 0
              ? h('span', { key: 'l' }, ['本轮 ', h('b', { key: 'lb2' }, pNum(lastSpent)), ' 积分'])
              : null,
          ]),
          h('div', { key: 'act', className: 'dshctp-hero-act' }, [
            h('button', {
              key: 'rc',
              type: 'button',
              className: 'dshctp-btn primary',
              disabled: !!reconciling,
              title: '拉一次当前余额并结算本轮消耗',
              onClick: reconcile,
            }, reconciling ? '刷新中…' : '⟳ 刷新积分并结算'),
            recoMsg ? h('span', { key: 'm', className: 'dshctp-hint' }, recoMsg) : null,
          ]),
        ]),

        // ---- 重点2：免费模型可用性（与 hero 并列，首屏第二块）----
        h(FreeModelsCard, { key: 'freemodels' }),

        // ---- 异常提示（有就显示在主区，不藏折叠区）----
        DEP_MISSING
          ? h('div', { key: 'dep', className: 'dshctp-tip bad' }, [
              h('div', { key: 'txt', style: { fontWeight: 700 } },
                '⚠ 缺少「WorkBuddy 连接」插件，积分功能不可用'),
              h('div', { key: 'why', style: { marginTop: '4px', fontSize: '0.92em' } },
                '本插件通过它的 /usage 路由读余额。没装它，「今天已花」会一直是 0。'),
              h('div', { key: 'act', style: { marginTop: '8px' } }, [
                h('button', {
                  key: 're', type: 'button', className: 'dshctp-btn',
                  style: { minHeight: '44px' },
                  onClick: () => {
                    pFetch('/cost-tracker/dependency?force=1')
                      .then((j) => { if (j && j.ok) setDep(j.dependency) })
                  },
                }, '重新检测'),
              ]),
            ])
          : null,
        UNSETTLED
          ? h('div', { key: 'set', className: 'dshctp-tip bad' },
              '⚠ 最近 ' + ledger.settlement.recent + ' 轮里有 ' + ledger.settlement.unsettled
              + ' 轮积分未结清：该轮消耗未确认，累计可能偏低。')
          : null,

        // ---- 余额：一行紧凑显示（普通层级，位于两个重点之后）----
        h('div', { key: 'bal', className: 'dshctp-card' }, [
          h('h3', { key: 'h' }, '余额'),
          h('div', { key: 'i', className: 'dshctp-inline' }, [
            h('span', { key: 'ds' }, ['DeepSeek ',
              h('span', { key: 'v', className: 'v' },
                db && db.available != null ? '¥' + pNum(db.available) : (db && db.error ? '读不到' : '—'))]),
            h('span', { key: 's1', className: 'sep' }, '·'),
            h('span', { key: 'al' }, ['阿里云 ',
              h('span', { key: 'v', className: 'v' },
                al && al.calibratedBalance != null ? '¥' + pNum(al.calibratedBalance) : '—')]),
            h('span', { key: 's2', className: 'sep' }, '·'),
            h('span', { key: 'wb' }, ['WorkBuddy ',
              h('span', { key: 'v', className: 'v' },
                wb && wb.credits != null ? pNum(wb.credits) : '—'), ' 积分']),
          ]),
        ]),

        // ---- 按会话归因（v0.7.3）：回答「这个对话花了多少」----
        h(SessionCostCard, { key: 'bysession' }),

        // ---- 提示开关（用户主动要的，放主区）----
        h(NoticeSwitchesCard, { key: 'switches' }),

        // ---- 外观与高级（折叠）----
        h(Fold, { key: 'foldappear', fkey: 'appear', title: '外观与高级' }, [
          h(ToastPrefsCard, { key: 'toastprefs' }),
          // 阈值告警与外观放一起：都属于「怎么提醒我」的设置
          h('div', { key: 'alertsep', style: { marginTop: '16px', paddingTop: '14px',
            borderTop: '1px solid var(--dsw-alias-border-primary,#333a47)' } },
            h(AlertCfgCard, { key: 'alertcfg' })),
        ]),

        // ---- 说明与排查（折叠）----
        h(Fold, { key: 'folddiag', fkey: 'diag', title: '说明与排查' }, [
          h('div', { key: 'ali', className: 'dshctp-hint', style: { marginBottom: '8px' } },
            '阿里云：今天 ' + ((ledger && ledger.day || {}).turns || 0)
            + ' 轮、本月 ' + ((ledger && ledger.month || {}).turns || 0) + ' 轮。'
            + '它的 token 计费与本插件折算方式不一致，无法给出准确金额，故只统计轮次；'
            + '准确费用以阿里云控制台账单为准。'),
          h('div', { key: 'wbn', className: 'dshctp-hint' },
            (ledger && ledger.day && ledger.day.trackedBy === 'balance-delta'
              ? 'WorkBuddy 按「当日首末余额差」结算（含轮与轮之间的消耗），数值准确。'
              : 'WorkBuddy 当前按逐轮累加结算（轨迹不足时兜底），数值可能偏低。')),
          h('div', { key: 'snd', className: 'dshctp-hint', style: { marginTop: '8px', opacity: 0.8 } },
            '「本轮/今日」按每日 00:00（北京时间）切分。充值或发放权益的日子，'
            + '当日消耗会把充值额加回来，不会算成少花钱。'),
        ]),
        ]),
      ])
    }

    /**
     * 拖动预览的常驻位点（注册在 shell.overlay）。
     *
     * ⚠️ 为什么必须放 shell.overlay 而不是面板内：
     * 用户要「一边看对话一边调位置」，而费用面板会占满主区域、看不到对话。
     * shell.overlay 是宿主提供的**帧级浮动层**（渲染在所有列之上、独立于
     * 各列的滚动容器），注册进去后切到任何面板——包括对话——预览都还在，
     * 这样才谈得上「看着对话确定位置」。
     *
     * 只在用户选过「自定义」之后才显示，避免平时多一个碍事的框。
     */
    function ToastDragPreviewHost() {
      const [pref, setPref] = useState(() => readToastPref())
      useEffect(() => {
        const fn = (next) => setPref({ ...next, custom: { ...next.custom } })
        toastPrefListeners.add(fn)
        return () => { toastPrefListeners.delete(fn) }
      }, [])
      // 显式开关：用户可能只想用预设，不希望页面上老浮着一个框
      if (pref.editing !== true) return null
      return h(ToastDragPreview)
    }

    const inject = ['slots', 'locale']

    /**
     * 插件入口。
     *
     * ⚠️ 整个函数包在 try/catch 里：**前端插件抛异常会让 DSH 判定启动失败**，
     * 弹出「禁用第三方插件」恢复界面，把用户所有插件都清掉。
     * 代价是调试信息会丢，所以出错时打 console.error 而不静默。
     * 任何新代码都必须先跑一遍运行时验证（apply + 组件渲染），
     * 不能只靠 node --check —— 它查不出未定义标识符。
     */
    function apply(ctx) {
      try {
        applyInner(ctx)
      } catch (e) {
        try { console.error('[dsh-cost-tracker] apply failed:', e) } catch { /* 忽略 */ }
      }
    }

    function applyInner(ctx) {
      const namespace = 'cost-tracker'

      ctx.effect(
        () => ctx.locale.register(namespace, {
          zh: { 'tier.free': '免费', 'tier.main': '主力', 'tier.common': '常用', 'tier.rare': '少用' },
          en: { 'tier.free': 'free', 'tier.main': 'main', 'tier.common': 'common', 'tier.rare': 'rare' },
        }),
        'cost-tracker: dictionaries',
      )

      refreshBadges()
      // 限流状态也要拉：悬停说明里要显示「何时恢复」
      refreshLimits()
      // 累计消耗：悬停说明里显示「你已用：N 轮 · X 积分」
      refreshUsage()

      // 悬停说明里的倒计时需要持续刷新，30 秒重拉一次限流状态
      ctx.effect(() => {
        const t = setInterval(() => { refreshLimits(); refreshUsage() }, 30000)
        return () => clearInterval(t)
      }, 'cost-tracker: limits refresh')

      // ---- 左侧栏入口：与「扩展管理」等原生行并列 ----
      // 做法完全对齐官方插件市场 dshmarket 的 sidebar-entry：
      //   sidebar.panellist 注册一个图标行 + main 注册一个 panel，
      //   点击行由宿主 layout.selectPanel() 切换到我们的 panel。
      // 这是宿主公开契约里唯一支持的「一键打开一个页面」路径。
      //
      // ⚠️ 不再保留浮层兜底。历史上浮层（widget.js）带来两个反复出现的 bug：
      //   1) 桌面端 index-inject 表是启动期一次性收集，热重载/刷新常丢失
      //      → 「插件时不时消失」；
      //   2) 浮层自带的 💰 按钮会贴到侧栏账户行右端，与正式侧栏行**并存**，
      //      出现「瞬移到用户头像位置并覆盖头像」。
      // 侧栏行由本 client 半区在每次页面加载时重新注册，本就是稳定入口，
      // 浮层只会制造重复入口，故彻底移除。
      //
      // ⚠️ 三个注册点（模型标签 / 侧栏入口 / 主动提示）各自独立 try/catch：
      // 任一注册抛错都不许连累其他功能，更不许冒泡到 applyInner 之外。
      // 2026-10-21 的教训：单个 single-slot 的 priority 冲突，
      // 就让整个插件的钱袋和主动提示一起消失。
      try { registerSidebarEntry(ctx, namespace) } catch (e) {
        try { console.error('[dsh-cost-tracker] sidebar entry failed:', e) } catch { /* 忽略 */ }
      }
      try { registerCostNotices(ctx) } catch (e) {
        try { console.error('[dsh-cost-tracker] notices failed:', e) } catch { /* 忽略 */ }
      }
    }

    // ======================================================================
    // 主动提示：用户要的两件事
    //
    // 1.「当前模型不是最省钱的」→ 输入框上方常驻条 + 帧级气泡
    // 2.「本回合消耗多少积分」→ 回合结束后气泡 + 常驻条里的累计
    //
    // 实现方式（全部走宿主公开契约，不用 DOM hack）：
    //   - conversation.input.dock（list）：输入框上方的常驻条，属于当前会话
    //   - shell.overlay（list）：帧级浮动层，用于回合结束的瞬时气泡
    // 数据来源是已有的 /cost-tracker/* HTTP 路由，client 定时轮询。
    // ======================================================================

    /** 轮询间隔：提示要跟手，又不能把 host 打爆 */
    const NOTICE_POLL_MS = 8000

    /**
     * 共享数据：一个 poller 产出，两个位点订阅。
     * ⚠️ 必须是**模块作用域**变量：注册函数返回的组件（CostDockLive /
     * CostToastLive）在闭包外渲染，读不到 registerCostNotices 的局部变量。
     * 这一点被运行时测试抓到过：noticeShared 放在函数里时组件永远渲染成空。
     */
    let noticeShared = null
    const noticeListeners = new Set()
    // v1.0.3：当前打开的会话 id（由 conversation.input.dock 的 slot inject 提供）。
    // 只有「当前会话」的完成提示音才响，后台自动会话（角色/中间人）不响。
    let openConversationId = ''
    function subscribeNotices(fn) { noticeListeners.add(fn); return () => noticeListeners.delete(fn) }
    function notifyNotices() { noticeListeners.forEach((fn) => fn()) }

    /** 注册两个提示位点 */
    function registerCostNotices(ctx) {
      // 自诊断：把注册结果挂到 window 上，便于在真实浏览器里核对
      // （inspect 工具在本环境拿不到 occupants，只能让页面自己报）
      // ⚠️ 只初始化**自己负责**的两个字段。panellist / panel 归
      // registerSidebarEntry 管，这里若也置 'pending' 会把它的成功状态
      // 覆盖掉——2026-10-21 实测踩过：侧栏明明注册成功，诊断却显示 pending。
      const diag = (window.__dshCostTrackerDiag = window.__dshCostTrackerDiag || {})
      if (diag.dock === undefined) diag.dock = 'pending'
      if (diag.overlay === undefined) diag.overlay = 'pending'
      diag.lastTurn = 0
      diag.lastSession = ''
      diag.toast = null
      diag.adviceLevel = null

      ctx.effect(() => {
        let alive = true
        // 指纹：只有它变化才通知订阅者，避免无意义重渲染导致闪烁
        let lastFingerprint = ''
        const poll = () => {
          if (!alive) return
          pFetch('/cost-tracker/ledger').then((j) => {
            if (!alive || !j) return
            const lt = j.lastTurn
            const cur = lt && typeof lt.turn === 'number' ? lt.turn : 0
            // ⚠️ 必须按 sessionId + turn 组合判断「新回合」。
            // turn 是**单会话轮次号**而非全局序号：多会话并行时它会在各会话间
            // 跳（实测 19→177→20→178→21）。只用 cur !== prev 会有两个错：
            //   · 别的会话完成一轮 → 本界面也弹气泡（误触发）
            //   · 同一会话连续两轮 turn 相同 → 不弹（漏触发）
            // 所以 key 取「sessionId:turn」，只有它变了才算新回合。
            const key = lt ? (String(lt.sessionId || '') + ':' + cur) : ''
            // ⚠️ prevKey 必须保证是字符串，不能是 undefined。
            // 见下方 recommend 回调处对 noticeShared 兜底对象的说明：
            // 一旦 key 字段缺失，这里拿到 undefined 会让
            // `prevKey !== ''` 恒假，气泡永远不触发。
            const prevKey = noticeShared && typeof noticeShared.key === 'string' ? noticeShared.key : ''
            // 只有「上一轮基准已建立 且 组合 key 变了」才算新回合：
            // 首次 poll 只建基准不弹，避免每次开页面都重放历史气泡。
            // 阈值配置（v0.7.3）：60 秒拉一次就够，不必每轮 poll 都请求。
            // 放在 toast 判定之前，保证本轮就能用上最新阈值。
            try {
              const nowMs = Date.now()
              if (!noticeShared) noticeShared = { ledger: null, lastTurn: 0, key: '', toast: null, alertCfg: null, alertedAt: {} }
              if (!noticeShared.alertCfgAt || nowMs - noticeShared.alertCfgAt > 60000 || noticeShared.alertCfg === null) {
                noticeShared.alertCfgAt = nowMs
                pFetch('/cost-tracker/alerts').then((ac) => {
                  if (ac && ac.ok && ac.cfg) {
                    if (!noticeShared) noticeShared = { ledger: null, lastTurn: 0, key: '', toast: null, alertCfg: null, alertedAt: {} }
                    noticeShared.alertCfg = ac.cfg
                  }
                }).catch(() => {})
              }
            } catch { /* 阈值拉取失败按「无阈值」处理，不弹告警 */ }

            const hasBaseline = prevKey !== ''
            const isNewTurn = hasBaseline && key !== prevKey
            let toast = null
            if (cur > 0 && isNewTurn && lt) {
              const wb = lt.workbuddy || {}
              let text
              let kind = 'info'
              // ⚠️ allFree 必须**优先**于 reason 判断。
              // 实测（2026-10-22 23:12，旧 hy4-preview 夜间免费轮）：
              // 免费轮本来就该 spent=0，reason 于是落到 zero-pending，
              // 若先判 reason 就会显示「本轮积分未入账」——把没花钱的
              // 一轮说成账没算清，是误导。免费轮应直接说「本轮免费」。
              if (lt.allFree) {
                text = '本轮免费'
                kind = 'free'
              } else if (wb.reason === 'unconfirmed' || wb.reason === 'zero-pending') {
                text = '本轮未入账，稍后结算'
                kind = 'pending'
              } else if (Number(wb.spent) > 0) {
                text = '本轮消耗 ' + pNum(wb.spent) + ' 积分'
                if (Number(j.day && j.day.workbuddyCredits) > 0) {
                  text += '（今天累计 ' + pNum(j.day.workbuddyCredits) + '）'
                }
                kind = 'spent'
              }
              if (text) toast = { key: 'turn-' + cur + '-' + Date.now(), text, kind }

              // ---- 阈值告警（v0.7.9 改为独立气泡）----
              // v0.7.3~v0.7.7 时告警是「附加在本轮消耗气泡上」的一行。
              // 使用者 2026-12-13 要求关掉常规每轮气泡、只留异常提示，
              // 所以这里必须反过来：告警自己成一个 toast，不再依赖 toast 存在。
              try {
                const cfg = noticeShared && noticeShared.alertCfg
                if (cfg) {
                  const hits = []
                  const spent = Number(wb && wb.spent) || 0
                  const dayC = Number(j && j.day && j.day.workbuddyCredits) || 0
                  const monC = Number(j && j.month && j.month.workbuddyCredits) || 0
                  const t1 = Number(cfg.turnCredits) || 0
                  const t2 = Number(cfg.dayCredits) || 0
                  const t3 = Number(cfg.monthCredits) || 0
                  // 单轮超阈值已改由服务端队列（v0.8.5）负责，这里不再判，
                  // 否则同一轮会弹两次。日/月阈值仍在此处判断。
                  if (t2 > 0 && dayC > t2) hits.push('今天超 ' + pNum(t2))
                  if (t3 > 0 && monC > t3) hits.push('本月超 ' + pNum(t3))
                  if (hits.length) {
                    // 同一轮只追加一次：用 turn 号做去重键
                    const dedup = String(cur)
                    if (!noticeShared.alertedAt || noticeShared.alertedAt[dedup] !== true) {
                      if (!noticeShared.alertedAt) noticeShared.alertedAt = {}
                      noticeShared.alertedAt[dedup] = true
                      // 只保留最近 200 个去重键，避免无限增长
                      const keys = Object.keys(noticeShared.alertedAt)
                      if (keys.length > 200) {
                        for (const k of keys.slice(0, keys.length - 200)) {
                          delete noticeShared.alertedAt[k]
                        }
                      }
                      // 独立气泡，不受 showSpent 控制。
                      // 若这一轮已经有普通气泡（用户手动开了 showSpent），
                      // 不覆盖它 —— 改为把告警挂在它上面，两种情况都不丢信息。
                      if (toast) {
                        toast.warn = hits
                      } else {
                        toast = {
                          key: 'alert-' + cur + '-' + Date.now(),
                          text: '本轮消耗异常',
                          warn: hits,
                          kind: 'alert',
                        }
                      }
                    }
                  }
                }
              } catch { /* 告警失败不影响正常气泡 */ }
            }
            // ---- 服务端告警队列（v0.8.5）----
            // 不再用「poll 时 lastTurn 变了」判断超阈值：多会话并发时
            // lastTurn 只取 turns 最后一个元素，高消耗轮次会在 8s 间隔内被
            // 别的会话覆盖（实测 2026-12-15：44.61 / 10.66 都没弹）。
            // 服务端在 finalizeTurn 那时就入队，这里取一条、弹、回执。
            try {
              const pa = Array.isArray(j.pendingAlerts) ? j.pendingAlerts : []
              if (pa.length) {
                const a = pa[0]
                const lim = Number(a.limit) || 0
                const amt = Number(a.spent) || 0
                const who = String(a.sessionTitle || '').trim()
                  || ('会话 ' + String(a.sessionId || '').slice(0, 8))
                toast = {
                  key: 'alert-' + String(a.id),
                  text: '本轮消耗异常',
                  // 主信息：本轮多少 / 阈值多少 / 超出多少；哪句对话
                  spent: amt,
                  limit: lim,
                  sessionTitle: who,
                  turn: a.turn,
                  warn: [
                    '哪句对话：' + who,
                    '本轮 ' + pNum(amt) + ' 积分 · 阈值 ' + pNum(lim)
                      + ' · 超出 ' + pNum(Math.max(0, amt - lim)),
                  ],
                  kind: 'alert',
                }
                diag.alertQueued = pa.length
                try {
                  fetch('/cost-tracker/alerts/ack', {
                    method: 'POST',
                    headers: { accept: 'application/json', 'content-type': 'application/json' },
                    body: JSON.stringify({ ids: [a.id] }),
                  }).catch(() => {})
                } catch { /* 回执失败：下次 poll 还会看到这条，但 key 相同不会重复弹 */ }
              }
            } catch { /* 队列失败不影响正常气泡 */ }

            // 提示音（v0.9.0）：不再按 turn 响——一个会话 N 轮会响 N 次。
            // 改由服务端在「会话真正完成（含子智能体）」时入队 chimes，
            // 下面 poll 取一次响一声并 ack。
            // ---- 会话完成提示音队列（v0.9.0）----
            // 服务端在会话树（主+子智能体）全部 idle 后入队一次；
            // 这里每次 poll 取走并 ack，同一会话只响一声。
            try {
              pFetch('/cost-tracker/chimes').then((cj) => {
                if (!cj || !cj.ok || !Array.isArray(cj.chimes) || !cj.chimes.length) return
                // v1.0.3：只响「当前打开的会话」的完成提示音；
                // 后台自动会话（角色/中间人审查员等）不再打扰。
                const open = openConversationId || ''
                const match = open
                  ? cj.chimes.find((c) => {
                      const sid = String((c && c.sessionId) || '')
                      return sid !== '' && (sid === open || open.indexOf(sid) === 0)
                    })
                  : null
                // 提示音开关：默认关；用户开了才响（与设置面板一致）
                const pref = readToastPref()
                if (match && pref.soundOn === true) {
                  try { playNoticeSound({ ...pref, soundOn: true }) } catch { /* 忽略 */ }
                }
                // 队列里所有项一并回执，避免没响的旧项一直堆在队列里
                const ids = cj.chimes.map((c) => String((c && c.id) || '')).filter(Boolean)
                if (ids.length) {
                  try {
                    fetch('/cost-tracker/chimes/ack', {
                      method: 'POST',
                      headers: { accept: 'application/json', 'content-type': 'application/json' },
                      body: JSON.stringify({ ids }),
                    }).catch(() => {})
                  } catch { /* 回执失败下次还会看到，但 key 相同不重复 */ }
                }
              }).catch(() => {})
            } catch { /* 提示音队列失败不影响主流程 */ }

            // ⚠️ 必须用「合并」而不是「替换」：这里以前直接赋新对象，
            // 把 alertCfg / alertedAt / alertCfgAt / advice 全丢了。
            // 结果：下一次 poll 时 noticeShared.alertCfg === undefined，
            // 告警块 if (cfg) 恒假 —— 阈值告警永远不会触发
            // （实测 2026-12-15：单轮 44.61 超 20 阈值，无任何提示）。
            noticeShared = Object.assign(noticeShared || {}, {
              ledger: j,
              lastTurn: cur,
              key,
              toast: toast || (noticeShared ? noticeShared.toast : null),
            })
            // 诊断：把最近一次 poll 的结果挂上去，便于在控制台核对气泡是否触发
            diag.lastTurn = cur
            diag.lastSession = lt ? String(lt.sessionId || '') : ''
            diag.toast = toast ? (toast.kind + ': ' + toast.text) : null
            // ⚠️ 只在真有变化时通知订阅者。
            // 以前每 8 秒 poll 都无条件 notifyListeners()，即使数据完全没变，
            // 也会让常驻条/气泡重渲染一次 —— 用户看到的就是「时不时一闪一闪」。
            // 用 key + toast.key 做指纹，指纹不变就不通知。
            const fp = key + '|' + (toast ? toast.key : '')
            if (fp !== lastFingerprint) {
              lastFingerprint = fp
              noticeListeners.forEach((fn) => fn())
            }
          }).catch(() => {})
          pFetch('/cost-tracker/recommend').then((j) => {
            if (!alive || !j || !j.advice) return
            // ⚠️ 兜底对象必须带 key:''。
            // 两个请求是并发的，谁先返回不确定。若 recommend 先回来并在这里
            // 建了一个没有 key 字段的对象，下一次 ledger 回调读
            // `prevKey = noticeShared.key` 会得到 undefined，
            // 于是 `prevKey !== ''` 为 false → 永远进不了「新回合」分支
            // → toast 恒为 null → 气泡永远不显示。
            // （2026-10-22 实测：lastTurn 正确变 206，但 toast 一直是 null，
            //  用户反馈「再触发一次冒泡，我没看见」就是这个原因。）
            if (!noticeShared) noticeShared = { ledger: null, lastTurn: 0, key: '', toast: null, alertCfg: null, alertedAt: {} }
            const prevLevel = noticeShared.advice ? noticeShared.advice.level : ''
            const prevMsg = noticeShared.advice ? noticeShared.advice.message : ''
            noticeShared.advice = j.advice
            diag.adviceLevel = j.advice.level
            // 同样只在建议真的变了才通知，避免每 8 秒闪一次
            if (j.advice.level !== prevLevel || j.advice.message !== prevMsg) {
              noticeListeners.forEach((fn) => fn())
            }
          }).catch(() => {})

          // ---- 等待审批 / 回答 的提示 ----
          // Agent 停下来等审批时会静默阻塞，用户离开电脑就不知道卡住了。
          // 发现 seq 增加（新的等待出现）就响一声 + 弹常驻气泡。
          // seq 是单调递增计数器，比时间戳可靠（同毫秒多次也不会漏）。
          pFetch('/cost-tracker/pending').then((j) => {
            if (!alive || !j || !j.ok) return
            const p = j.pending
            if (!p) {
              // 等待已结束（审批完成或超时）→ 清掉气泡
              if (noticeShared && noticeShared.pending) {
                noticeShared.pending = null
                noticeListeners.forEach((fn) => fn())
              }
              return
            }
            const prevSeq = noticeShared && typeof noticeShared.pendingSeq === 'number'
              ? noticeShared.pendingSeq : 0
            if (!noticeShared) noticeShared = { ledger: null, lastTurn: 0, key: '', toast: null }
            noticeShared.pending = p
            diag.pending = p.kind + ': ' + p.title
            // 只有**新的**等待才响铃（同一等待不重复响）
            if (p.seq !== prevSeq) {
              noticeShared.pendingSeq = p.seq
              // 用独立开关 pendingSoundOn：即使消费气泡音关着，审批提醒也要响
              const _pref = readToastPref()
              if (_pref.pendingSoundOn !== false) {
                try { playNoticeSound({ ..._pref, soundOn: true }) } catch { /* 忽略 */ }
              }
              noticeListeners.forEach((fn) => fn())
            }
          }).catch(() => {})
        }
        poll()
        const t = setInterval(poll, NOTICE_POLL_MS)
        return () => { alive = false; clearInterval(t) }
      }, 'cost-tracker: notice poller')

      const subscribe = (fn) => { noticeListeners.add(fn); return () => noticeListeners.delete(fn) }

      // 常驻条（输入框上方）
      ctx.slots.inject('conversation.input.dock', () => {
        try {
          const off = ctx.slots.register({
            name: 'conversation.input.dock',
            id: 'dsh-cost-tracker-notice',
            order: 50,
            label: '费用提示',
            // v1.0.3：拿到当前打开的会话 id，用于只给当前会话响提示音
            inject: (sessionId) => ({ sessionId }),
          }, (slotProps) => h(CostDockLive, {
            subscribe,
            sessionId: (slotProps && slotProps.sessionId) || '',
          }))
          diag.dock = 'registered'
          return off
        } catch (e) {
          diag.dock = 'failed: ' + (e && e.message ? e.message : String(e))
          return () => {}
        }
      })

      // 帧级气泡（回合结束）
      ctx.slots.inject('shell.overlay', () => {
        try {
          const off = ctx.slots.register({
            name: 'shell.overlay',
            id: 'dsh-cost-tracker-toast',
            order: 60,
            label: 'dsh-cost-tracker',
          }, () => h(CostToastLive, { subscribe }))
          diag.overlay = 'registered'
          return off
        } catch (e) {
          diag.overlay = 'failed: ' + (e && e.message ? e.message : String(e))
          return () => {}
        }
      })

      // 拖动预览也挂在 shell.overlay：切换面板（包括回到对话）时它都还在，
      // 用户才能「看着对话调位置」。独立 id，与上面的瞬时气泡互不干扰。
      ctx.slots.inject('shell.overlay', () => {
        try {
          const off = ctx.slots.register({
            name: 'shell.overlay',
            id: 'dsh-cost-tracker-dragpreview',
            order: 55,
            label: 'dsh-cost-tracker 拖动预览',
          }, () => h(ToastDragPreviewHost))
          diag.dragPreview = 'registered'
          return off
        } catch (e) {
          diag.dragPreview = 'failed: ' + (e && e.message ? e.message : String(e))
          return () => {}
        }
      })
    }

    /** 订阅共享数据的常驻条 */
    function CostDockLive(props) {
      const [pref] = useState(() => readToastPref())
      const [, force] = useState(0)
      useEffect(() => {
        const off = props.subscribe(() => force((n) => n + 1))
        const onPref = () => force((n) => n + 1)
        toastPrefListeners.add(onPref)
        return () => {
          if (typeof off === 'function') off()
          toastPrefListeners.delete(onPref)
        }
      }, [props.subscribe])
      // v1.0.3：记录当前打开的会话 id（切换会话/离开会话时更新/清空）
      useEffect(() => {
        const sid = String(props.sessionId || '')
        openConversationId = sid
        return () => {
          if (openConversationId === sid) openConversationId = ''
        }
      }, [props.sessionId])
      // ⚠️ 常驻条默认关闭。
      // 2026-10-22 用户明确表示：建议不该显示在输入框上方（「不是气泡
      // 该有的位置」）。建议已并入气泡显示，这里默认不渲染；
      // 若用户确实想要输入框上方常驻，可在设置里打开。
      if (pref.dockAdvice !== true) return null
      // 共享对象在模块级，这里直接读（subscribe 触发重渲染）
      if (!noticeShared) return null
      const advice = noticeShared.advice
      // 常驻条里的「建议」与气泡的 showAdvice 同一个开关（统一语义：
      // 关了就哪里都不显示建议，不留一个藏在输入框上方）
      if (!advice || !advice.message || advice.level === 'ok') return null
      if (!noticeAllowed(pref, 'advice')) return null
      const cls = advice.level === 'switch' ? 'dshctn-tip bad' : 'dshctn-tip warn'
      const icon = advice.level === 'switch' ? '⚠ ' : '💡 '
      const nodes = [h('div', { key: 'adv', className: cls }, icon + advice.message)]
      if (noticeShared.toast && noticeAllowed(pref, noticeShared.toast.kind)) {
        const tk = noticeShared.toast.kind
        const tcls = (tk === 'spent' || tk === 'alert') ? 'dshctn-tip warn'
          : (tk === 'free' ? 'dshctn-tip ok' : 'dshctn-tip bad')
        const tw = noticeShared.toast.warn
        nodes.push(h('div', { key: noticeShared.toast.key, className: tcls },
          tw && tw.length
            ? ['🧾 ' + noticeShared.toast.text, h('div', { key: 'w', style: { fontSize: '11px', opacity: .85, whiteSpace: 'nowrap' } }, '⚠ ' + tw.join('   '))]
            : '🧾 ' + noticeShared.toast.text))
      }
      return h('div', { className: 'dshctn-dock' }, nodes)
    }

    /**
     * 该种类的提示是否被用户允许显示（2026-12-07 分类开关）。
     *
     * kind：spent（本回合消耗）/ free（免费）/ pending（等待入账）/ advice（省钱建议）
     * 关掉的种类**不渲染**，不是 display:none —— 不占位置也不跑副作用。
     * 缺字段时按「允许」处理：宁可多显示一条，也不要让提示静默消失
     * 而用户不知道为什么。
     */
    function noticeAllowed(pref, kind) {
      if (!pref) return true
      if (kind === 'spent') return pref.showSpent !== false
      if (kind === 'free') return pref.showFree === true
      if (kind === 'pending') return pref.showPending !== false
      if (kind === 'advice') return pref.showAdvice === true
      return true
    }

    /** 气泡种类 → 图标 */
    function iconOf(kind) {
      // alert 是 v0.7.9 新增的独立类型（超阈值告警），不受 showSpent 控制
      if (kind === 'alert') return '⚠ '
      return kind === 'spent' ? '🧾 ' : (kind === 'free' ? '✓ '
        : (kind === 'pending' ? '⏳ ' : 'ℹ '))
    }

    /** 订阅共享数据的帧级气泡：按设置的位置/尺寸显示，按时长自动消失（0=常驻） */
    function CostToastLive(props) {
      const [shown, setShown] = useState(null)
      const [off, setOff] = useState(false)
      // 独立「省钱建议」气泡：常驻、带关闭按钮，必须用户手动关掉。
      // 2026-10-22 用户明确要求：「这种重要的提示应该用气泡提示，然后常驻
      // 不会消失需要玩家点击确认才能关闭」。建议与「本轮消耗」解耦——
      // 消耗气泡按时长消失，建议气泡一直挂着直到用户确认。
      const [advShown, setAdvShown] = useState(null)
      const [advOff, setAdvOff] = useState(false)
      // 记录「用户关掉的是哪一次等待」（存 seq）：同一次不重弹，
      // 新的等待（seq 更大）仍会正常弹出。
      const [pendingOffSeq, setPendingOff] = useState(0)
      // 订阅设置变化：用户在面板里改完，下一个气泡立刻按新样式出现
      const [pref, setPref] = useState(() => readToastPref())
      useEffect(() => {
        const fn = (next) => setPref({ ...next })
        toastPrefListeners.add(fn)
        return () => { toastPrefListeners.delete(fn) }
      }, [])
      useEffect(() => {
        const unsub = props.subscribe(() => {
          // 消耗气泡
          if (noticeShared && noticeShared.toast && (!shown || noticeShared.toast.key !== shown.key)) {
            setShown(noticeShared.toast)
            setOff(false)
          }
          // 省钱建议：level 变了或文案变了才重新弹出（同一条不重复弹）
          const adv = noticeShared ? noticeShared.advice : null
          const key = adv && adv.level !== 'ok' ? (adv.level + '|' + adv.currentId + '|' + adv.message) : ''
          const prevKey = advShown ? (advShown.level + '|' + advShown.currentId + '|' + advShown.message) : ''
          if (key && key !== prevKey) {
            setAdvShown(adv)
            setAdvOff(false)
          }
        })
        return () => { if (typeof unsub === 'function') unsub() }
      }, [shown, advShown])
      useEffect(() => {
        if (!shown) return
        // durationMs === 0 → 常驻，不自动消失（下一条消息到来时才替换）
        if (!(Number(pref.durationMs) > 0)) return
        const t = setTimeout(() => setOff(true), Number(pref.durationMs))
        return () => clearTimeout(t)
      }, [shown, pref.durationMs])
      if (!shown || off) { /* 消耗气泡关了不影响建议气泡 */ }
      const advice = noticeShared ? noticeShared.advice : null
      // 省钱建议：默认关（用户 2026-12-07 明确要求），开关打开才渲染
      const adviceLive = advShown && !advOff && advice && noticeAllowed(pref, 'advice')
        && advice.level === advShown.level && advice.message === advShown.message
      const adviceCls = advice && advice.level === 'switch' ? 'dshctn-float spend' : 'dshctn-float info'

      // 等待审批 / 回答：直接从共享状态读，seq 变了就重新显示（用户可能
      // 关掉过一次，下一次新的等待还要再弹）。pendingOffSeq 记住「关掉的
      // 是哪一次」，避免同一次等待被关掉后又弹回来。
      const pending = noticeShared ? noticeShared.pending : null
      const pendingLive = pending && pending.seq !== pendingOffSeq ? pending : null

      // ⚠️ 子气泡必须**去掉 position:fixed**。
      // toastStyle(pref) 带 position:fixed + top/left，子元素一旦 fixed 就脱离
      // 文档流，外层 flex 的 gap/排列全部失效——两个气泡会按同一个 top/left
      // 叠在一起（2026-10-23 用户实测：建议气泡与消耗气泡重叠）。
      // 父容器 .dshctn-stack 已经是 fixed + flex column + gap，子元素用
      // position:'relative' 回归流内，由 flex 依次排列。
      const childStyle = { ...toastStyle(pref) }
      delete childStyle.position
      delete childStyle.top
      delete childStyle.left
      delete childStyle.right
      delete childStyle.bottom
      delete childStyle.transform
      delete childStyle.zIndex
      childStyle.position = 'relative'
      childStyle.width = '100%'
      childStyle.boxSizing = 'border-box'

      return h('div', {
        className: 'dshctn-stack',
        style: {
          position: 'fixed', zIndex: 99999,
          ...(pref.position === 'top-right' ? { top: '12px', right: '12px' }
            : (pref.position === 'bottom-right' ? { bottom: '12px', right: '12px' }
              : (pref.position === 'top-center' ? { top: '12px', left: '50%', transform: 'translateX(-50%)' }
                : (pref.position === 'custom'
                  ? { top: ((pref.custom || {}).y || 0) + 'px', left: ((pref.custom || {}).x || 0) + 'px' }
                  : { left: 'var(--dshctn-toast-left,272px)', top: '50%', transform: 'translateY(-50%)' })))),
          display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'stretch',
          pointerEvents: 'none',
          // 限制整叠气泡的最大宽度：子气泡 width:100% 会撑满这个容器，
          // 没有上限时会占满半个屏幕。
          // ⚠️ 告警要给足宽度（22px 大字 + 会话标题需要空间），
          // 且 maxWidth 用 min(...) 限制在视口内，避免窄窗口下溢出。
          maxWidth: (() => {
            const isAlert = !!(noticeShared && noticeShared.toast
              && noticeShared.toast.kind === 'alert')
            const base = (pref.custom || {}).width > 0 ? (pref.custom || {}).width
              : (pref.size === 'large' ? 420 : pref.size === 'small' ? 220 : 300)
            // 告警给足信息，但不再强拉到 340：小窗口下会挡住对话正文。
            const want = isAlert ? Math.min(Math.max(base, 280), 320) : base
            // 视口约束：不超过窗口，也不超过 45vw（窄窗口下别占半屏）
            return 'min(' + want + 'px, calc(100vw - 24px), 45vw)'
          })(),
        },
      }, [
        // ① 本轮消耗气泡（按时长自动消失，也可手动关闭）
        // 2026-12-07：原先只有文字没有关闭按钮，用户反馈「没有关闭悬浮窗
        // 提示的按钮」。补一个与下方建议/审批气泡一致的 × 按钮，点它立即
        // 隐藏（setOff(true)），下一条消息到来时仍会重新显示。
        shown && !off && noticeAllowed(pref, shown.kind)
          ? h('div', {
              key: 'toast',
              className: (shown.kind === 'alert') ? 'dshctn-float alert'
                : (shown.kind === 'spent' ? 'dshctn-float spend'
                  : (shown.kind === 'free' ? 'dshctn-float free'
                    : (shown.kind === 'pending' ? 'dshctn-float pending' : 'dshctn-float info'))),
              role: 'status',
              style: {
                ...childStyle,
                flexDirection: 'column', alignItems: 'stretch', pointerEvents: 'auto',
                // 告警块（v0.8.8）：子气泡继承了 toastStyle 的 maxWidth(300px)，
                // 20px 大字 + 会话名 + 徽标放不下会被挤压错位。放宽到 100%，
                // 由父容器 maxWidth（已按视口 min() 限制）兜底。
                ...(shown.kind === 'alert' ? { maxWidth: '100%', width: '100%' } : {}),
              },
            }, [
              h('div', { key: 'main', style: { display: 'flex', alignItems: 'flex-start', gap: '6px' } }, [
                h('div', { key: 'txt', style: { flex: 1, minWidth: 0 } }, [
                  // ⚠️ 告警（kind='alert'）单独排版：标题大字 + 数值行 + 说明行。
                  // 以前和其他气泡一样只有一行小字，用户说「太草率」。
                  shown.kind === 'alert'
                    ? h('div', { key: 'a', style: { minWidth: 0, maxWidth: '100%' } }, [
                        // 标题行：允许换行（窄气泡里「超阈值」徽标不会把整行撑出去）
                        h('div', { key: 't', style: { fontSize: '13px', fontWeight: 800,
                          letterSpacing: '.2px', display: 'flex', alignItems: 'center',
                          flexWrap: 'wrap', rowGap: '2px', columnGap: '4px', minWidth: 0,
                          whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: '18px' } },
                          ['⚠', h('span', { key: 'x' }, '本轮消耗异常'),
                            h('span', { key: 'b', className: 'dshctn-alert-badge' }, '超阈值')]),
                        (typeof shown.spent === 'number')
                          ? h('div', { key: 'v', style: { marginTop: '4px', fontSize: '20px',
                              fontWeight: 800, lineHeight: '24px', fontVariantNumeric: 'tabular-nums',
                              whiteSpace: 'nowrap', minWidth: 0 } },
                              pNum(shown.spent) + ' 积分')
                          : null,
                        (typeof shown.limit === 'number')
                          ? h('div', { key: 'l', style: { marginTop: '2px', fontSize: '11px',
                              opacity: .9, fontVariantNumeric: 'tabular-nums',
                              whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: '15px' } },
                              '阈值 ' + pNum(shown.limit) + ' 积分'
                              + (typeof shown.spent === 'number'
                                ? ' · 超出 ' + pNum(Math.max(0, shown.spent - shown.limit)) : ''))
                          : null,
                        shown.sessionTitle
                          ? h('div', { key: 's', style: { marginTop: '4px', fontSize: '11px',
                              opacity: .92, whiteSpace: 'normal', wordBreak: 'break-word',
                              overflowWrap: 'anywhere', lineHeight: '15px', maxHeight: '30px',
                              overflow: 'hidden' } },
                              '会话：' + shown.sessionTitle)
                          : null,
                      ])
                    : [
                        // 不做 nowrap+ellipsis（v0.7.8）：气泡自身有 maxWidth，
                        // 文字一长就被截成「…」比换行更糟。改为正常折行。
                        h('div', { key: 'm', style: { whiteSpace: 'normal', wordBreak: 'break-word' } },
                          iconOf(shown.kind) + shown.text),
                        (shown.warn && shown.warn.length)
                          ? h('div', {
                              key: 'w',
                              style: { marginTop: '3px', fontSize: '11px', opacity: .85,
                                fontVariantNumeric: 'tabular-nums', whiteSpace: 'normal',
                                wordBreak: 'break-word', lineHeight: '15px' },
                            }, '⚠ ' + shown.warn.join('   '))
                          : null,
                      ],
                ]),
                h('button', {
                  key: 'close',
                  type: 'button',
                  title: '关闭提示',
                  'aria-label': '关闭提示',
                  onClick: (e) => { e.stopPropagation(); setOff(true) },
                  style: {
                    flex: '0 0 auto', border: 'none', background: 'rgba(255,255,255,0.18)',
                    color: 'inherit', cursor: 'pointer', borderRadius: '4px',
                    width: '22px', height: '22px', lineHeight: '20px', fontSize: '14px',
                    padding: '0', textAlign: 'center',
                  },
                }, '×'),
              ]),
            ])
          : null,
        // ② 省钱建议气泡：常驻 + 手动关闭
        adviceLive
          ? h('div', {
              key: 'adv',
              className: adviceCls,
              role: 'alert',
              style: {
                ...childStyle, flexDirection: 'column', alignItems: 'stretch',
                pointerEvents: 'auto',
                borderWidth: '2px', borderStyle: 'solid',
              },
            }, [
              h('div', { key: 'row', style: { display: 'flex', alignItems: 'flex-start', gap: '6px' } }, [
                h('div', { key: 'txt', style: { flex: 1, fontWeight: 600 } },
                  (advice.level === 'switch' ? '⚠ ' : '💡 ') + advice.message),
                h('button', {
                  key: 'close',
                  type: 'button',
                  title: '知道了，关闭提示',
                  'aria-label': '关闭提示',
                  onClick: (e) => { e.stopPropagation(); setAdvOff(true) },
                  style: {
                    flex: '0 0 auto', border: 'none', background: 'rgba(255,255,255,0.18)',
                    color: 'inherit', cursor: 'pointer', borderRadius: '4px',
                    width: '22px', height: '22px', lineHeight: '20px', fontSize: '14px',
                    padding: '0', textAlign: 'center',
                  },
                }, '×'),
              ]),
            ])
          : null,
        // ③ 等待审批 / 回答 气泡：常驻 + 手动关闭
        // 这是「流程卡住了」的提示，优先级最高——Agent 停在那里等用户，
        // 不处理就永远不往下走。用醒目的琥珀/红色 + 明确的行动指引。
        pendingLive
          ? h('div', {
              key: 'pending',
              className: 'dshctn-float spend',
              role: 'alert',
              style: {
                ...childStyle, flexDirection: 'column', alignItems: 'stretch',
                pointerEvents: 'auto',
                borderWidth: '2px', borderStyle: 'solid',
                background: 'rgba(146,64,14,.95)',
                borderColor: '#fbbf24',
                borderLeftColor: '#fbbf24',
                color: '#fef3c7',
              },
            }, [
              h('div', { key: 'row', style: { display: 'flex', alignItems: 'flex-start', gap: '6px' } }, [
                h('div', { key: 'txt', style: { flex: 1, fontWeight: 700 } }, [
                  h('div', { key: 't' }, '⏸ ' + pendingLive.title),
                  pendingLive.detail
                    ? h('div', {
                        key: 'd',
                        style: { marginTop: '3px', fontSize: '0.9em', fontWeight: 400, opacity: 0.92 },
                      }, pendingLive.detail)
                    : null,
                  h('div', {
                    key: 'hint',
                    style: { marginTop: '4px', fontSize: '0.85em', fontWeight: 400, opacity: 0.8 },
                  }, '请回到对话窗口处理'),
                ]),
                h('button', {
                  key: 'close',
                  type: 'button',
                  title: '关闭提示',
                  'aria-label': '关闭提示',
                  onClick: (e) => { e.stopPropagation(); setPendingOff(pendingLive.seq) },
                  style: {
                    flex: '0 0 auto', border: 'none', background: 'rgba(255,255,255,0.2)',
                    color: 'inherit', cursor: 'pointer', borderRadius: '4px',
                    width: '22px', height: '22px', lineHeight: '20px', fontSize: '14px',
                    padding: '0', textAlign: 'center',
                  },
                }, '×'),
              ]),
            ])
          : null,
      ])
    }

    /**
     * 可拖动的气泡预览：直接在页面上拖主体移动、拖四角改大小。
     *
     * 为什么不用「手填 X/Y/宽/高」：那种方式要先在脑子里换算坐标，
     * 填完还得想象效果，用户实测评价是「太垃圾」。拖拽所见即所得，
     * 拖完松手即保存，是这个场景真正合适的交互。
     *
     * 实现要点：
     * - 拖动用 window 级 pointermove/pointerup 监听，而不是在被拖元素上，
     *   否则鼠标快速移动会脱离元素、拖拽中断。
     * - 用 Pointer Events 而不是 mouse 事件，触控板/触屏都能用。
     * - 拖动过程中只改本地 state（不写 localStorage），松手才落盘，
     *   避免每帧写存储。
     * - 四个角各自有独立的向左/向右、向上/向下的缩放逻辑；
     *   拖左上角时 left 与 width 要反向联动（这是最容易写错的地方）。
     * - 所有结果都夹在视口内，绝不把气泡拖出屏幕外。
     * - **10 秒无操作自动关闭**：预览是常驻浮层，浮久了会挡视线；
     *   用户调完往往就忘了关。任何拖动/缩放都会重置这个计时，
     *   所以「正在调」的时候绝不会被关掉。
     */
    const PREVIEW_IDLE_MS = 10000

    function ToastDragPreview() {
      const [pref, setPref] = useState(() => readToastPref())
      // 拖动中的临时几何，松手才写回持久化
      const [geo, setGeo] = useState(null)
      const [active, setActive] = useState(false)
      const dragRef = useRef(null)
      // 空闲计时器：每次交互重置
      const idleRef = useRef(null)

      /** 重置空闲计时；到点自动关掉预览（写 editing=false） */
      const bumpIdle = useCallback(() => {
        if (idleRef.current) { clearTimeout(idleRef.current); idleRef.current = null }
        idleRef.current = setTimeout(() => {
          idleRef.current = null
          writeToastPref({ editing: false })
        }, PREVIEW_IDLE_MS)
      }, [])

      // 挂载即开始计时；卸载时清掉，避免定时器泄漏
      useEffect(() => {
        bumpIdle()
        return () => {
          if (idleRef.current) { clearTimeout(idleRef.current); idleRef.current = null }
        }
      }, [bumpIdle])

      useEffect(() => {
        const fn = (next) => setPref({ ...next, custom: { ...next.custom } })
        toastPrefListeners.add(fn)
        return () => { toastPrefListeners.delete(fn) }
      }, [])

      const cur = geo || {
        x: pref.custom.x,
        y: pref.custom.y,
        width: pref.custom.width,
        // 高度 0 = 完全由内容决定：预览也要保持 0（不再兜底 120，
        // 否则高度永远锁在 120，用户设的「自适应」等于没生效）。
        height: pref.custom.height > 0 ? pref.custom.height : 0,
      }

      // 统一开始拖拽：mode 为 'move' 或四角之一 'nw'/'ne'/'sw'/'se'
      const startDrag = (mode) => (ev) => {
        try {
          ev.preventDefault()
          ev.stopPropagation()
        } catch { /* 忽略 */ }
        // 一开始拖就重置空闲计时：用户正在操作，绝不能被自动关闭
        bumpIdle()
        const begin = { ...cur }
        const startX = ev.clientX
        const startY = ev.clientY
        dragRef.current = { mode, begin, startX, startY }
        setActive(true)

        const onMove = (e) => {
          const d = dragRef.current
          if (!d) return
          // 拖动过程中每次移动都续期：手一直动着就不该被关
          bumpIdle()
          const dx = e.clientX - d.startX
          const dy = e.clientY - d.startY
          const b = d.begin
          // 视口边界：留 8px 余量，避免贴死后抓不住
          const vw = (window.innerWidth || 1200) - 8
          const vh = (window.innerHeight || 800) - 8
          let next = { ...b }

          if (d.mode === 'move') {
            next.x = clampNum(b.x + dx, 0, Math.max(0, vw - b.width), b.x)
            next.y = clampNum(b.y + dy, 0, Math.max(0, vh - b.height), b.y)
          } else {
            // 四角缩放。左/上边被拖动时，位置与尺寸反向联动：
            // 往左拖 → x 减小、width 增大；往右拖 → x 增大、width 减小。
            if (d.mode === 'se') {
              next.width = clampNum(b.width + dx, 120, 800, b.width)
              next.height = clampNum(b.height + dy, 40, 600, b.height)
            } else if (d.mode === 'sw') {
              const w = clampNum(b.width - dx, 120, 800, b.width)
              next.x = clampNum(b.x + (b.width - w), 0, vw, b.x)
              next.width = w
              next.height = clampNum(b.height + dy, 40, 600, b.height)
            } else if (d.mode === 'ne') {
              const h = clampNum(b.height - dy, 40, 600, b.height)
              next.y = clampNum(b.y + (b.height - h), 0, vh, b.y)
              next.height = h
              next.width = clampNum(b.width + dx, 120, 800, b.width)
            } else if (d.mode === 'nw') {
              const w = clampNum(b.width - dx, 120, 800, b.width)
              const h = clampNum(b.height - dy, 40, 600, b.height)
              next.x = clampNum(b.x + (b.width - w), 0, vw, b.x)
              next.y = clampNum(b.y + (b.height - h), 0, vh, b.y)
              next.width = w
              next.height = h
            }
            // 缩放后仍要保证整个气泡在视口内
            next.x = Math.min(next.x, Math.max(0, vw - next.width))
            next.y = Math.min(next.y, Math.max(0, vh - next.height))
          }
          setGeo(next)
        }

        const onUp = () => {
          const d = dragRef.current
          dragRef.current = null
          setActive(false)
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
          // 松手落盘：同时切到 custom 模式，真实气泡立刻用这套几何
          setGeo((g) => {
            if (g) {
              writeToastPref({ custom: g, position: 'custom', size: 'custom' })
            }
            return null
          })
          // 松手后重新开始计时：给用户 10 秒决定「继续调」还是「就这样」
          bumpIdle()
          void d
        }

        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
      }

      // 预览外观与真实气泡保持一致（同一套圆角/底色/边框/阴影/字号规则），
      // 只在外面加一圈虚线定位框和四个抓手，这样「拖出来的样子 = 最终样子」。
      // ⚠️ 字号规则必须与 toastStyle() 一致：**固定字号**（fontPx 或宿主字体），
      // 不再按宽高缩放；高度同样用 min-height 让内容自适应。
      const baseFont = pref.fontPx > 0 ? pref.fontPx : readHostFontSize()
      const fit = (() => {
        const padX = Math.max(8, Math.min(24, Math.round(cur.width / 20)))
        const padY = Math.max(5, Math.min(18, Math.round(baseFont * 0.7)))
        return { fontSize: baseFont + 'px', padding: padY + 'px ' + padX + 'px', lineHeight: 1.45 }
      })()

      const style = {
        position: 'fixed',
        left: cur.x + 'px',
        top: cur.y + 'px',
        width: cur.width + 'px',
        // 与真实气泡一致：默认高度完全由内容决定（不设 minHeight），
        // 只有开启「最小高度」时才用拖出的高度作为下限。
        minHeight: (pref.minHeightOn === true && cur.height > 0) ? cur.height + 'px' : undefined,
        boxSizing: 'border-box',
        zIndex: 13500,
        display: 'flex',
        // 纵向两行（与真实气泡一致：第1行消耗，第2行建议）
        flexDirection: 'column',
        alignItems: 'stretch',
        justifyContent: 'flex-start',
        cursor: active ? 'grabbing' : 'grab',
        userSelect: 'none',
        touchAction: 'none',
        // 与真实气泡同一套类别配色（预览示例用 spend 风格：最花哨，
        // 也最能让用户看清宽度和字号的观感）
        color: '#fef3c7',
        background: 'rgba(120,66,18,.92)',
        border: '1px solid rgba(251,191,36,.85)',
        borderLeft: '4px solid #fbbf24',
        fontWeight: 700,
        borderRadius: '10px',
        boxShadow: '0 8px 26px rgba(0,0,0,.38)',
        // 预览文案用 \n 分行，需要 pre-line 才生效
        whiteSpace: 'pre-line',
        textAlign: 'left',
        // min-height 方案下内容超高就增高，不需要滚动
        overflowY: 'visible',
        overflowX: 'hidden',
        ...fit,
      }

      // 定位框：贴在外层，用伪元素感的虚线描边标出可拖边界，
      // 但不影响气泡本身的观感
      const frameStyle = {
        position: 'fixed',
        left: (cur.x - 6) + 'px',
        top: (cur.y - 6) + 'px',
        width: (cur.width + 12) + 'px',
        height: (cur.height + 12) + 'px',
        boxSizing: 'border-box',
        zIndex: 13499,
        border: '1px dashed #2d8a5f',
        borderRadius: '16px',
        pointerEvents: 'none',
        opacity: active ? 0.95 : 0.55,
      }

      // 四角抓手：小圆点，hover 变实心，不抢视觉
      const handle = (corner, cursor, css) => h('div', {
        key: corner,
        onPointerDown: startDrag(corner),
        style: {
          position: 'absolute',
          width: '11px',
          height: '11px',
          cursor,
          background: 'var(--dsw-alias-bg-layer-1,#fff)',
          border: '2px solid #2d8a5f',
          borderRadius: '50%',
          boxShadow: '0 1px 3px rgba(0,0,0,.3)',
          touchAction: 'none',
          zIndex: 1,
          ...css,
        },
        title: '拖动改变大小',
      })

      return h('div', null, [
        h('div', { key: 'frame', style: frameStyle }),
        h('div', {
          key: 'preview',
          style,
          onPointerDown: startDrag('move'),
          title: '拖动移动位置',
        }, [
          h('span', { key: 't', style: { flex: 1, minWidth: 0 } },
            // 预览示例用**单行**文案：与最常见的气泡内容一致，
            // 拖出来的高度就是一行高，不会让真实气泡留出多余空白。
            '🧾 本轮消耗 2 积分'),
          handle('nw', 'nwse-resize', { left: '-5px', top: '-5px' }),
          handle('ne', 'nesw-resize', { right: '-5px', top: '-5px' }),
          handle('sw', 'nesw-resize', { left: '-5px', bottom: '-5px' }),
          handle('se', 'nwse-resize', { right: '-5px', bottom: '-5px' }),
        ]),
      ])
    }

    /**
     * 气泡外观设置（持久化到 localStorage）。
     *
     * 为什么要可配置：气泡固定在某个屏幕位置，而每个人的侧栏宽度、显示器
     * 尺寸、缩放比例都不同，写死的坐标对别人可能正好压在对话区上。
     *
     * 存储键独立于宿主，卸载插件不影响宿主任何数据；读失败一律退回默认值。
     */
    const TOAST_PREF_KEY = 'dsh-cost-tracker:toast-pref'
    const TOAST_PREF_DEFAULT = {
      // v0.8.9：默认从 'left' 改 'top-right'。
      // 旧的 left 定位是 left:272px + top:50%，正好压在对话正文区正中，
      // 用户 2026-12-15 反馈「弹窗遮挡对话内容」。右上角贴近边缘，不挡正文。
      position: 'top-right',   // left | top-right | bottom-right | top-center | custom
      size: 'normal',     // small | normal | large | custom
      durationMs: 6000,   // 停留时长
      // 自定义模式：位置（px，距视口左上）与宽高（px）
      custom: { x: 280, y: 0, width: 300, height: 0 },
      autoFit: false,     // 已废弃：字号不再随尺寸缩放（保留字段兼容旧配置）
      fontPx: 0,          // 气泡字号（px）；0 = 跟随 DSH 会话字体
      editing: false,     // 是否常驻显示可拖动预览（用户手动开关）
      dockAdvice: false,  // 是否在输入框上方常驻一条建议（默认关：建议已并入气泡）
      // —— 提示分类开关（2026-12-07 用户要求）——
      // 用户原话：「每一种弹窗都做一个开关...我想要计费的弹窗提示我花费多少积分，
      // 然后其他的弹窗我想关了」。关掉的种类**根本不渲染**，不是隐藏。
      // 默认值取舍：
      //   showSpent     开 —— 用户明确要保留「本回合花了多少积分」
      //   showAdvice    关 —— 用户 2026-12-07 明确说「默认关闭」
      //   showFree      关 —— 免费轮次本来没花费，弹出来只是噪音
      //   showPending   开 —— 「扣减尚未入账」是异常告警，不该静默
      // v0.7.9：默认关闭。使用者 2026-12-13 明确要求——
      // 常规每轮气泡有延迟、多个对话同时完成会一起弹，不如只留异常告警。
      // 想看的用户仍可在面板开关里打开。
      showSpent: false,
      showAdvice: false,
      showFree: false,
      showPending: true,
      // 是否启用「最小高度」：默认关 —— 高度完全由内容决定，
      // 这样一行字的气泡就只占一行高，不会因为拖动预览的高度留下空白。
      minHeightOn: false,
      // —— 音效 ——
      soundOn: false,     // 气泡出现时是否播放提示音（默认关，避免突然发声打扰）
      soundVol: 0.3,      // 音量 0–1
      soundKind: 'ping',  // ping（清脆短音）| coin（金币感）| soft（柔和）
      // 等待审批 / 回答 的提示音：**默认开**，独立于 soundOn。
      // 2026-10-23 用户要求：「等待审批也有提示音，提示我回来检查」——
      // 这是「流程卡住」的告警，和「花了多少积分」的气泡音性质不同，
      // 不能因为用户不想听消费提示音就一起静音了。
      pendingSoundOn: true,
    }

    // ======================================================================
    // 提示音：用 WebAudio 现场合成，不依赖任何音频文件。
    //
    // 为什么合成而不是加载 mp3：插件是 Junction 到 workspace 的，没有构建
    // 步骤也没有资源打包，外链音频在 file:// 或打包后容易失效。合成音零
    // 依赖、体积为零，且音色可以用振荡器精确控制。
    //
    // 浏览器自动播放策略：AudioContext 必须在用户手势后才能启动。
    // 气泡由用户的对话触发（属于手势链），通常可直接播放；若被挂起，
    // 这里会尝试 resume，失败则静默忽略——绝不因提示音让主流程报错。
    // ======================================================================
    let audioCtx = null
    function playNoticeSound(pref) {
      try {
        if (pref.soundOn !== true) return
        const vol = Math.max(0, Math.min(1, Number(pref.soundVol) >= 0 ? Number(pref.soundVol) : 0.3))
        if (vol <= 0) return
        const AC = window.AudioContext || window.webkitAudioContext
        if (!AC) return
        if (!audioCtx) audioCtx = new AC()
        if (audioCtx.state === 'suspended') { try { audioCtx.resume() } catch { /* 忽略 */ } }

        // 三种音色：都是一两个正弦音的短促组合，不刺耳
        const kind = String(pref.soundKind || 'ping')
        const now = audioCtx.currentTime
        const notes = kind === 'coin'
          ? [{ f: 880, t: 0, d: 0.09 }, { f: 1318.5, t: 0.08, d: 0.14 }]
          : kind === 'soft'
            ? [{ f: 523.25, t: 0, d: 0.18 }]
            : [{ f: 1046.5, t: 0, d: 0.1 }, { f: 1568, t: 0.06, d: 0.12 }]

        for (const n of notes) {
          const osc = audioCtx.createOscillator()
          const gain = audioCtx.createGain()
          osc.type = 'sine'
          osc.frequency.value = n.f
          // 指数衰减包络：起音快、尾音短，听起来像「叮」而不是「哔」
          const t0 = now + n.t
          gain.gain.setValueAtTime(0.0001, t0)
          gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, vol), t0 + 0.012)
          gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.d)
          osc.connect(gain)
          gain.connect(audioCtx.destination)
          osc.start(t0)
          osc.stop(t0 + n.d + 0.02)
        }
      } catch { /* 提示音失败绝不影响主流程 */ }
    }
    let toastPref = null
    const toastPrefListeners = new Set()

    /** 把任意值夹到 [min,max]，并保证是有限数 */
    function clampNum(v, min, max, dflt) {
      const n = Number(v)
      if (!Number.isFinite(n)) return dflt
      return Math.max(min, Math.min(max, Math.round(n)))
    }

    function readToastPref() {
      if (toastPref) return toastPref
      let v = { ...TOAST_PREF_DEFAULT, custom: { ...TOAST_PREF_DEFAULT.custom } }
      try {
        const raw = window.localStorage.getItem(TOAST_PREF_KEY)
        if (raw) {
          const o = JSON.parse(raw)
          if (o && typeof o === 'object') {
            if (typeof o.position === 'string') {
              // 旧默认 left = 屏幕中间压正文，是遮挡的根源。
              // 没在 UI 里提供「left」可选（只有拖动自定义），
              // 所以这里直接把旧的 left 迁移成 top-right。
              v.position = o.position === 'left' ? 'top-right' : o.position
            }
            if (typeof o.size === 'string') v.size = o.size
            if (Number(o.durationMs) >= 0) v.durationMs = Number(o.durationMs)
            if (typeof o.autoFit === 'boolean') v.autoFit = o.autoFit
            if (typeof o.editing === 'boolean') v.editing = o.editing
            if (typeof o.dockAdvice === 'boolean') v.dockAdvice = o.dockAdvice
            // 提示分类开关：缺字段一律回落默认值（旧 localStorage 没有这四项，
            // 若当成 false 会让所有气泡静默消失，用户以为插件坏了）
            for (const k of ['showSpent', 'showAdvice', 'showFree', 'showPending']) {
              if (typeof o[k] === 'boolean') v[k] = o[k]
            }
            if (typeof o.minHeightOn === 'boolean') v.minHeightOn = o.minHeightOn
            if (typeof o.soundOn === 'boolean') v.soundOn = o.soundOn
            if (typeof o.pendingSoundOn === 'boolean') v.pendingSoundOn = o.pendingSoundOn
            if (Number(o.soundVol) >= 0) v.soundVol = Math.max(0, Math.min(1, Number(o.soundVol)))
            if (typeof o.soundKind === 'string') v.soundKind = o.soundKind
            if (Number(o.fontPx) > 0) v.fontPx = clampNum(o.fontPx, 8, 40, 0)
            if (o.custom && typeof o.custom === 'object') {
              // 越界值一律夹回合法区间：手改 localStorage 或旧版本数据都不能
              // 让气泡飞到屏幕外（那样用户会以为插件坏了，却无从恢复）
              v.custom = {
                x: clampNum(o.custom.x, 0, 4000, TOAST_PREF_DEFAULT.custom.x),
                y: clampNum(o.custom.y, 0, 4000, TOAST_PREF_DEFAULT.custom.y),
                width: clampNum(o.custom.width, 120, 800, TOAST_PREF_DEFAULT.custom.width),
                height: clampNum(o.custom.height, 0, 600, TOAST_PREF_DEFAULT.custom.height),
              }
            }
          }
        }
      } catch { /* 读不到用默认 */ }
      toastPref = v
      return v
    }

    function writeToastPref(patch) {
      const cur = readToastPref()
      const next = { ...cur, ...(patch || {}) }
      if (patch && patch.custom) next.custom = { ...cur.custom, ...patch.custom }
      toastPref = next
      try { window.localStorage.setItem(TOAST_PREF_KEY, JSON.stringify(next)) } catch { /* 忽略 */ }
      toastPrefListeners.forEach((fn) => { try { fn(next) } catch { /* 忽略 */ } })
      return next
    }

    /** 读不到宿主字号令牌时的兜底（与 DSH 会话正文接近） */
    const FONT_FALLBACK = 14

    /**
     * 读宿主会话正文字号，让气泡默认与对话字体一致。
     *
     * 为什么要读：用户反馈「字体太小」。气泡原先写死 12.5px，
     * 而 DSH 会话正文用的是更大的字号，两者并排时气泡明显偏小。
     * 宿主把字号放在主题令牌里（--dsw-alias-font-size），
     * 通过一次探针元素读 computed style 拿到；读不到就用兜底 14px。
     * 结果做缓存，避免每次渲染都操作 DOM。
     */
    let hostFontCache = 0
    function readHostFontSize() {
      if (hostFontCache) return hostFontCache
      let v = 0
      try {
        if (typeof document !== 'undefined' && document.body) {
          const probe = document.createElement('div')
          probe.style.fontSize = 'var(--dsw-alias-font-size, 0px)'
          probe.style.position = 'absolute'
          probe.style.visibility = 'hidden'
          probe.style.pointerEvents = 'none'
          document.body.appendChild(probe)
          const cs = window.getComputedStyle(probe)
          const px = parseFloat(cs.fontSize)
          if (Number.isFinite(px) && px >= 8 && px <= 40) v = Math.round(px)
          try { probe.remove() } catch { /* 忽略 */ }
        }
      } catch { /* 读不到用兜底 */ }
      if (!v) v = FONT_FALLBACK
      hostFontCache = v
      return v
    }

    /**
     * 把偏好翻译成内联样式。
     *
     * 尺寸语义（2026-10-22 按用户要求重定，不再有 autoFit 缩放）：
     *   · 宽度：固定 = 你拖出来的横向尺寸
     *   · 高度：用 min-height，内容少时保持拖动高度，内容多时自动增高
     *   · 字号：固定 = pref.fontPx（数值）或宿主会话字体，绝不随宽高变化
     * 这样「一行字的气泡」不会撑成一整块空白，长文案也不会被裁掉或居中裁半。
     */
    function toastStyle(pref) {
      const p = pref.position || 'left'
      const base = { position: 'fixed', zIndex: 14000 }
      const custom = pref.custom || TOAST_PREF_DEFAULT.custom

      if (p === 'custom') {
        base.left = custom.x + 'px'
        base.top = custom.y + 'px'
      } else if (p === 'left') {
        base.left = 'var(--dshctn-toast-left,272px)'
        base.top = '50%'
        base.transform = 'translateY(-50%)'
      } else if (p === 'top-right') {
        base.right = '20px'
        base.top = '16px'
      } else if (p === 'bottom-right') {
        base.right = '20px'
        base.bottom = '20px'
      } else {
        base.left = '50%'
        base.top = '16px'
        base.transform = 'translateX(-50%)'
      }

      // 预设尺寸（保留给不想调字号的人）
      const presets = {
        small: { padding: '6px 10px', maxWidth: 220 },
        normal: { padding: '8px 12px', maxWidth: 300 },
        large: { padding: '12px 16px', maxWidth: 420 },
      }
      // ⚠️ 字号固定：要么用户设的数值，要么跟随宿主会话字体。
      // **不再按宽/高缩放**（旧的 autoFit 是 width/24 算字号）。
      // 用户明确要求：横向距离（宽度）由拖动确定，纵向随内容自适应；
      // 字号不该跟着气泡大小变，否则调大框反而字变小/变大，很难用。
      const fontSize = pref.fontPx > 0 ? pref.fontPx : readHostFontSize()
      let padding = '8px 12px'
      let width = null
      let minHeight = null

      if (pref.size === 'custom' || p === 'custom') {
        // 宽度固定（用户拖出来的横向尺寸）
        width = custom.width
        // ⚠️ 高度默认**完全由内容决定**，不设 min-height。
        // 上一版把拖动预览里拖出的高度当作 min-height，但预览的示例文案是
        // 两行（消耗 + 建议），于是单行真实气泡也被撑成两行高——
        // 用户反馈「气泡现在还是不止一行」就是这个原因（文案本身只有 16 字，
        // 按宽度算明明只占一行）。
        // 只有用户显式要求「最小高度」时才用 custom.height（见 minHeightOn）。
        minHeight = (pref.minHeightOn === true && custom.height > 0) ? custom.height : null
        const padX = Math.max(8, Math.min(24, Math.round(width / 20)))
        const padY = Math.max(5, Math.min(18, Math.round(fontSize * 0.7)))
        padding = padY + 'px ' + padX + 'px'
      } else {
        // 预设只决定「内边距与最大宽度」，字号统一由
        // pref.fontPx（用户数值）或宿主会话字体决定 —— 不再按档位写死。
        const s = presets[pref.size] || presets.normal
        padding = s.padding
        width = s.maxWidth
      }

      const out = {
        ...base,
        fontSize: fontSize + 'px',
        padding,
        maxWidth: width ? width + 'px' : undefined,
        width: width ? width + 'px' : undefined,
        boxSizing: 'border-box',
      }
      if (minHeight) {
        // ⚠️ 用 min-height 而不是 height：
        // 内容少 → 保持你拖的高度；内容多 → 自动向下增高，不被裁。
        // 用户要的就是「横向固定、纵向随内容自适应」。
        out.minHeight = minHeight + 'px'
        // 不再固定高度，因此不需要滚动条（增高即可容纳）
        out.overflowY = 'visible'
        out.overflowX = 'hidden'
        // 从顶部起排：先看到第一行，再往下是建议
        out.alignItems = 'flex-start'
      }
      // 始终允许换行 + 左对齐（宽度固定，长文案自然折行）
      out.whiteSpace = 'normal'
      out.textAlign = 'left'
      return out
    }

    /** 设置区：位置 / 尺寸 / 停留时长，含自定义坐标与宽高 */
    /**
     * 免费模型可用性卡片（v0.9.3）。
     * 一键 POST /cost-tracker/free-models，拿到 workbuddy-connect 池里
     * 所有账号对当前 0 倍率免费模型的真实探针结果（紧凑表格，一行一账号）。
     * 重点：哪些账号能用——绿/红 + ✓/✗ 双重标记，不单靠颜色。
     */
    function FreeModelsCard() {
      const [probe, setProbe] = useState(null)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      // v1.0.1：纯本地时钟，每 30 秒重算推算状态，不调任何接口
      const [nowTick, setNowTick] = useState(() => Date.now())
      useEffect(() => {
        const t = setInterval(() => setNowTick(Date.now()), 30000)
        return () => clearInterval(t)
      }, [])

      const load = useCallback(() => {
        pFetch('/cost-tracker/free-models')
          .then((j) => { if (j && j.ok) setProbe(j.probe || null) })
          .catch(() => {})
      }, [])
      useEffect(() => {
        load()
        // v1.0.2：60s 读一次本插件缓存（不碰上游），让服务端到期自动重测的结果及时显示
        const t = setInterval(load, 60000)
        return () => clearInterval(t)
      }, [load])

      const retest = useCallback(() => {
        if (busy) return
        setBusy(true); setErr('')
        pFetch('/cost-tracker/free-models', { method: 'POST' })
          .then((j) => {
            if (j && j.ok) { setProbe(j); setErr('') }
            else setErr((j && j.error) || '重测失败')
          })
          .catch((e) => setErr(String((e && e.message) || e)))
          .finally(() => setBusy(false))
      }, [busy])

      const rows = (probe && Array.isArray(probe.rows)) ? probe.rows : []
      const models = (probe && Array.isArray(probe.models)) ? probe.models : []
      const isNew = models.length > 0
      const stamp = probe && probe.at ? new Date(probe.at).toLocaleTimeString('zh-CN', { hour12: false }) : ''

      /** 从结构化 resetAt 或报错原文提取恢复时刻（ms） */
      const resetAtOf = (cell) => {
        const msg = String((cell && cell.message) || '')
        const parsed = /(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?/.exec(msg)
        return Number(cell && cell.resetAt) || (parsed
          ? new Date(+parsed[1], +parsed[2] - 1, +parsed[3], +parsed[4], +parsed[5], +(parsed[6] || 0)).getTime()
          : 0)
      }
      /** 按当前时间推算：限流已过恢复时刻 → 应已恢复（推算），不再打接口 */
      const effectiveOf = (cell, now) => {
        if (cell && cell.outcome === 'rate-limited') {
          const at = resetAtOf(cell)
          if (at > 0 && at <= now) return { ...cell, outcome: 'recovered', recoveredAt: at }
        }
        return cell || {}
      }

      const outcomeText = (o) => {
        switch (o) {
          case 'ok': return '✓ 可用'
          case 'recovered': return '✓ 应已恢复（推算）'
          case 'rate-limited': return '✗ 被限流'
          case 'not-allowed': return '✗ 不允许'
          case 'credential-rejected': return '✗ 凭证失效'
          case 'gateway-rejected': return '✗ 网关拒绝'
          case 'out-of-credit': return '✗ 积分耗尽'
          case 'empty-response': return '✗ 无内容'
          case 'unavailable': return '✗ 连不上'
          default: return '✗ ' + String(o || '不可用')
        }
      }

      /** 把上游长报错折成一句人话，完整原文留在 title 里（v0.9.8 / v1.0.1） */
      const friendlyWhy = (cell, now) => {
        const msg = String((cell && cell.message) || '')
        const o = cell && cell.outcome
        if (o === 'recovered') {
          const at = Number(cell.recoveredAt) || 0
          return at > 0 ? '原 ' + new Date(at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
            + ' 到期 · 测于 ' + stamp : '按恢复时间推算'
        }
        if (o === 'rate-limited') {
          const at = resetAtOf(cell)
          if (at > 0) {
            const d = new Date(at)
            const sameDay = d.toDateString() === new Date(now).toDateString()
            const clock = d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
            const day = sameDay ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' '
            const mins = Math.max(0, Math.round((at - now) / 60000))
            const left = mins >= 60 ? '约 ' + Math.round(mins / 60) + ' 小时后' : mins + ' 分钟后'
            return day + clock + ' 恢复（' + left + '）'
          }
          return '被限流，等恢复或换模型'
        }
        if (o === 'not-allowed') return '该账号类型不允许此模型'
        if (o === 'credential-rejected') return '凭证失效，需重新登录'
        if (o === 'gateway-rejected') return '网关边缘拒绝，非凭证问题'
        if (o === 'out-of-credit') return '积分耗尽'
        if (o === 'empty-response') return 'HTTP 200 但无内容'
        if (o === 'unavailable') return '连不上上游'
        return msg.length > 26 ? msg.slice(0, 26) + '…' : msg
      }

      // 主表只列「可用 / 被限流」账号；凭证失效、网关拒绝、不允许等收进次级折叠
      const isMainOutcome = (o) => o === 'ok' || o === 'recovered' || o === 'rate-limited'
      const rowOutcome = (r, now) => {
        for (const m of models) {
          const c = effectiveOf(r && r.cells && r.cells[m], now)
          if (isMainOutcome(c.outcome)) return c.outcome
        }
        return ''
      }
      const mainRows = isNew ? rows.filter((r) => rowOutcome(r, nowTick) !== '') : []
      const subRows = isNew ? rows.filter((r) => rowOutcome(r, nowTick) === '') : []

      return h('div', { className: 'dshctp-card dshctp-fm-hero' }, [
        h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' } }, [
          h('h3', { key: 't', className: 'dshctp-fm-title' }, '免费模型可用性'),
          h('button', {
            key: 're', type: 'button', className: 'dshctp-btn primary',
            disabled: busy, onClick: retest,
            style: { marginLeft: 'auto', minHeight: '44px', minWidth: '96px' },
          }, busy ? '正在测…' : '⟳ 一键重测'),
        ]),
        // 汇总行：每个免费模型一眼看清可用数
        isNew && rows.length
          ? h('div', { key: 'sum', className: 'dshctp-fm-sum' },
              models.map((m) => {
                const ok = rows.filter((r) => {
                  const e = effectiveOf(r && r.cells && r.cells[m], nowTick).outcome
                  return e === 'ok' || e === 'recovered'
                }).length
                return m + ' ' + ok + '/' + rows.length
              }).join(' · ') + (stamp ? ' · 测于 ' + stamp : ''))
          : null,
        // 首次使用 / 空状态（v1.0.9：只保留右上角一个测试按钮）
        !probe && !busy && !err
          ? h('div', { key: 'empty', className: 'dshctp-hint' },
              '还没有探测结果。点右上角「⟳ 一键重测」自动识别全部账号与当前限时免费模型。')
          : null,
        // 加载中
        busy
          ? h('div', { key: 'load', className: 'dshctp-hint' }, '正在测全部账号 × 免费模型，请稍候…')
          : null,
        // 出错
        err
          ? h('div', { key: 'err', className: 'dshctp-tip bad' },
              '探测失败：' + err + '。请确认 WorkBuddy 连接插件正常，再点「一键重测」。')
          : null,
        // 无免费模型
        isNew && rows.length === 0
          ? h('div', { key: 'none', className: 'dshctp-hint' },
              probe.note || '当前没有可用的登录账号或 0 倍率免费模型。')
          : null,
        // 主表：只列「可用 / 被限流」账号，一行一账号，N 列免费模型
        isNew && mainRows.length
          ? h('table', { key: 'tb', className: 'dshctp-fm' }, [
              h('thead', { key: 'th' }, h('tr', null, [
                h('th', { key: 'a' }, '账号'),
                ...models.map((m) => h('th', { key: 'm' + m, style: { textAlign: 'right' } }, m)),
              ])),
              h('tbody', { key: 'tb2' }, mainRows.map((r, i) => h('tr', { key: 'r' + (r && r.accountId || i) }, [
                h('td', { key: 'a' }, h('div', null,
                  h('div', { key: 'n', style: { fontWeight: 600 } }, r && r.accountName || '未命名'))),
                ...models.map((m) => {
                  const cell = effectiveOf(r && r.cells && r.cells[m], nowTick)
                  const ok = cell.outcome === 'ok' || cell.outcome === 'recovered'
                  const why = cell.outcome === 'ok' ? ''
                    : ((cell.source === 'error' ? '报错推断 · ' : '') + friendlyWhy(cell, nowTick))
                  const full = String(cell.message || '')
                  return h('td', { key: 'c' + m, style: { textAlign: 'right' } },
                    h('div', null, [
                      h('span', { key: 'v', className: ok ? 'dshctp-fm-ok' : 'dshctp-fm-bad' },
                        outcomeText(cell.outcome)),
                      why ? h('div', { key: 'w', className: 'dshctp-fm-why', title: full || why }, why) : null,
                    ]))
                }),
              ]))),
            ])
          : null,
        // 次级：异常账号收在折叠区，不占主表高度
        subRows.length
          ? h('details', { key: 'sub', className: 'dshctp-fm-sub' }, [
              h('summary', { key: 's' }, '另有 ' + subRows.length + ' 个异常账号（凭证失效 / 网关拒绝 / 不允许）'),
              h('div', { key: 'b', className: 'dshctp-fm-sub-body' },
                subRows.map((r, i) => {
                  const cells = models.map((m) => effectiveOf(r && r.cells && r.cells[m], nowTick))
                  const first = cells.find((c) => !isMainOutcome(c.outcome)) || cells[0]
                  return h('div', { key: 'r' + (r && r.accountId || i), className: 'dshctp-fm-sub-row' }, [
                    h('span', { key: 'n' }, (r && r.accountName || '未命名') + ' · ' + outcomeText(first.outcome)),
                    h('span', { key: 'w', className: 'dshctp-fm-why' }, friendlyWhy(first, nowTick)),
                  ])
                })),
            ])
          : null,
        // 口径说明（一句一行，段间空一行）
        h('div', { key: 'note', className: 'dshctp-hint', style: { marginTop: '12px' } }, [
          '口径：点一次「一键重测」实测全量账号 × 当前限时免费模型。',
          h('br', { key: 'b1' }),
          '之后按恢复时间推算，到点自动翻「应已恢复（推算）」。',
          h('br', { key: 'b2' }),
          '真实对话撞到 429/402 时被动更新对应格，不轮询、不自动发请求。',
        ]),
      ])
    }

    /**
     * 按会话归因卡片（v0.7.3 P2）。
     *
     * 回答用户的问题「这个对话一共花了多少」。
     * 用户会开很多会话，只看一个总数不够——需要知道钱花在哪个会话上。
     *
     * 排序按消耗降序，最贵的在最上面。只显示有消耗的会话，
     * 全免费的会话不占位置（否则列表会被大量 0 淹没）。
     */
    function SessionCostCard() {
      const [data, setData] = useState(null)
      const [err, setErr] = useState('')
      const [days, setDays] = useState(7)

      const load = useCallback(() => {
        pFetch('/cost-tracker/by-session?days=' + days)
          .then((j) => {
            if (j && j.ok) { setData(j); setErr('') }
            else setErr((j && j.error) || '读取失败')
          })
          .catch((e) => setErr(String((e && e.message) || e)))
      }, [days])

      useEffect(() => { load() }, [load])

      const list = (data && data.sessions) || []
      const shown = list.filter((x) => x.credits > 0 || x.turns > 0)

      return h('div', { className: 'dshctp-card' }, [
        h('div', {
          key: 'hd',
          style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' },
        }, [
          h('h3', { key: 'h', style: { margin: 0 } }, '按会话归因'),
          h('span', {
            key: 'd',
            className: 'dshctp-hint',
            style: { marginLeft: 'auto', fontSize: '11px' },
          }, '最近 ' + days + ' 天'),
        ]),
        h('div', { key: 'chips', style: { marginBottom: '8px' } },
          [1, 3, 7, 30].map((d) => h('button', {
            key: 'd' + d,
            type: 'button',
            className: 'dshctp-btn' + (days === d ? ' sel' : ''),
            style: { marginRight: '6px', padding: '8px 10px', fontSize: '11px', minHeight: '44px' },
            onClick: () => setDays(d),
          }, d + ' 天'))),
        err
          ? h('div', { key: 'e', className: 'dshctp-hint',
            style: { color: 'var(--dsw-alias-state-error-primary,#d92d20)' } }, err)
          : null,
        !data && !err
          ? h('div', { key: 'l', className: 'dshctp-hint' }, '读取中…')
          : null,
        data && shown.length === 0
          ? h('div', { key: 'n', className: 'dshctp-hint' },
              '最近 ' + days + ' 天没有可归因的消耗。')
          : null,
        shown.length
          ? h('div', { key: 'rows' }, shown.slice(0, 12).map((x) => h('div', {
              key: 'r' + x.session,
              style: {
                display: 'flex', alignItems: 'center', gap: '12px',
                padding: '6px 0',
                borderBottom: '1px solid rgba(127,127,127,.12)',
                fontSize: '12px',
                minHeight: '36px',
                boxSizing: 'border-box',
              },
            }, [
              // 左：标题 + 会话标识（两行结构恒定，保证行高一致）
              h('div', {
                key: 's',
                style: { flex: '1 1 auto', minWidth: '0' },
              }, [
                h('div', {
                  key: 't',
                  style: {
                    fontSize: '12px', fontWeight: 600, lineHeight: '16px',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  },
                  title: (x.title || x.session) + ' · ' + x.session,
                }, x.title || x.session),
                h('div', {
                  key: 'sub',
                  style: {
                    fontSize: '10px', lineHeight: '13px',
                    fontFamily: 'ui-monospace,monospace',
                    opacity: x.title ? .55 : 0,
                    overflow: 'hidden', textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    userSelect: 'none',
                  },
                }, x.title ? x.session : '\u00A0'),
              ]),
              // 中：积分，固定宽度右对齐，数字成列
              h('span', {
                key: 'c',
                style: {
                  flex: '0 0 78px', textAlign: 'right',
                  fontWeight: 700, fontVariantNumeric: 'tabular-nums',
                  whiteSpace: 'nowrap',
                },
              }, pNum(x.credits)),
              // 右：轮数 · tokens，固定宽度右对齐
              h('span', {
                key: 'n',
                className: 'dshctp-hint',
                style: {
                  flex: '0 0 118px', textAlign: 'right',
                  fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
                },
              }, x.turns + ' 轮 · ' + Math.round(x.tokens / 1000) + 'k'),
            ])))
          : null,
        shown.length > 12
          ? h('div', { key: 'more', className: 'dshctp-hint', style: { marginTop: '6px', opacity: .7 } },
              '共 ' + shown.length + ' 个会话，只列前 12 个')
          : null,
        h('div', { key: 'note', className: 'dshctp-hint', style: { marginTop: '8px', opacity: .75 } },
          '只统计有积分消耗的轮次。标题取自该对话的第一条发言，取不到时显示会话标识。'),
      ])
    }

    /**
     * 阈值告警设置卡片（v0.7.4 重做）。
     *
     * 用户要求：「设置界面应该添加一个保存设置界面，不要显示已保存，
     * 让使用者自己来保存，设置保存更好」。
     *
     * 所以：输入只改本地草稿，不落盘；点「保存设置」才提交。
     * 有未保存改动时明确提示，避免用户以为已经生效。
     *
     * 阈值支持两位小数（用户反馈：普通对话一轮不到 1 积分，整数测不出来）。
     */
    function AlertCfgCard() {
      const [saved, setSaved] = useState(null)   // 服务端当前值
      const [draft, setDraft] = useState(null)   // 本地草稿
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
    
      useEffect(() => {
        pFetch('/cost-tracker/alerts')
          .then((j) => {
            if (j && j.ok && j.cfg) { setSaved(j.cfg); setDraft({ ...j.cfg }) }
          })
          .catch(() => {})
      }, [])
    
      const dirty = !!(saved && draft && (
        Number(saved.turnCredits) !== Number(draft.turnCredits)
        || Number(saved.dayCredits) !== Number(draft.dayCredits)
        || Number(saved.monthCredits) !== Number(draft.monthCredits)
      ))
    
      const setOne = (key, raw) => {
        // 允许空串表示「0」，允许两位小数
        const v = raw === '' ? 0 : Number(raw)
        setDraft((d) => ({ ...(d || {}), [key]: Number.isFinite(v) ? Math.max(0, v) : 0 }))
        setMsg('')
      }
    
      const save = () => {
        if (!draft) return
        setBusy(true)
        pFetch('/cost-tracker/alerts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(draft),
        }).then((j) => {
          if (j && j.ok && j.cfg) {
            setSaved(j.cfg)
            setDraft({ ...j.cfg })
            setMsg('已保存')
          } else {
            setMsg('保存失败')
          }
        }).catch(() => setMsg('保存失败'))
          .then(() => setBusy(false))
      }
    
      const reset = () => {
        setDraft(saved ? { ...saved } : null)
        setMsg('')
      }
    
      const row = (key, label, hint) => h('label', {
        key,
        className: 'dshctp-num',
        style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' },
      }, [
        h('span', { key: 'l', style: { flex: '0 0 96px', fontSize: '12px' } }, label),
        h('input', {
          key: 'i',
          type: 'number',
          min: 0,
          step: 0.01,
          value: draft && draft[key] != null ? String(draft[key]) : '',
          onChange: (e) => setOne(key, e.target.value),
        }),
        h('span', { key: 'u', className: 'dshctp-hint', style: { flex: '1 1 auto' } }, hint),
      ])
    
      return h('div', {}, [
        h('div', {
          key: 't',
          style: { fontSize: '12px', fontWeight: 700, marginBottom: '6px' },
        }, '消耗告警阈值'),
        h('div', { key: 'h', className: 'dshctp-hint', style: { marginBottom: '10px', opacity: .8 } },
          '超过阈值时在气泡里提示一次。填 0 关闭该项，可填两位小数。不影响记账。'),
        draft
          ? h('div', { key: 'rows' }, [
              row('turnCredits', '单轮', '单轮消耗超过多少积分'),
              row('dayCredits', '当天', '当天累计超过多少积分'),
              row('monthCredits', '当月', '当月累计超过多少积分'),
            ])
          : h('div', { key: 'l', className: 'dshctp-hint' }, '读取中…'),
        draft
          ? h('div', {
              key: 'act',
              style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '10px' },
            }, [
              h('button', {
                key: 'save',
                type: 'button',
                className: 'dshctp-btn' + (dirty ? ' primary' : ''),
                disabled: busy || !dirty,
                onClick: save,
              }, busy ? '保存中…' : '保存设置'),
              h('button', {
                key: 'reset',
                type: 'button',
                className: 'dshctp-btn',
                disabled: busy || !dirty,
                onClick: reset,
              }, '撤销修改'),
              dirty
                ? h('span', { key: 'd', className: 'dshctp-hint', style: { color: '#c9a227' } },
                    '有未保存的修改')
                : null,
              msg ? h('span', { key: 'm', className: 'dshctp-saved' }, msg) : null,
            ])
          : null,
      ])
    }

    /**
     * 折叠区（2026-12-07 面板重排）。
     * 用原生 <details>/<summary>：无需额外 state，折叠状态由浏览器管。
     */
    function Fold(props) {
      return h('details', {
        key: props.fkey,
        className: 'dshctp-fold',
        open: props.open === true ? true : undefined,
      }, [
        h('summary', { key: 's' }, props.title),
        h('div', { key: 'b', className: 'dshctp-fold-body' }, props.children),
      ])
    }

    /**
     * 提示开关卡片（2026-12-07 用户要求）。
     *
     * 用户原话：「每一种弹窗都做一个开关...我想要计费的弹窗提示我花费了多少积分，
     * 然后其他的弹窗我想关了」。
     *
     * 放在主区（不折叠）：这是用户主动要的功能，不该藏起来。
     * 每项一行：开关 + 名称 + 一句说明。
     */
    function NoticeSwitchesCard() {
      const [pref, setPref] = useState(() => readToastPref())
      useEffect(() => {
        const fn = (next) => setPref({ ...next })
        toastPrefListeners.add(fn)
        return () => { toastPrefListeners.delete(fn) }
      }, [])

      const items = [
        { key: 'showSpent', label: '本回合消耗', desc: '每轮结束提示本轮积分；默认关闭' },
        { key: 'showAdvice', label: '省钱建议', desc: '「当前模型不是最省钱的」提醒' },
        { key: 'showFree', label: '免费提示', desc: '本轮不花钱时的提示' },
        { key: 'showPending', label: '等待入账', desc: '扣减尚未入账、稍后复查的提醒' },
      ]

      const toggle = (key) => {
        const next = { ...readToastPref(), [key]: !readToastPref()[key] }
        writeToastPref(next)
        setPref({ ...next })
        // 通知所有订阅者立刻按新设置重渲染（气泡不需要等下一轮）
        try { toastPrefListeners.forEach((f) => { try { f(next) } catch { /* 忽略 */ } }) } catch { /* 忽略 */ }
      }

      return h('div', { className: 'dshctp-card' }, [
        h('h3', { key: 'h' }, '提示开关'),
        h('div', { key: 'l', className: 'dshctp-switches' },
          items.map((it) => h('label', {
            key: it.key,
            className: 'dshctp-switch',
            title: it.desc,
          }, [
            h('input', {
              key: 'i',
              type: 'checkbox',
              checked: pref[it.key] === true,
              onChange: () => toggle(it.key),
            }),
            h('span', { key: 'n', className: 'dshctp-sw-name' }, it.label),
            h('span', { key: 'd', className: 'dshctp-sw-desc' }, it.desc),
          ]))),
        h('div', { key: 'note', className: 'dshctp-hint', style: { marginTop: '8px' } }, [
          '关掉的提示完全不出现，设置立即生效。',
          h('br', { key: 'br' }),
          '「本轮」取上游结算；「今天/本月」取余额差，口径不同。',
        ]),
      ])
    }

    /**
     * 气泡外观设置（2026-12-07 重做）。
     *
     * 用户反馈：「外观与高级这部分还没设计好内容，或者说没整理」。
     * 查出的四类问题：
     *   ① 有过期文案：写着「开启字号自适应后字号会缩放」，但该功能早已删除
     *   ② 与主区「提示开关」重复：这里是「显示在气泡里 / 输入框上方」，
     *      主区已有「省钱建议」总开关，两处语义重叠
     *   ③ 无意义展示：`当前：位置 (280,0) · 大小 300×0` —— 普通用户看不懂这串坐标
     *   ④ 全部平铺：位置/字号/拖动/提示音/时长/几何值挤成一片，无分组
     *
     * 现在整理成三个分组，每组一个明确标题 + 一句说明：
     *   【位置与大小】拖动预览 + 字号
     *   【提示音】开关 + 音量 + 音色
     *   【显示时长】几秒后自动消失
     */
    function ToastPrefsCard() {
      const [pref, setPref] = useState(() => readToastPref())
      useEffect(() => {
        const fn = (next) => setPref({ ...next, custom: { ...next.custom } })
        toastPrefListeners.add(fn)
        return () => { toastPrefListeners.delete(fn) }
      }, [])

      const chip = (label, active, onClick, key) => h('button', {
        key,
        type: 'button',
        className: 'dshctp-btn' + (active ? ' sel' : ''),
        style: { marginRight: '6px', marginBottom: '6px', minHeight: '44px' },
        onClick,
      }, label)

      /** 分组标题：小标题 + 可选一句灰说明 */
      const group = (key, title, hint, children) => h('div', {
        key,
        style: { marginTop: key === 'g1' ? '0' : '16px' },
      }, [
        h('div', {
          key: 't',
          style: {
            fontSize: '12px', fontWeight: 700, marginBottom: '6px',
            color: 'var(--dsw-alias-text-primary,inherit)',
          },
        }, title),
        hint ? h('div', {
          key: 'h',
          className: 'dshctp-hint',
          style: { marginBottom: '6px', opacity: 0.8 },
        }, hint) : null,
        h('div', { key: 'b' }, children),
      ])

      const durations = [[4000, '4 秒'], [6000, '6 秒'], [10000, '10 秒'], [0, '不自动消失']]

      return h('div', {}, [

        // ===== 分组 1：位置与大小 =====
        group('g1', '位置与大小',
          '开启预览后可拖动气泡：拖主体移动位置，拖左右边缘改宽度。',
          [
            h('div', { key: 'act', style: { marginBottom: '8px' } }, [
              h('button', {
                key: 'on',
                type: 'button',
                className: 'dshctp-btn' + (pref.editing ? ' sel' : ''),
                onClick: () => writeToastPref({ editing: !pref.editing }),
              }, pref.editing ? '✓ 拖动预览已开' : '拖动预览'),
            ]),
            h('div', { key: 'hint', className: 'dshctp-hint', style: { marginBottom: '10px', opacity: 0.75 } },
              pref.editing
                ? '预览浮在整个页面上，切到对话也看得见——边看对话边拖才准。10 秒无操作自动关闭。'
                : '高度默认随内容自适应：一行文案就只占一行高。'),
            // 最小高度开关：确实需要固定高度的人才打开
            h('div', { key: 'mh', style: { marginBottom: '10px' } }, [
              chip(pref.minHeightOn ? '✓ 固定最小高度' : '最小高度：随内容自适应',
                pref.minHeightOn,
                () => writeToastPref({ minHeightOn: !pref.minHeightOn }),
                'minheight'),
            ]),
            // 字号：数值输入，0 = 跟随会话
            h('label', { key: 'fs', className: 'dshctp-num', style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [
              h('span', { key: 'l' }, '字号'),
              h('input', {
                key: 'i',
                type: 'number',
                min: 0,
                max: 40,
                step: 1,
                value: String(pref.fontPx || 0),
                onChange: (e) => writeToastPref({ fontPx: clampNum(e.target.value, 0, 40, 0) }),
              }),
              h('span', { key: 'u', className: 'dshctp-hint' },
                pref.fontPx > 0
                  ? 'px'
                  : 'px（0 = 跟随会话字体，当前 ' + readHostFontSize() + 'px）'),
            ]),
          ]),

        // ===== 分组 2：提示音 =====
        group('g2', '提示音',
          '音效由浏览器现场合成，无需音频文件。默认关闭。',
          [
            h('div', { key: 'sw', style: { marginBottom: '8px' } }, [
              chip(pref.soundOn ? '✓ 气泡出现时响一声' : '气泡提示音（已关）',
                pref.soundOn,
                () => {
                  writeToastPref({ soundOn: !pref.soundOn })
                  if (!pref.soundOn) playNoticeSound({ ...pref, soundOn: true })
                },
                'sound-toggle'),
              // 审批提醒独立开关：Agent 停下等审批是「流程卡住」的告警，
              // 不该跟消费气泡音共用开关（2026-10-23 用户明确要求）
              chip(pref.pendingSoundOn !== false ? '✓ 等待审批时响' : '审批提醒音（已关）',
                pref.pendingSoundOn !== false,
                () => {
                  const next = !(pref.pendingSoundOn !== false)
                  writeToastPref({ pendingSoundOn: next })
                  if (next) playNoticeSound({ ...pref, soundOn: true })
                },
                'pending-sound-toggle'),
            ]),
            h('div', { key: 'vol', className: 'dshctp-numrow' }, [
              h('label', { key: 'v', className: 'dshctp-num' }, [
                h('span', { key: 'l' }, '音量'),
                h('input', {
                  key: 'i',
                  type: 'number',
                  min: 0,
                  max: 100,
                  step: 5,
                  value: String(Math.round((Number(pref.soundVol) || 0) * 100)),
                  onChange: (e) => writeToastPref({ soundVol: clampNum(e.target.value, 0, 100, 30) / 100 }),
                }),
                h('span', { key: 'u', className: 'dshctp-hint' }, '%'),
              ]),
              h('button', {
                key: 'test',
                type: 'button',
                className: 'dshctp-btn',
                onClick: () => playNoticeSound({ ...pref, soundOn: true }),
              }, '试听'),
            ]),
            h('div', { key: 'kind', style: { marginTop: '6px' } }, [
              chip(pref.soundKind === 'ping' ? '✓ 清脆' : '清脆',
                pref.soundKind === 'ping',
                () => { writeToastPref({ soundKind: 'ping' }); playNoticeSound({ ...pref, soundOn: true, soundKind: 'ping' }) },
                'kind-ping'),
              chip(pref.soundKind === 'coin' ? '✓ 金币' : '金币',
                pref.soundKind === 'coin',
                () => { writeToastPref({ soundKind: 'coin' }); playNoticeSound({ ...pref, soundOn: true, soundKind: 'coin' }) },
                'kind-coin'),
              chip(pref.soundKind === 'soft' ? '✓ 柔和' : '柔和',
                pref.soundKind === 'soft',
                () => { writeToastPref({ soundKind: 'soft' }); playNoticeSound({ ...pref, soundOn: true, soundKind: 'soft' }) },
                'kind-soft'),
            ]),
          ]),

        // ===== 分组 3：显示时长 =====
        group('g3', '显示时长',
          '气泡停留多久后自动消失。「不自动消失」时需手动点 × 关闭。',
          [
            h('div', { key: 'dv' }, durations.map(([v, label]) =>
              chip(label, pref.durationMs === v, () => writeToastPref({ durationMs: v }), 'dur-' + v))),
          ]),
      ])
    }

    /**
     * 注册左侧栏行 + 主面板。
     *
     * 参考 dshmarket/client.js L15978-16012 的官方实现：
     *   - ctx.slots.register({ name: 'main', key: PANEL_ID }, Component) 出页面
     *   - ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID }, Icon) 出行
     *   - 点击行的切换由宿主自己完成（它知道 activePanelId），插件不用管
     *
     * 宿主太老、没有 sidebar.panellist 时 register 会抛，这里静默降级
     * （交给人 injectWidgetScript 的浮层兜底），绝不影响模型标签功能。
     */
    const PANEL_ID = 'dsh-cost-tracker'
    function registerSidebarEntry(ctx, namespace) {
      const diag = (window.__dshCostTrackerDiag = window.__dshCostTrackerDiag || {})
      if (diag.panellist === undefined) diag.panellist = 'pending'
      if (diag.panel === undefined) diag.panel = 'pending'
      // ⚠️ 必须等 slot 就绪再注册。
      //
      // 踩过的坑（2026-10-21）：裸调用 ctx.slots.register({name:'sidebar.panellist'})
      // 看起来成功（返回了 disposer），但实测 inspect 的 occupants 里**没有**本插件——
      // slot 在 apply 早期尚未建立，注册被静默丢弃，钱袋图标就「消失」了。
      // dshmarket 的等价做法是 gate 延迟注册（client.js L15978 sidebarGate），
      // 本质一样：等宿主把 slot 立起来，再往里注册。
      // ctx.slots.inject(key, cb) 的回调正是在该 slot 可用时执行，故用它包裹。
      return ctx.effect(() => {
        let offPanel = null
        let offRow = null
        let layoutRef = null

        const offInject = ctx.slots.inject('sidebar.panellist', () => {
          // 两个注册各自独立 try：任一失败都不能连累另一个，
          // 更不能冒泡到 applyInner 把模型标签一起废掉。
          try {
            offPanel = ctx.slots.register({
              name: 'main',
              key: PANEL_ID,
              locale: namespace,
            }, CostTrackerPanel)
            diag.panel = 'registered'
          } catch (e) {
            diag.panel = 'failed: ' + (e && e.message ? e.message : String(e))
            try { console.error('[dsh-cost-tracker] main panel register failed:', e) } catch { /* 忽略 */ }
          }
          try {
            offRow = ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 90,
              label: '费用',
              locale: namespace,
            }, CostTrackerNavIcon)
            diag.panellist = 'registered'
          } catch (e) {
            diag.panellist = 'failed: ' + (e && e.message ? e.message : String(e))
            try { console.error('[dsh-cost-tracker] sidebar.panellist register failed:', e) } catch { /* 忽略 */ }
          }
        })

        try {
          ctx.inject(['layout'], (scoped) => { layoutRef = scoped && scoped.layout ? scoped.layout : null })
        } catch { /* 宿主无 layout 服务时忽略 */ }

        return () => {
          try {
            if (layoutRef && layoutRef.panelInfo
              && layoutRef.panelInfo.getSnapshot().activePanelId === PANEL_ID) {
              layoutRef.selectPanel(null)
            }
          } catch { /* 忽略 */ }
          if (typeof offRow === 'function') { try { offRow() } catch { /* 忽略 */ } }
          if (typeof offPanel === 'function') { try { offPanel() } catch { /* 忽略 */ } }
          if (typeof offInject === 'function') { try { offInject() } catch { /* 忽略 */ } }
        }
      }, 'cost-tracker: sidebar entry')
    }

    /** 侧栏行的图标：宿主给 16px 格子，传 owner.size */
    function CostTrackerNavIcon(owner) {
      const size = (owner && owner.size) || 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      }, [
        h('path', { key: 'b', d: 'M3 9h18l-1.6 10.2a2 2 0 0 1-2 1.8H6.6a2 2 0 0 1-2-1.8L3 9Z' }),
        h('path', { key: 'h', d: 'M8.5 9V6.5a3.5 3.5 0 0 1 7 0V9' }),
      ])
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
