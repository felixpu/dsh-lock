/**
 * dsh-lock 宿主半身回归测试（零依赖，node:test）。
 *
 * 运行：`node --test test/`
 * 每个用例使用独立临时 $DSH_HOME，不碰真实凭据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const ENTRY = pathToFileURL(new URL('../lib/index.js', import.meta.url).pathname).href
const mod = await import(ENTRY)

function setupHome() {
  const home = mkdtempSync(join(tmpdir(), 'dshlock-test-'))
  process.env.DSH_HOME = home
  return home
}

function makeCtx(options = {}) {
  const routes = new Map()
  const listeners = {}
  const ctx = {
    webServer: {
      protocol: options.protocol || 'https:',
      register(route) {
        if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    on(event, fn) {
      (listeners[event] ??= []).push(fn)
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') (this._disposers ??= []).push(dispose)
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, routes, listeners }
}

function makeRequest(method, path, headers = {}, body = '') {
  const req = Readable.from(body ? [Buffer.from(body)] : [])
  req.method = method
  req.url = path
  req.headers = headers
  const res = {
    _status: 200,
    _headers: {},
    _body: '',
    setHeader(k, v) { this._headers[k.toLowerCase()] = v },
    writeHead(status, headers) { this._status = status; Object.assign(this._headers, headers || {}) },
    end(body) { this._body = body || '' },
  }
  return { req, res }
}

function makeCaller(routes, listeners) {
  return async function call(method, path, headers = {}, body, viaGate) {
    const { req, res } = makeRequest(method, path, headers, body)
    if (viaGate) {
      await listeners['connection/request'][0](req, res, async () => { res._next = true })
    } else {
      await routes.get(path).handler(req, res)
    }
    return { status: res._status, body: res._body, setCookie: res._headers['set-cookie'], next: res._next }
  }
}

const json = (v) => JSON.stringify(v)
const tokenOf = (setCookie) => (setCookie || '').split(';')[0]

test('setup → 解锁 → 数据闸放行，未解锁 401', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    const r = await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    assert.equal(r.status, 200)
    const tok = tokenOf(r.setCookie)
    assert.equal((await call('GET', '/api/session/list', {}, undefined, true)).status, 401)
    assert.equal((await call('GET', '/api/dsh-lock/status', {}, undefined, false)).body.includes('"unlocked":false'), true)
    const ok = await call('GET', '/api/session/list', { cookie: tok }, undefined, true)
    assert.equal(ok.next, true)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('并发错误密码：单飞限流，只有第一个进入校验', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    const guesses = []
    for (let i = 0; i < 20; i++) {
      guesses.push(call('POST', '/api/dsh-lock/unlock', {}, json({ password: 'wrong' + i })))
    }
    const results = await Promise.all(guesses)
    const codes = {}
    for (const x of results) codes[x.status] = (codes[x.status] || 0) + 1
    assert.equal(codes[401], 1, '只有一个请求真正进入 verify')
    assert.equal(codes[429], 19, '其余被在途单飞拒绝')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('凭据文件损坏时 fail-closed：configured 仍为 true、unlock 拒绝', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    writeFileSync(join(home, '.dsh-lock', 'credentials.json'), '{broken', 'utf8')
    const st = await call('GET', '/api/dsh-lock/status')
    assert.equal(JSON.parse(st.body).configured, true)
    assert.equal((await call('POST', '/api/dsh-lock/unlock', {}, json({ password: 'abcd1234' }))).status, 423)
    assert.equal((await call('GET', '/api/session/list', {}, undefined, true)).status, 401)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('settings / dismiss-setup / lock 需鉴权；已解锁可写', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    const r = await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    const tok = tokenOf(r.setCookie)
    assert.equal((await call('POST', '/api/dsh-lock/settings', {}, json({ autoLockMinutes: 1 }))).status, 401)
    assert.equal((await call('POST', '/api/dsh-lock/dismiss-setup', {})).status, 401)
    assert.equal((await call('POST', '/api/dsh-lock/lock', {})).status, 401)
    assert.equal((await call('POST', '/api/dsh-lock/settings', { cookie: tok }, json({ autoLockMinutes: 1 }))).status, 200)
    assert.equal((await call('POST', '/api/dsh-lock/dismiss-setup', { cookie: tok }, '')).status, 200)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('改密码后旧 token 立即失效、新 token 生效', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    const r = await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    const oldTok = tokenOf(r.setCookie)
    const ch = await call('POST', '/api/dsh-lock/change', { cookie: oldTok }, json({ newPassword: 'zzzz9999' }))
    assert.equal(ch.status, 200)
    const newTok = tokenOf(ch.setCookie)
    assert.equal(JSON.parse((await call('GET', '/api/dsh-lock/status', { cookie: oldTok })).body).unlocked, false)
    assert.equal(JSON.parse((await call('GET', '/api/dsh-lock/status', { cookie: newTok })).body).unlocked, true)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('改密码为相同值被拒绝；过短被拒绝', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    const r = await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    const tok = tokenOf(r.setCookie)
    assert.equal((await call('POST', '/api/dsh-lock/change', { cookie: tok }, json({ newPassword: 'abcd1234' }))).status, 400)
    assert.equal((await call('POST', '/api/dsh-lock/change', { cookie: tok }, json({ newPassword: 'ab' }))).status, 400)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('TLS 下 set-cookie 带 Secure；非 TLS 不带', async () => {
  const home = setupHome()
  try {
    const secureCtx = makeCtx({ protocol: 'https:' })
    mod.apply(secureCtx.ctx)
    const secureCall = makeCaller(secureCtx.routes, secureCtx.listeners)
    const s = await secureCall('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    assert.match(s.setCookie, /; Secure/)
    rmSync(home, { recursive: true, force: true })
    const home2 = setupHome()
    const plainCtx = makeCtx({ protocol: 'http:' })
    mod.apply(plainCtx.ctx)
    const plainCall = makeCaller(plainCtx.routes, plainCtx.listeners)
    const p = await plainCall('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    assert.doesNotMatch(p.setCookie, /; Secure/)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('凭据参数被篡改超出范围 → verify 拒绝（fail-closed）', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    const credPath = join(home, '.dsh-lock', 'credentials.json')
    const cred = JSON.parse(readFileSync(credPath, 'utf8'))
    cred.params.N = 1 << 30 // 恶意超大 N
    writeFileSync(credPath, json(cred), 'utf8')
    assert.equal((await call('POST', '/api/dsh-lock/unlock', {}, json({ password: 'abcd1234' }))).status, 401)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('WebSocket 升级闸：未解锁拒绝，解锁后放行', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    const r = await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    const tok = tokenOf(r.setCookie)
    const upgrade = listeners['webserver/upgrade'][0]
    const closed = []
    const socket = { write(s) { closed.push(s) }, end() {}, destroy() {} }
    let passed = false
    await upgrade({ headers: {} }, socket, Buffer.alloc(0), {}, async () => { passed = true })
    assert.equal(passed, false)
    assert.ok(closed.some((s) => s.includes('401')))
    await upgrade({ headers: { cookie: tok } }, socket, Buffer.alloc(0), {}, async () => { passed = true })
    assert.equal(passed, true)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('请求体超限返回 413', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    const huge = json({ password: 'x'.repeat(80 * 1024) })
    assert.equal((await call('POST', '/api/dsh-lock/unlock', {}, huge)).status, 413)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('reset 需已解锁；重置后清 setupDismissed', async () => {
  const home = setupHome()
  try {
    const { ctx, routes, listeners } = makeCtx()
    mod.apply(ctx)
    const call = makeCaller(routes, listeners)
    const r = await call('POST', '/api/dsh-lock/setup', {}, json({ password: 'abcd1234' }))
    const tok = tokenOf(r.setCookie)
    assert.equal((await call('POST', '/api/dsh-lock/reset', {})).status, 401)
    assert.equal((await call('POST', '/api/dsh-lock/reset', { cookie: tok })).status, 200)
    const st = JSON.parse((await call('GET', '/api/dsh-lock/status')).body)
    assert.equal(st.configured, false)
    assert.equal(st.setupDismissed, false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
