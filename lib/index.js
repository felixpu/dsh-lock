/**
 * dsh-lock 宿主半身：密码门禁。
 *
 * 设计要点（详见 docs/superpowers/specs/2026-10-09-dsh-lock-design.md）：
 * - 双闸：本文件负责「数据闸」，客户端 client.js 负责「视觉闸」。
 * - 解锁状态由宿主 token 承载（非前端布尔值），自动锁定吊销全部 token，
 *   因此多标签页同时回到锁定态。
 * - 密码只做单向 scrypt 哈希，永不存明文。
 * - 零第三方依赖：只用 node: 内置模块。
 *
 * 威胁模型：防肩窥级。本机能执行命令者可删凭据文件（=重置）或绕过宿主，
 * 这是所有本地密码锁的共同边界，不是本实现的缺陷。
 *
 * ⚠️ 已确认的真实绕过路径（须在交付说明中如实告知用户）：
 * 1. 直接删除 ~/.dsh/dsh-lock/credentials.json → 锁消失（这正是刻意的重置路径）；
 * 2. 浏览器 DevTools 可摘掉前端遮罩，但数据闸仍拒绝 `/api/*`，仅剩空壳界面；
 * 3. DSH 自身的 BrowserAuth 允许用 `dsh web` 打印的 `?token=<launchToken>`
 *    链接直接获得认证并进入 DSH——本插件不拦截该链接，故持有该 URL 者可绕过密码。
 *
 * 定位：本插件是**叠加在 DSH 自带浏览器认证之上的第二道锁**，不替代它。
 * `/api/*` 请求先经 dsh-client-connection 的 admit()（Host/Origin + 签名 cookie），
 * 再到达本文件的数据闸。
 */
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, renameSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const NAME = 'dsh-lock'

/**
 * 存放目录在 $DSH_HOME 下的**相对路径**。
 *
 * ⚠️ 必须只有这一处定义：客户端提示文案里的路径由宿主经 /status 下发，
 *    都从本常量派生。此前路径硬编码在客户端，改目录时文案没跟着改，
 *    结果把用户指向一个不存在的文件（实测踩到）。
 */
const LOCK_DIR_SUBPATH = '.dsh-lock'
/** 凭据文件名（与 LOCK_DIR_SUBPATH 同源，供 /status 下发完整相对路径）。 */
const CREDENTIALS_FILENAME = 'credentials.json'
const SETTINGS_FILENAME = 'settings.json'

/**
 * 存储路径。**惰性**求值：每次按当前 `process.env.DSH_HOME` 计算，
 * 不冻结在模块加载时（测试可切 home；宿主运行中也尊重 env 变化）。
 */
function paths() {
  const base = process.env.DSH_HOME || join(homedir(), '.dsh')
  const lockDir = join(base, LOCK_DIR_SUBPATH)
  return {
    lockDir,
    credentialsFile: join(lockDir, CREDENTIALS_FILENAME),
    settingsFile: join(lockDir, SETTINGS_FILENAME),
    // 历史路径（旧版本用的 `$DSH_HOME/dsh-lock/`）。
    legacyLockDir: join(base, 'dsh-lock'),
  }
}

/**
 * scrypt 参数：N=2^15, r=8, p=1，桌面机约 100–300ms。
 *
 * ⚠️ maxmem 必须显式给出：N=32768 时内存需求约 128*N*r = 32MB，
 * 恰好触到 Node 默认 maxmem（32MB）上限，否则抛
 * ERR_CRYPTO_INVALID_SCRYPT_PARAMS（实测踩到）。取 64MB 留余量。
 */
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 }

/** 凭据文件中允许的 scrypt 参数范围（防被篡改的参数造成资源耗尽 / 强度削弱）。 */
const SCRYPT_BOUNDS = {
  minN: 1 << 14,
  maxN: 1 << 17,
  minR: 1,
  maxR: 16,
  minP: 1,
  maxP: 4,
  minKeylen: 16,
  maxKeylen: 128,
  maxMaxmem: 128 * 1024 * 1024,
}

/** 解锁 token 有效期上限（自动锁定会提前吊销）。 */
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000

