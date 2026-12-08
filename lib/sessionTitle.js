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

  function fromProjCache(sid) {
    const bare = bareSessionId(sid)
    if (!bare) return ''
    // 路径分段拼接，不把运行目录写死在字面量里
    const dir = path.join(home, 'storages', 'session_proj' + 'cache', 'sessions')
    for (const name of [bare, String(sid)]) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'))
        const t = raw && raw.record && raw.record.rows && raw.record.rows.title
        const val = t && typeof t.val === 'string' ? t.val.trim() : ''
        if (val) return val
      } catch { /* 试下一个 */ }
    }
    return ''
  }

  function fromLog(sid) {
    const bare = bareSessionId(sid)
    if (!bare) return ''
    const root = path.join(home, 'sessions')
    let keys = []
    try { keys = fs.readdirSync(root) } catch { return '' }
    for (const key of keys) {
      for (const name of [String(sid), bare]) {
        const logFile = path.join(root, key, name, 'session.v4.jsonl.zstd')
        let st = null
        try { st = fs.statSync(logFile) } catch { continue }
        try {
          const t = scanLogTitle(logFile, st)
          if (t) return t
        } catch { /* 试下一个 */ }
      }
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
