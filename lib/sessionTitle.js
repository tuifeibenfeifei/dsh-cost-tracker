// 会话标题解析（只读 DSH 数据，绝不写入）
//
// 抽成独立模块的理由：纯逻辑可以脱离插件运行时单独测试。
// 之前把这段写在 index.js 闭包里，只能验证「模块能加载」，
// 验证不了「标题真的取得到」——那种验证等于没验证。

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

/** session-abc -> abc */
export function bareSessionId(sid) {
  return String(sid || '').replace(/^session-/, '')
}

/**
 * 在对象里找第一个像「用户正文」的字符串。
 * 限深度 6：日志事件结构可能很深，无限递归会遍历巨大结构。
 * 排除纯小写标识符（事件名/角色名）。
 */
export function findTextDeep(node, depth = 0) {
  if (depth > 6) return ''
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) {
    for (const x of node) {
      const r = findTextDeep(x, depth + 1)
      if (r) return r
    }
    return ''
  }
  for (const k of ['text', 'content', 'value']) {
    const v = node[k]
    if (typeof v === 'string') {
      const t = v.trim()
      if (t.length >= 2 && t.length <= 200 && !/^[a-z_/+]+$/i.test(t)) return t
    }
  }
  for (const k of Object.keys(node)) {
    const r = findTextDeep(node[k], depth + 1)
    if (r) return r
  }
  return ''
}

/** 从一段 JSONL 里取第一条 user/message 的正文。 */
export function extractFirstUserText(chunk) {
  for (const line of String(chunk || '').split('\n')) {
    if (!line.includes('user/message')) continue
    try {
      const obj = JSON.parse(line)
      const cand = findTextDeep(obj)
      if (cand) return cand
    } catch { /* 不是完整 JSON 行 */ }
  }
  return ''
}

/**
 * 逐帧扫 zstd 日志，找标题。命中即停。
 * 不全量解压：实测 21.8MB 日志全量解压 107ms，逐帧命中只要几毫秒。
 */
export function scanLogTitle(logFile, stat) {
  const MAX_BYTES = 32 * 1024 * 1024
  const fd = fs.openSync(logFile, 'r')
  try {
    const size = stat ? stat.size : fs.fstatSync(fd).size
    const len = Math.min(size, MAX_BYTES)
    const buf = Buffer.alloc(len)
    let read = 0
    while (read < len) {
      const n = fs.readSync(fd, buf, read, len - read, read)
      if (n <= 0) break
      read += n
    }
    // zstd 帧头 magic: 28 b5 2f fd
    const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    const starts = []
    let i = 0
    while (true) {
      const pos = buf.indexOf(MAGIC, i)
      if (pos === -1) break
      starts.push(pos)
      i = pos + 4
    }
    for (let k = 0; k < starts.length; k += 1) {
      if (k + 1 >= starts.length && starts[k] + 4 > read) break
      const end = k + 1 < starts.length ? starts[k + 1] : read
      let chunk = ''
      try { chunk = zlib.zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8') } catch { continue }
      if (!chunk.includes('user/message')) continue
      const t = extractFirstUserText(chunk)
      if (t) return t
    }
    return ''
  } finally {
    try { fs.closeSync(fd) } catch { /* 已关 */ }
  }
}

/**
 * 制造一个标题解析器，绑定到某个 DSH home 目录。
 *
 * 两条来源，代价从低到高：投影缓存（普通 JSON）→ 会话日志（zstd 逐帧）。
 * 只读，不写任何 DSH 数据。拿不到返回空串，调用方退回 sessionId 缩写。
 * 结果按会话缓存：标题不变，不必重复解析。
 */
export function makeTitleResolver(home) {
  const cache = new Map()

  /**
   * 建索引：短 id（前 12 位）→ 完整文件名。
   *
   * ⚠️ 关键事实（2026-12-08 实测确认）：
   *   记账里存的 session 是 **完整 id 截断成 12 位**（如 session-e6a8），
   *   而 DSH 日志目录名是 **完整 UUID**（session-e6a89ed6-285a-4bc1-...）。
   *   所以必须用**前缀匹配**，不是相等匹配。
   *   之前按「相等」找，114 个会话一个都对不上，标题全是空串。
   *
   * 索引只在首次调用时建一次，之后复用；标题本身也缓存。
   */
  let projIndex = null   // Map: 文件名（不含 .json） → 全路径
  let logIndex = null    // Array<{ dirName, logFile }>

  function buildProjIndex() {
    const out = new Map()
    try {
      const dir = path.join(home, 'storages', 'session_proj' + 'cache', 'sessions')
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.json')) out.set(f.slice(0, -5), path.join(dir, f))
      }
    } catch { /* 目录不存在就当空 */ }
    return out
  }

  function buildLogIndex() {
    const out = []
    try {
      const root = path.join(home, 'sessions')
      for (const key of fs.readdirSync(root)) {
        let subs = []
        try { subs = fs.readdirSync(path.join(root, key)) } catch { continue }
        for (const name of subs) {
          out.push({ dirName: name, logFile: path.join(root, key, name, 'session.v4.jsonl.zstd') })
        }
      }
    } catch { /* 目录不存在就当空 */ }
    return out
  }

  /** 在索引里找以短 id 开头的键。找不到返回 null。 */
  function findByPrefix(map, sid) {
    const key = String(sid || '')
    if (!key) return null
    // 先试精确命中（万一将来 DSH 改回存完整 id）
    if (map.has(key)) return map.get(key)
    // 再试前缀：取第一个匹配即可（12 位十六进制碰撞概率极低）
    for (const k of map.keys()) {
      if (k.startsWith(key)) return map.get(k)
    }
    return null
  }

  function fromProjCache(sid) {
    if (!projIndex) projIndex = buildProjIndex()
    const hit = findByPrefix(projIndex, sid)
    if (!hit) return ''
    try {
      const raw = JSON.parse(fs.readFileSync(hit, 'utf8'))
      const t = raw && raw.record && raw.record.rows && raw.record.rows.title
      const val = t && typeof t.val === 'string' ? t.val.trim() : ''
      return val
    } catch { return '' }
  }

  function fromLog(sid) {
    if (!logIndex) logIndex = buildLogIndex()
    const key = String(sid || '')
    if (!key) return ''
    for (const item of logIndex) {
      if (item.logFile === undefined) continue
      if (!item.dirName.startsWith(key)) continue
      let st = null
      try { st = fs.statSync(item.logFile) } catch { continue }
      try {
        const t = scanLogTitle(item.logFile, st)
        if (t) return t
      } catch { /* 试下一个 */ }
    }
    return ''
  }

  return function resolve(sid) {
    const key = String(sid || '')
    if (!key) return ''
    if (cache.has(key)) return cache.get(key)
    let t = ''
    try { t = fromProjCache(key) } catch { t = '' }
    if (!t) { try { t = fromLog(key) } catch { t = '' } }
    cache.set(key, t)
    return t
  }
}