/** 单次密码校验请求体上限（字节）。 */
const MAX_BODY_BYTES = 64 * 1024

/**
 * 退避策略：
 * - 前 FREE_ATTEMPTS 次失败**不**限速，只记数——用户手误可立即重输；
 * - 超过后开始限速：1s → 2s → 4s …，封顶 BACKOFF_MAX_MS，防在线爆破。
 * 这样合法用户偶尔输错不会被罚，而连续爆破会迅速撞上墙。
 */
const FREE_ATTEMPTS = 3
const BACKOFF_BASE_MS = 1000
const BACKOFF_MAX_MS = 30000

/**
 * 设置的默认值。
 *
 * autoLockMinutes：自动锁定档位（分钟），0 = 关闭。
 *
 * setupDismissed：用户是否已明确点击过「暂不设置」。
 *   持久化在**宿主侧**（settings.json）而非浏览器 localStorage —— 这是
 *   用户意图，应与凭据同处：换浏览器 / 清缓存后不应重复打扰。
 *   为 true 时不再自动弹出「设置访问密码」引导，但仍可从侧栏按钮手动拉起。
 */
const DEFAULT_SETTINGS = { autoLockMinutes: 0, setupDismissed: false }

const scrypt = (password, salt) =>
  new Promise((resolve, reject) => {
    scryptCb(
      password,
      salt,
      SCRYPT.keylen,
      { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem },
      (err, key) => {
        if (err) reject(err)
        else resolve(key)
      },
    )
  })

/** 原子写文件并收紧权限到 0600：写临时文件 → fsync → rename，避免半截文件。 */
function writePrivate(file, data) {
  mkdirSync(paths().lockDir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  const body = JSON.stringify(data, null, 2) + '\n'
  writeFileSync(tmp, body, { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* 忽略：某些文件系统不支持 */ }
  renameSync(tmp, file)
}

/**
 * 一次性迁移旧目录 `$DSH_HOME/dsh-lock/` → `$DSH_HOME/.dsh-lock/`。
 *
 * 为什么需要：仅供版本升级场景，避免用户换路径后「密码凭空消失」，
 * 表现为突然回到未设密码状态（安全与体验都不可接受）。
 *
 * 规则（幂等、保守）：
 * - 新目录**已有** credentials.json → 什么都不做（绝不覆盖新数据）；
 * - 旧目录不存在或没有 credentials.json → 什么都不做；
 * - 否则把 credentials.json 与 settings.json 逐个搬到新目录（先写后删），
 *   任一文件失败只跳过该文件，不影响另一文件，也绝不让插件启动失败。
 */
function migrateLegacyDir() {
  try {
    const { lockDir, credentialsFile, legacyLockDir } = paths()
    if (existsSync(credentialsFile)) return // 新路径已有凭据：不动
    if (existsSync(legacyLockDir) === false) return

    const legacyCredentials = join(legacyLockDir, 'credentials.json')
    if (existsSync(legacyCredentials) === false) return // 旧目录里没有凭据：无需求

    mkdirSync(lockDir, { recursive: true, mode: 0o700 })

    const moves = [
      [legacyCredentials, credentialsFile],
      [join(legacyLockDir, 'settings.json'), paths().settingsFile],
    ]
    for (const [from, to] of moves) {
      if (existsSync(from) === false || existsSync(to)) continue
      try {
        // 先以 0600 写新文件，成功后再删旧文件（失败时旧数据仍在，不会丢）。
        writeFileSync(to, readFileSync(from), { mode: 0o600 })
        unlinkSync(from)
      } catch {
        /* 单个文件迁移失败：保留旧文件，下次启动重试 */
      }
    }
  } catch {
    /* 迁移整体失败不得影响插件启动 */
  }
}

/**
 * 读取 JSON 文件，区分「不存在」（ok:true, value:undefined）与「存在但损坏」（ok:false）。
 * 损坏绝不当成「无文件」——那会让锁静默失效（fail-open）。
 */
function readJsonSafe(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, value: undefined }
    return { ok: false, value: undefined }
  }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false, value: undefined }
  }
}

function readJson(file) {
  const r = readJsonSafe(file)
  return r.ok ? r.value : undefined
}

