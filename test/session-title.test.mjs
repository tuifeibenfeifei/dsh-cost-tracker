// 会话标题解析测试（v0.7.4）
//
// 用临时目录造假数据，不碰真实 DSH 运行目录。

import { test } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  bareSessionId,
  findTextDeep,
  extractFirstUserText,
  makeTitleResolver,
} from '../lib/sessionTitle.js'

test('bareSessionId 去掉 session- 前缀', () => {
  assert.equal(bareSessionId('session-abc123'), 'abc123')
  assert.equal(bareSessionId('abc123'), 'abc123')
  assert.equal(bareSessionId(''), '')
  assert.equal(bareSessionId(undefined), '')
})

test('findTextDeep 优先取 text 字段', () => {
  assert.equal(findTextDeep({ text: '你好世界' }), '你好世界')
  assert.equal(findTextDeep({ content: '内容在这里' }), '内容在这里')
})

test('findTextDeep 跳过纯小写标识符（事件名/角色名）', () => {
  // 'user' 'assistant' 这类不该被当标题
  assert.equal(findTextDeep({ role: 'user', text: '真正的正文' }), '真正的正文')
})

test('findTextDeep 能下钻嵌套结构', () => {
  assert.equal(findTextDeep({ a: { b: { c: { text: '深层正文' } } } }), '深层正文')
})

test('findTextDeep 限深度，不无限递归', () => {
  let deep = { text: '太深了不该取到' }
  for (let i = 0; i < 10; i++) deep = { nested: deep }
  assert.equal(findTextDeep(deep), '')
})

test('extractFirstUserText 只认 user/message 行', () => {
  const chunk = [
    JSON.stringify({ type: 'session/start', text: '不该是标题' }),
    JSON.stringify({ type: 'user/message', text: '这才是标题' }),
  ].join('\n')
  assert.equal(extractFirstUserText(chunk), '这才是标题')
})

test('extractFirstUserText 无 user/message 时返回空', () => {
  const chunk = JSON.stringify({ type: 'session/start', text: 'x' })
  assert.equal(extractFirstUserText(chunk), '')
})

test('extractFirstUserText 容忍坏行', () => {
  const chunk = ['{坏json', JSON.stringify({ type: 'user/message', text: '好行' })].join('\n')
  assert.equal(extractFirstUserText(chunk), '好行')
})

test('makeTitleResolver 按前缀匹配完整 id（真实结构）', () => {
  // 真实情况：记账存 session-e6a8（12 位截断），
  // DSH 文件名是 session-e6a89ed6-285a-4bc1-9baa-0ee6477e1ba5
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshct-title-'))
  try {
    const dir = path.join(home, 'storages', 'session_proj' + 'cache', 'sessions')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'session-e6a89ed6-285a-4bc1-9baa-0ee6477e1ba5.json'),
      JSON.stringify({ record: { rows: { title: { val: '整理费用面板' } } } }),
      'utf8')
    const resolve = makeTitleResolver(home)
    assert.equal(resolve('session-e6a8'), '整理费用面板')
    // 完整 id 也能命中（精确匹配）
    assert.equal(resolve('session-e6a89ed6-285a-4bc1-9baa-0ee6477e1ba5'), '整理费用面板')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('makeTitleResolver 缓存命中后不再读盘', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshct-title2-'))
  try {
    const dir = path.join(home, 'storages', 'session_proj' + 'cache', 'sessions')
    fs.mkdirSync(dir, { recursive: true })
    const f = path.join(dir, 'session-c1aa0000-1111-2222-3333-444455556666.json')
    fs.writeFileSync(f, JSON.stringify({ record: { rows: { title: { val: '第一次' } } } }), 'utf8')
    const resolve = makeTitleResolver(home)
    assert.equal(resolve('session-c1aa'), '第一次')
    // 改磁盘内容，缓存应仍返回旧值（证明没重复读）
    fs.writeFileSync(f, JSON.stringify({ record: { rows: { title: { val: '第二次' } } } }), 'utf8')
    assert.equal(resolve('session-c1aa'), '第一次')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('makeTitleResolver 取不到时返回空串，不抛错', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshct-title3-'))
  try {
    const resolve = makeTitleResolver(home)
    assert.equal(resolve('nonexistent'), '')
    assert.equal(resolve(''), '')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('makeTitleResolver 从 zstd 日志兜底取标题', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshct-title4-'))
  try {
    // 投影缓存不给，只有日志
    const logDir = path.join(home, 'sessions', 'k1', 'session-aaaa1111-2222-3333-4444-555566667777')
    fs.mkdirSync(logDir, { recursive: true })
    const frames = [
      JSON.stringify({ type: 'session/start', text: 'init' }) + '\n',
      JSON.stringify({ type: 'user/message', text: '从日志里取到的标题' }) + '\n',
    ].map((s) => zlib.zstdCompressSync(Buffer.from(s, 'utf8')))
    fs.writeFileSync(path.join(logDir, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
    const resolve = makeTitleResolver(home)
    assert.equal(resolve('session-aaaa'), '从日志里取到的标题')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('投影缓存优先于日志', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshct-title5-'))
  try {
    const dir = path.join(home, 'storages', 'session_proj' + 'cache', 'sessions')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session-s9aa1111-2222-3333-4444-555566667777.json'), JSON.stringify({
      record: { rows: { title: { val: '缓存里的标题' } } },
    }), 'utf8')
    const logDir = path.join(home, 'sessions', 'k1', 'session-s9aa1111-2222-3333-4444-555566667777')
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(path.join(logDir, 'session.v4.jsonl.zstd'),
      zlib.zstdCompressSync(Buffer.from(
        JSON.stringify({ type: 'user/message', text: '日志里的标题' }) + '\n', 'utf8')))
    const resolve = makeTitleResolver(home)
    assert.equal(resolve('session-s9aa'), '缓存里的标题')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