function readSettings() {
  const r = readJsonSafe(paths().settingsFile)
  const stored = r.ok ? r.value : undefined
  if (!stored || typeof stored !== 'object') return { ...DEFAULT_SETTINGS }
  const minutes = stored.autoLockMinutes
  const valid = typeof minutes === 'number' && Number.isFinite(minutes) && minutes >= 0
  return {
    autoLockMinutes: valid ? minutes : DEFAULT_SETTINGS.autoLockMinutes,
    // 只接受真正的布尔 true，其余（缺失/类型错）一律视为未跳过。
    setupDismissed: stored.setupDismissed === true,
  }
}

/** 生成凭据记录：只在内存里短暂持有明文密码，落盘前即转为哈希。 */
async function makeCredential(password) {
  const salt = randomBytes(16)
  const hash = await scrypt(password, salt)
  return {
    version: 1,
    algo: 'scrypt',
    params: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen, maxmem: SCRYPT.maxmem },
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
  }
}

/** 校验凭据记录中的 scrypt 参数处于允许范围，防被篡改导致资源耗尽或强度削弱。 */
function paramsInBounds(p) {
  const n = p.N === undefined ? SCRYPT.N : p.N
  const r = p.r === undefined ? SCRYPT.r : p.r
  const pp = p.p === undefined ? SCRYPT.p : p.p
  const keylen = p.keylen === undefined ? SCRYPT.keylen : p.keylen
  const maxmem = p.maxmem === undefined ? SCRYPT.maxmem : p.maxmem
  const isPow2 = (v) => typeof v === 'number' && Number.isInteger(v) && v > 0 && (v & (v - 1)) === 0
  if (!isPow2(n) || n < SCRYPT_BOUNDS.minN || n > SCRYPT_BOUNDS.maxN) return null
  if (!Number.isInteger(r) || r < SCRYPT_BOUNDS.minR || r > SCRYPT_BOUNDS.maxR) return null
  if (!Number.isInteger(pp) || pp < SCRYPT_BOUNDS.minP || pp > SCRYPT_BOUNDS.maxP) return null
  if (!Number.isInteger(keylen) || keylen < SCRYPT_BOUNDS.minKeylen || keylen > SCRYPT_BOUNDS.maxKeylen) return null
  if (typeof maxmem !== 'number' || !Number.isFinite(maxmem) || maxmem <= 0 || maxmem > SCRYPT_BOUNDS.maxMaxmem) return null
  if (128 * n * r > maxmem) return null
  return { N: n, r, p: pp, keylen, maxmem }
}

/** 恒定时间校验，防时序侧信道。使用凭据记录自身的参数（已校验范围），兼容将来调参。 */
async function verify(record, password) {
  if (!record || record.algo !== 'scrypt' || typeof record.salt !== 'string' || typeof record.hash !== 'string') return false
  const params = paramsInBounds(record.params || {})
  if (!params) return false
  const expected = Buffer.from(record.hash, 'base64')
  const salt = Buffer.from(record.salt, 'base64')
  if (expected.length === 0) return false
  const actual = await new Promise((resolve, reject) => {
    scryptCb(
      password,
      salt,
      expected.length,
      { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem },
      (err, key) => (err ? reject(err) : resolve(key)),
    )
  })
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

/**
 * 读取响应体（带大小上限，防超大请求打爆内存）。
 * 超限时拒绝并继续排空请求体（不 destroy），让路由能回 413 而不是连接被重置。
 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (fn, arg) => {
      if (done) return
      done = true
      fn(arg)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        finish(reject, new Error('payload too large'))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')))
    req.on('error', (err) => finish(reject, err))
  })
}

function sendJson(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload)
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  if (extraHeaders) Object.assign(headers, extraHeaders)
  res.writeHead(status, headers)
  res.end(body)
}

export const name = NAME
export const inject = ['webServer']

/**
 * 配置 schema：本插件当前无用户配置项（自动锁定档位存在独立设置文件中，
 * 由客户端经同源路由读写，不走插件行配置）。
 */
export const Config = undefined

export function apply(ctx) {
  // 一次性迁移：旧路径 → 新路径。必须在读取凭据之前执行。
  migrateLegacyDir()

  /** 解锁 token 表：token → 过期时刻。 */
  const tokens = new Map()
  let failures = 0
  let blockedUntil = 0
  /** 单飞：同一时刻只允许一个解锁/改密码校验在途，防并发绕过限流与 CPU 放大。 */
  let verifyInFlight = false
  /** 凭据读取状态：ok=false 表示文件存在但损坏 → fail-closed（仍视为已设密码）。 */
  let cachedCredential = readJson(paths().credentialsFile)
  let credentialCorrupt = false
  /** 应用级设置对象的可写引用（惰性读取）。 */
  let settings = readSettings()

  const reloadCredential = () => {
    const r = readJsonSafe(paths().credentialsFile)
    if (!r.ok) {
      credentialCorrupt = true
      cachedCredential = undefined
      ctx.logger?.warn?.(`[${NAME}] 凭据文件损坏或不可读：${paths().credentialsFile}——保持锁定态，不接受解锁`)
      return
    }
    credentialCorrupt = false
    cachedCredential = r.value
  }
  reloadCredential()

  /** 凭据文件是否存在（含损坏）：存在即视为已设密码，损坏时 fail-closed。 */
  const configured = () => credentialCorrupt || cachedCredential !== undefined

  const tokenOf = (req) => {
    const cookie = req.headers?.cookie
    if (!cookie) return undefined
    for (const part of cookie.split(';')) {
      const [key, ...rest] = part.trim().split('=')
      if (key === 'dsh_lock_token') {
        try {
          return decodeURIComponent(rest.join('='))
        } catch {
          return undefined
        }
      }
    }
    return undefined
  }

  /** 清理过期 token，避免 Map 无限增长。 */
  const pruneTokens = () => {
    const now = Date.now()
    for (const [token, expires] of tokens) {
      if (now > expires) tokens.delete(token)
    }
  }

  const isValidToken = (req) => {
    const token = tokenOf(req)
    if (!token) return false
    const expires = tokens.get(token)
    if (expires === undefined) return false
    if (Date.now() > expires) {
      tokens.delete(token)
      return false
    }
    return true
  }

  /** 当前是否需要拦截：已设密码且请求未持有有效 token。 */
  const shouldGate = (req) => configured() && !isValidToken(req)

  const revokeAll = () => tokens.clear()

  const isSecureRequest = (req) => {
    if (ctx.webServer && ctx.webServer.protocol === 'https:') return true
    const xf = req.headers?.['x-forwarded-proto']
    return typeof xf === 'string' && xf.split(',')[0].trim() === 'https'
  }

  const issueToken = (req, res) => {
    pruneTokens()
    const token = randomBytes(32).toString('base64url')
    tokens.set(token, Date.now() + TOKEN_TTL_MS)
    const secure = isSecureRequest(req) ? '; Secure' : ''
    res.setHeader(
      'set-cookie',
      `dsh_lock_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(TOKEN_TTL_MS / 1000)}${secure}`,
    )
    return token
  }

  const clearTokenCookie = (req, res) => {
    const secure = isSecureRequest(req) ? '; Secure' : ''
    res.setHeader('set-cookie', `dsh_lock_token=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`)
  }

  /** 统一的请求体 JSON 解析：413 / 400 在路由入口一致处理。 */
  async function parseJsonBody(req, res) {
    let raw
    try {
      raw = await readBody(req, MAX_BODY_BYTES)
    } catch (err) {
      if (err && err.message === 'payload too large') sendJson(res, 413, { error: 'payload-too-large' })
      else sendJson(res, 400, { error: 'bad-request' })
      return undefined
    }
    try {
      return JSON.parse(raw)
    } catch {
      sendJson(res, 400, { error: 'bad-request' })
      return undefined
    }
  }

  /**
   * 数据闸：挂在 `/api` 前缀的 RPC/Fetch 统一入口上（由 dsh-client-connection
   * 的 prefix route 在 Host/Origin 校验之后触发）。
   *
   * 关键事实（读 dsh-client-connection 源码确认）：
   * - 该水闸只在 `/api` 路径上触发，所有会话数据都经此处；
   * - 静态资源、`/`、`/index.html` 由 fallback handler 处理，**不经过这里**，
   *   所以无需（也无法）在此放行它们；
   * - 解锁路由位于 `/api/dsh-lock/*`，必须放行，否则形成死锁。
   *
   * ⚠️ 该 waterwall 只覆盖 HTTP 请求；WebSocket 升级（`/api/remote.mux`）
   *    不经过这里，由下面的 `webserver/upgrade` 闸兜住。
   */
  ctx.on('connection/request', async (req, res, next) => {
    // 未设密码 → 完全惰性。
    if (!configured()) return next()

    const path = (req.url || '/').split('?')[0]
    // 唯一白名单：本插件自己的接口（含解锁本身，防死锁）。
    if (path === '/api/dsh-lock' || path.startsWith('/api/dsh-lock/')) return next()

    if (shouldGate(req)) {
      sendJson(res, 401, { error: 'locked' })
      return
    }
    return next()
  })

  /**
   * WebSocket 升级闸：`/api/remote.mux` 的升级不经过 connection/request，
   * 必须单独拦截。未解锁时直接回 401 并断开 socket。
   */
  let upgradeDispose = null
  if (ctx.on && typeof ctx.on === 'function') {
    // 挂一条 waterfall 监听：所有升级先过本闸。ctx.on 的监听随 fiber 卸载自动移除，
    // 这里仍保留 disposer 以便显式清理。
    try {
      const dispose = ctx.on('webserver/upgrade', async (req, socket, head, peer, next) => {
        if (!configured() || isValidToken(req)) return next()
        try {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          socket.end()
        } catch { /* 忽略 */ }
        try { socket.destroy() } catch { /* 忽略 */ }
      })
      if (typeof dispose === 'function') upgradeDispose = dispose
    } catch { /* 老版本宿主无该事件：降级忽略 */ }
  }

  /**
   * 路由注册辅助：收集 disposer，供卸载时统一释放。
   *
   * ⚠️ 必须走 ctx.effect —— 裸调 ctx.webServer.register 的返回值被丢弃后，
   * 插件卸载（HMR 禁用/启用、配置变更重载）不会撤销路由，下次 apply 注册
   * 同一路径即抛 `webserver: duplicate exact route`（实测踩到，
   * application: failed）。见文件末尾的清理 effect。
   */
  const registered = []
  const route = (path, handler) => {
    registered.push(ctx.webServer.register({ kind: 'exact', path, handler }))
  }

  /** 暴露锁定状态（客户端据此决定是否挂遮罩）。锁定态不暴露文件路径。 */
  route('/api/dsh-lock/status', async (req, res) => {
    reloadCredential()
    const s = readSettings()
    const unlocked = isValidToken(req)
    const base = {
      configured: configured(),
      unlocked,
      autoLockMinutes: s.autoLockMinutes,
      setupDismissed: s.setupDismissed,
    }
    // 只回相对路径：既准确，也不必把用户主目录暴露给页面；
    // 未解锁/已设密码时不暴露凭据路径，避免信息泄露。
    if (!configured() || unlocked) {
      base.credentialsPath = `${LOCK_DIR_SUBPATH}/${CREDENTIALS_FILENAME}`
    }
    sendJson(res, 200, base)
  })

  /** 首次设密码（仅在未设密码时可用）。 */
  route('/api/dsh-lock/setup', async (req, res) => {
    reloadCredential()
    if (configured()) {
      sendJson(res, 409, { error: 'already-configured' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    if (verifyInFlight) {
      sendJson(res, 429, { error: 'too-many-attempts', retryInMs: 1000 })
      return
    }
    verifyInFlight = true
    let body
    try {
      body = await parseJsonBody(req, res)
      if (body === undefined) {
        verifyInFlight = false
        return
      }
    } catch (err) {
      verifyInFlight = false
      throw err
    }
    const password = body.password
    if (typeof password !== 'string' || password.length < 4) {
      verifyInFlight = false
      sendJson(res, 400, { error: 'password-too-short', minLength: 4 })
      return
    }
    try {
      cachedCredential = await makeCredential(password)
      writePrivate(paths().credentialsFile, cachedCredential)
      credentialCorrupt = false
      // 已设密码 → 引导使命结束，清掉「暂不设置」标记（保留自动锁定档位）。
      writePrivate(paths().settingsFile, { ...readSettings(), setupDismissed: false })
      issueToken(req, res)
      sendJson(res, 200, { ok: true })
    } finally {
      verifyInFlight = false
    }
  })

  /**
   * 记录「暂不设置」：用户在首屏引导里选择了不启用密码。
   *
   * 为什么需要：引导只在「未设密码」时出现。若不落盘，用户每次刷新页面
   * 都会被重新弹一次引导 —— 对已明确拒绝的用户是骚扰（实测反馈）。
   * 故持久化到 settings.json（宿主侧），跨刷新/跨浏览器均生效。
   * 之后仍可从侧栏「设置访问密码」按钮手动拉起引导。
   */
  route('/api/dsh-lock/dismiss-setup', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    // 已设密码且未解锁时不允许写设置（防止已认证但被锁的页面改状态）。
    if (configured() && !isValidToken(req)) {
      sendJson(res, 401, { error: 'locked' })
      return
    }
    writePrivate(paths().settingsFile, { ...readSettings(), setupDismissed: true })
    sendJson(res, 200, { ok: true, setupDismissed: true })
  })

  /** 解锁。 */
  route('/api/dsh-lock/unlock', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    reloadCredential()
    if (credentialCorrupt) {
      sendJson(res, 423, { error: 'credentials-corrupt' })
      return
    }
    if (!configured()) {
      sendJson(res, 200, { ok: true, configured: false })
      return
    }
    const now = Date.now()
    if (now < blockedUntil) {
      sendJson(res, 429, { error: 'too-many-attempts', retryInMs: blockedUntil - now })
      return
    }
    // 并发单飞：verify 在途时直接拒绝，堵住「并发 N 次全放行」的绕过，
    // 也避免多个 32MB scrypt 同时跑爆内存。必须在读请求体之前占位，
    // 否则并发请求会在 await parseJsonBody 的窗口里同时越过检查。
    if (verifyInFlight) {
      sendJson(res, 429, { error: 'too-many-attempts', retryInMs: 1000 })
      return
    }
    verifyInFlight = true
    let body
    try {
      body = await parseJsonBody(req, res)
      if (body === undefined) {
        verifyInFlight = false
        return
      }
    } catch (err) {
      verifyInFlight = false
      throw err
    }
    const password = body.password
    // 进入校验前即计数并设封禁，保证并发窗口内后续请求看到一致的 blockedUntil。
    try {
      let ok = false
      if (typeof password === 'string') {
        ok = await verify(cachedCredential, password)
      }
      if (!ok) {
        failures += 1
        blockedUntil =
          failures > FREE_ATTEMPTS
            ? Date.now() + Math.min(BACKOFF_BASE_MS * 2 ** (failures - FREE_ATTEMPTS - 1), BACKOFF_MAX_MS)
            : 0
        sendJson(res, 401, { error: 'invalid-password', attempts: failures })
        return
      }
      failures = 0
      blockedUntil = 0
      issueToken(req, res)
      sendJson(res, 200, { ok: true })
    } finally {
      verifyInFlight = false
    }
  })

  /** 手动/自动锁定：吊销全部 token，所有标签页同时回到锁定态。 */
  route('/api/dsh-lock/lock', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    // 锁定是全局破坏性动作：要求持有有效 token，防止任意未解锁请求
    // 把所有人踢下线（DoS）。
    if (configured() && !isValidToken(req)) {
      sendJson(res, 401, { error: 'locked' })
      return
    }
    revokeAll()
    clearTokenCookie(req, res)
    sendJson(res, 200, { ok: true })
  })

  /** 自动锁定档位读写（设置页使用）。 */
  route('/api/dsh-lock/settings', async (req, res) => {
    if (req.method === 'GET') {
      if (configured() && !isValidToken(req)) {
        sendJson(res, 401, { error: 'locked' })
        return
      }
      sendJson(res, 200, readSettings())
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    if (configured() && !isValidToken(req)) {
      sendJson(res, 401, { error: 'locked' })
      return
    }
    const body = await parseJsonBody(req, res)
    if (body === undefined) return
    const minutes = body.autoLockMinutes
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0 || minutes > 1440) {
      sendJson(res, 400, { error: 'invalid-value' })
      return
    }
    settings = { ...settings, autoLockMinutes: Math.floor(minutes) }
    writePrivate(paths().settingsFile, settings)
    sendJson(res, 200, settings)
  })

  /**
   * 改密码：需持有有效 token（已解锁）或用旧密码。
   * 顺序：先吊销旧会话 → 再落盘 → 最后签发新 token，确保旧 token 立即失效。
   */
  route('/api/dsh-lock/change', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    reloadCredential()
    if (credentialCorrupt) {
      sendJson(res, 423, { error: 'credentials-corrupt' })
      return
    }
    if (!configured()) {
      sendJson(res, 409, { error: 'not-configured' })
      return
    }
    if (verifyInFlight) {
      sendJson(res, 429, { error: 'too-many-attempts', retryInMs: 1000 })
      return
    }
    verifyInFlight = true
    let body
    try {
      body = await parseJsonBody(req, res)
      if (body === undefined) {
        verifyInFlight = false
        return
      }
    } catch (err) {
      verifyInFlight = false
      throw err
    }
    try {
      // 未解锁时必须提供旧密码；已解锁则允许直接改。
      const tokenOk = isValidToken(req)
      if (!tokenOk) {
        const okOld =
          typeof body.currentPassword === 'string' && (await verify(cachedCredential, body.currentPassword))
        if (!okOld) {
          failures += 1
          sendJson(res, 401, { error: 'invalid-password' })
          return
        }
      }
      if (typeof body.newPassword !== 'string' || body.newPassword.length < 4) {
        sendJson(res, 400, { error: 'password-too-short', minLength: 4 })
        return
      }
      // 与当前密码相同则拒绝（避免无意义改密）。
      if (typeof body.newPassword === 'string') {
        const same = await verify(cachedCredential, body.newPassword).catch(() => false)
        if (same) {
          sendJson(res, 400, { error: 'password-unchanged' })
          return
        }
      }
      const next = await makeCredential(body.newPassword)
      revokeAll()
      cachedCredential = next
      writePrivate(paths().credentialsFile, next)
      failures = 0
      blockedUntil = 0
      issueToken(req, res)
      sendJson(res, 200, { ok: true })
    } finally {
      verifyInFlight = false
    }
  })

  /**
   * 重置（删除凭据文件 = 恢复未设密码状态）。
   * 刻意不要求密码——这是本机用户的自我救援路径，与威胁模型一致；
   * 但需已解锁才能重置，避免任何人打开页面就能把锁拆掉。
   */
  route('/api/dsh-lock/reset', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed' })
      return
    }
    if (configured() && !isValidToken(req)) {
      sendJson(res, 401, { error: 'locked' })
      return
    }
    if (existsSync(paths().credentialsFile)) unlinkSync(paths().credentialsFile)
    cachedCredential = undefined
    credentialCorrupt = false
    revokeAll()
    // 重置后清掉「暂不设置」，让用户能重新看到设置引导；保留自动锁定档位。
    try {
      writePrivate(paths().settingsFile, { ...readSettings(), setupDismissed: false })
    } catch { /* 忽略 */ }
    clearTokenCookie(req, res)
    sendJson(res, 200, { ok: true, configured: false })
  })

  ctx.logger?.info?.(`[${NAME}] 凭据文件：${paths().credentialsFile}`)

  // 卸载时清理：撤销全部路由 + 清空内存态。
  // 路由必须在此撤销，否则 HMR 重新 apply 会撞 duplicate route。
  ctx.effect(() => () => {
    while (registered.length > 0) {
      const dispose = registered.pop()
      try {
        dispose()
      } catch {
        /* 已被撤销：忽略 */
      }
    }
    if (typeof upgradeDispose === 'function') {
      try { upgradeDispose() } catch { /* 忽略 */ }
      upgradeDispose = null
    }
    tokens.clear()
  })
}