// Electron 主进程：创建加载后端页面的桌面窗口，并提供托盘常驻、单实例、
// 窗口尺寸记忆、安全导航限制与歌词桥接 IPC；桌面歌词窗由 lyrics-window.cjs 管理
const path = require('node:path')
const os = require('node:os')
const tls = require('node:tls')
const nodeNet = require('node:net')
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen, globalShortcut, net, dialog, session } = require('electron')
const { loadSettings, updateSettings } = require('./settings.cjs')
const {
  normalizeFingerprint,
  isTrustableCertificateError,
  describeCertificateError,
  describeTlsAuthorizationError,
  normalizeOrigin,
  certificateInfoFromElectron,
  certificateInfoFromPeer,
  formatCertificateDate,
} = require('./cert-trust.cjs')
const desktopVersion = require('./version.json')
const { parseCompat, formatCompat, negotiate, actionText } = require('./compat.cjs')
const { createLyricsWindowManager } = require('./lyrics-window.cjs')
const { createLyricsSettingsWindowManager } = require('./lyrics-settings-window.cjs')
const { readLyricsSettings, updateLyricsSettings } = require('./lyrics-settings.cjs')
const { createAppServer } = require('./app-server.cjs')
const { resolveActiveDist, downloadClientUpdate } = require('./hot-update.cjs')
const { initLogging, writeLog, describeUnknownError, getLogFile } = require('./diagnostic-log.cjs')
// 本地状态存储：解决回环端口随机导致 localStorage 无法跨启动保留的问题
const { registerLocalState, flushLocalState } = require('./local-state.cjs')

// 默认服务地址：本地 8080；环境变量 MOS_SERVER 仅作为首次启动的默认值
const DEFAULT_SERVER_URL = 'http://localhost:8080'

// 规范化服务器地址：只接受 http/https 的纯 origin。
// 拒绝账号密码、路径、查询串和锚点，避免把客户端锁在错误的子路径上。
function normalizeServerUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return ''
  const withScheme = /^https?:\/\//i.test(text) ? text : `http://${text}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    if (url.username !== '' || url.password !== '') return ''
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return ''
    return url.origin
  } catch {
    return ''
  }
}

// 当前服务地址：界面保存的值优先，其次环境变量，最后回退 localhost
let serverUrl = normalizeServerUrl(loadSettings().serverUrl)
  || normalizeServerUrl(process.env.MOS_SERVER)
  || DEFAULT_SERVER_URL

// 内置页面的本地回环服务实例：启动后提供客户端自带的前端资源并转发 /api
let appServer = null

// 连接测试超时（毫秒）：无响应在这一时限后判定为不可达
const SERVER_TEST_TIMEOUT = 5000

// 把网络错误翻译成可读结论：Electron 的错误信息是 net::ERR_* 形式，
// 直接展示对用户没有帮助，这里按常见原因归类
function describeNetworkError(error) {
  const message = typeof error?.message === 'string' ? error.message : ''
  if (message.includes('ERR_NAME_NOT_RESOLVED') || message.includes('ENOTFOUND')) return '无法解析主机名'
  if (message.includes('ERR_CONNECTION_REFUSED') || message.includes('ECONNREFUSED')) return '连接被拒绝，服务可能未启动'
  if (message.includes('ERR_CONNECTION_TIMED_OUT') || message.includes('ETIMEDOUT')) return '连接超时'
  // 局域网不可达：macOS 15 起应用访问局域网需要「本地网络」权限，
  // 被拦时系统返回的是主机不可达而不是连接被拒，提示要指明这一点，避免误判为地址或证书问题
  if (message.includes('ERR_ADDRESS_UNREACHABLE') || message.includes('EHOSTUNREACH') || message.includes('ENETUNREACH')) {
    return '局域网地址不可达（可能是系统「本地网络」权限未开启）'
  }
  if (message.includes('ERR_CONNECTION_CLOSED')) return '连接被服务端关闭'
  if (message.includes('ERR_CONNECTION_RESET') || message.includes('ECONNRESET')) return '连接被重置'
  if (message.includes('ERR_INTERNET_DISCONNECTED')) return '本机网络未连接'
  // HTTPS 证书类错误统一归为「证书不受信任」，提示用户去信任证书或改用 http
  if (message.includes('ERR_CERT_')) return 'HTTPS 证书不受信任、已过期或与地址不匹配'
  return message === '' ? '未知网络错误' : message
}

// 测试服务器地址是否可访问：只探测、不保存，也不修改当前连接。
// 用 /api/auth/me 作为探针：本服务无论是否登录都会返回 JSON
// （200 {username} 或 401 {error}），据此区分「本音乐服务」与「其它 HTTP 服务」。
async function testServerUrl(target) {
  // 测试期间临时允许目标 origin 参与证书校验与确认；
  // 测试结束后立即移除，避免未保存的地址长期获得放行资格
  const targetOrigin = normalizeOrigin(target)
  if (targetOrigin !== '') pendingCertOrigins.add(targetOrigin)
  try {
    // HTTPS 先用 Node TLS 预探测证书：自签名证书在这里弹窗确认，
    // 避免 net.fetch 只返回一个无法区分原因的失败
    const probe = await probeServerCertificate(target)
    if (!probe.ok) return { ok: false, message: probe.message }

    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, SERVER_TEST_TIMEOUT)
    try {
      // no-store：测试结果必须反映当前状态，不能使用缓存
      const response = await net.fetch(`${target}/api/auth/me`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      })
      const status = response.status
      // 读取响应体用于确认是否为本服务的 JSON；读取失败按非本服务处理
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      if (status === 401) {
        // 未登录是正常状态：服务在线即可判定连接成功
        if (body !== null && typeof body === 'object' && typeof body.error === 'string') {
          return { ok: true, message: '连接成功（服务在线，当前未登录）' }
        }
        return { ok: false, message: `可以访问，但返回内容不像是音乐服务（HTTP ${status}）` }
      }
      if (status === 200) {
        if (body !== null && typeof body === 'object' && typeof body.username === 'string') {
          return { ok: true, message: '连接成功' }
        }
        return { ok: false, message: `可以访问，但返回内容不像是音乐服务（HTTP ${status}）` }
      }
      return { ok: false, message: `可以访问，但不是音乐服务或服务异常（HTTP ${status}）` }
    } catch (error) {
      // abort 由超时触发；其它网络错误按具体原因说明
      if (controller.signal.aborted) {
        return { ok: false, message: `连接超时（${SERVER_TEST_TIMEOUT / 1000} 秒）` }
      }
      return { ok: false, message: `无法连接：${describeNetworkError(error)}` }
    } finally {
      clearTimeout(timer)
    }
  } finally {
    if (targetOrigin !== '') pendingCertOrigins.delete(targetOrigin)
  }
}

// 默认窗口尺寸：无有效尺寸记忆时使用（契约锁定 1200×800）
const DEFAULT_WIDTH = 1200
const DEFAULT_HEIGHT = 800
// 窗口尺寸写盘去抖间隔：拖动/缩放过程中不频繁写盘
const BOUNDS_SAVE_DELAY = 500

// 主窗口引用（托盘点击、二次启动聚焦都依赖它）
let mainWindow = null
// 托盘引用：必须保持全局，避免被 GC 回收导致托盘图标消失
let tray = null
// 是否处于真正的退出流程：false 时关闭窗口只隐藏到托盘
let isQuitting = false
// 桌面歌词窗管理器：首次 toggle 时才创建歌词窗，退出时统一销毁；
// 最近一次歌词载荷由管理器内部暂存，主进程不再重复持有
let lyricsManager = null
// 桌面歌词设置窗管理器：单例，重复点击设置按钮只聚焦
let lyricsSettingsWindow = null
// 服务器地址恢复窗口：本地 HTML，不依赖服务器，地址填错时仍可打开
let serverSettingsWindow = null
// 窗口尺寸写盘定时器句柄
let boundsTimer = null

// 判断目标 URL 是否与服务器同源（协议 + 主机 + 端口）；解析失败一律视为不同源
function isSameOrigin(targetUrl) {
  try {
    return new URL(targetUrl).origin === new URL(serverUrl).origin
  } catch {
    return false
  }
}

// 内置页面所在的本地回环源（http://127.0.0.1:<端口>）；
// 内嵌前端未启动时为空串，此时回退到服务端下发页面
let appOrigin = ''

// 判断目标 URL 是否指向客户端内置页面
function isAppOrigin(targetUrl) {
  if (appOrigin === '') return false
  try {
    return new URL(targetUrl).origin === appOrigin
  } catch {
    return false
  }
}

// 校验 IPC 发送方：内置页面只接受主窗口自身；
// 回退模式下仍按服务器同源判断，其余来源直接丢弃
function isTrustedSender(event) {
  if (mainWindow !== null && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) return true
  const frameUrl = event.senderFrame?.url
  return typeof frameUrl === 'string' && (isAppOrigin(frameUrl) || isSameOrigin(frameUrl))
}

// 判断是否来自本地服务器地址恢复窗（file:// 页面，不属于服务器同源）
function isRecoverySender(event) {
  return serverSettingsWindow !== null
    && !serverSettingsWindow.isDestroyed()
    && event.sender === serverSettingsWindow.webContents
}

// ===== 应用内证书信任 =====
// 信任粒度：origin（协议 + 主机 + 端口）+ SHA-256 指纹。
// 「仅本次」只放内存；「始终」写入 settings.json 的 trustedCertificates。
// 不使用 --ignore-certificate-errors，也不把证书装进系统钥匙串。
const sessionTrustedCertificates = new Map() // origin -> Set<fingerprint>
const certTrustPrompts = new Map()           // origin|fingerprint -> Promise<boolean>
// 连接测试可能访问尚未保存的地址：测试期间临时允许该 origin 参与证书确认
const pendingCertOrigins = new Set()
// 最近一次证书确认时间：用于避免取消后紧接着再弹「加载失败」对话框
let certPromptAt = 0

// 读取持久化的证书信任表；结构非法或指纹无效的条目直接忽略
function trustedCertificateStore() {
  const raw = loadSettings().trustedCertificates
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const store = {}
  for (const [origin, entry] of Object.entries(raw)) {
    if (typeof origin !== 'string' || entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const fingerprint = normalizeFingerprint(entry.fingerprint)
    if (fingerprint === '') continue
    store[origin] = {
      fingerprint,
      subject: typeof entry.subject === 'string' ? entry.subject : '',
      issuer: typeof entry.issuer === 'string' ? entry.issuer : '',
      addedAt: typeof entry.addedAt === 'string' ? entry.addedAt : '',
      expiresAt: Number(entry.expiresAt) || 0,
    }
  }
  return store
}

// 判断某个 origin 是否已经持久信任了指定指纹
function isPersistentlyTrusted(origin, fingerprint) {
  const entry = trustedCertificateStore()[origin]
  return entry !== undefined && entry.fingerprint === fingerprint
}

// 判断某个 origin 是否在本次进程内被临时信任
function isSessionTrusted(origin, fingerprint) {
  return sessionTrustedCertificates.get(origin)?.has(fingerprint) === true
}

// 综合判断：持久信任或本次信任任一命中即可
function isCertificateTrusted(origin, fingerprint) {
  if (fingerprint === '') return false
  return isPersistentlyTrusted(origin, fingerprint) || isSessionTrusted(origin, fingerprint)
}

// 记录「仅本次信任」：不落盘，退出客户端后失效
function rememberSessionCertificate(origin, fingerprint) {
  const set = sessionTrustedCertificates.get(origin) ?? new Set()
  set.add(fingerprint)
  sessionTrustedCertificates.set(origin, set)
}

// 记录「始终信任」：写入 settings.json；同一 origin 只保留最新指纹
function rememberPersistentCertificate(origin, info) {
  const store = trustedCertificateStore()
  store[origin] = {
    fingerprint: info.fingerprint,
    subject: info.subject,
    issuer: info.issuer,
    addedAt: new Date().toISOString(),
    expiresAt: info.validExpiry,
  }
  updateSettings({ trustedCertificates: store })
}

// 撤销某个 origin 的持久信任；同时清理本次进程内的临时信任
function forgetTrustedCertificate(origin) {
  const store = trustedCertificateStore()
  if (store[origin] !== undefined) {
    delete store[origin]
    updateSettings({ trustedCertificates: store })
  }
  sessionTrustedCertificates.delete(origin)
}

// 只有当前服务器与正在测试的地址允许进入证书确认流程，防止任意页面触发信任弹窗
function isAllowedCertificateOrigin(origin) {
  if (origin === '') return false
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  } catch {
    return false
  }
  if (origin === normalizeOrigin(serverUrl)) return true
  return pendingCertOrigins.has(origin)
}

// 证书校验回调只拿得到 hostname（没有端口），按主机名匹配允许范围
function isAllowedCertificateHost(hostname) {
  const target = String(hostname ?? '').toLowerCase()
  if (target === '') return false
  try {
    if (new URL(serverUrl).hostname.toLowerCase() === target) return true
  } catch {
    // serverUrl 理论上已经归一化，解析失败时继续检查测试地址
  }
  for (const origin of pendingCertOrigins) {
    try {
      if (new URL(origin).hostname.toLowerCase() === target) return true
    } catch {
      // 忽略非法测试地址
    }
  }
  return false
}

// 按主机名与指纹判断是否已信任：用于 setCertificateVerifyProc（拿不到端口）
function isCertificateTrustedForHost(hostname, fingerprint) {
  const target = String(hostname ?? '').toLowerCase()
  if (target === '' || fingerprint === '') return false
  for (const [origin, entry] of Object.entries(trustedCertificateStore())) {
    try {
      if (new URL(origin).hostname.toLowerCase() === target && entry.fingerprint === fingerprint) return true
    } catch {
      // 忽略历史遗留的非法 origin
    }
  }
  for (const [origin, fingerprints] of sessionTrustedCertificates) {
    try {
      if (new URL(origin).hostname.toLowerCase() === target && fingerprints.has(fingerprint)) return true
    } catch {
      // 忽略非法 origin
    }
  }
  return false
}

// 证书确认框的父窗口：优先本地恢复窗，其次是主窗口；都不可用时用系统默认
function certificateDialogParent() {
  if (serverSettingsWindow !== null && !serverSettingsWindow.isDestroyed() && serverSettingsWindow.isVisible()) {
    return serverSettingsWindow
  }
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) mainWindow.show()
    return mainWindow
  }
  return BrowserWindow.getFocusedWindow()
}

// 展示证书详情并让用户选择：仅本次 / 始终 / 取消。
// 默认按钮是「取消」，避免误触信任来路不明的证书。
async function promptCertificateTrust(origin, info, reason) {
  const oldEntry = trustedCertificateStore()[origin]
  const detail = [
    `服务器：${origin}`,
    `原因：${reason}`,
    `证书主体：${info.subject === '' ? '未知' : info.subject}`,
    `颁发者：${info.issuer === '' ? '未知' : info.issuer}`,
    `有效期：${formatCertificateDate(info.validStart)} 至 ${formatCertificateDate(info.validExpiry)}`,
    `SHA-256 指纹：${info.fingerprint}`,
    oldEntry !== undefined && oldEntry.fingerprint !== info.fingerprint
      ? `此前信任的指纹：${oldEntry.fingerprint}（与当前证书不一致）`
      : '',
    '只有当这是你自己的服务器时才继续；首次连接请与服务器上的证书指纹核对。',
  ].filter((line) => line !== '').join('\n\n')

  const options = {
    type: 'warning',
    title: '服务器证书未受信任',
    message: '是否信任这台服务器的证书？',
    detail,
    buttons: ['仅本次信任', '始终信任此证书', '取消'],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
  }
  const parent = certificateDialogParent()
  const result = parent !== null && parent !== undefined
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options)
  certPromptAt = Date.now()

  if (result.response === 0) {
    rememberSessionCertificate(origin, info.fingerprint)
    return true
  }
  if (result.response === 1) {
    rememberPersistentCertificate(origin, info)
    rememberSessionCertificate(origin, info.fingerprint)
    return true
  }
  return false
}

// 同一张证书的多个并发请求共用一次弹窗，避免主框架与子资源各弹一次
function ensureCertificateTrusted(origin, info, reason) {
  if (info.fingerprint === '') return Promise.resolve(false)
  if (isCertificateTrusted(origin, info.fingerprint)) return Promise.resolve(true)

  const key = `${origin}|${info.fingerprint}`
  const existing = certTrustPrompts.get(key)
  if (existing !== undefined) return existing

  const promise = promptCertificateTrust(origin, info, reason)
    .catch(() => false)
    .finally(() => { certTrustPrompts.delete(key) })
  certTrustPrompts.set(key, promise)
  return promise
}

// 主窗口/子资源遇到证书错误：只处理允许的 origin，用户确认后放行本次请求
app.on('certificate-error', (event, _webContents, url, error, certificate, callback) => {
  const origin = normalizeOrigin(url)
  if (!isAllowedCertificateOrigin(origin) || !isTrustableCertificateError(error)) {
    callback(false)
    return
  }
  const info = certificateInfoFromElectron(certificate)
  if (info.fingerprint === '') {
    callback(false)
    return
  }
  // 必须先阻止默认失败，再异步弹窗；确认后通过 callback(true) 放行
  event.preventDefault()
  ensureCertificateTrusted(origin, info, describeCertificateError(error))
    .then((trusted) => { callback(trusted) })
    .catch(() => { callback(false) })
})

// 安装会话级证书校验：已按指纹信任的证书直接放行，
// 其余交回 Chromium 默认校验（随后由 certificate-error 弹窗处理）。
function installCertificateVerification() {
  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    if (!isAllowedCertificateHost(request.hostname)) {
      callback(-3)
      return
    }
    const info = certificateInfoFromElectron(request.certificate)
    if (info.fingerprint !== '' && isCertificateTrustedForHost(request.hostname, info.fingerprint)) {
      callback(0)
      return
    }
    callback(-3)
  })
}

// TLS 预探测：连接测试在 net.fetch 之前先读取服务器证书，
// 让自签名证书能在测试阶段直接弹窗，而不是只返回一个笼统的失败。
function probeServerCertificate(target) {
  return new Promise((resolve) => {
    let url
    try {
      url = new URL(target)
    } catch {
      resolve({ ok: false, message: '服务器地址格式错误' })
      return
    }
    if (url.protocol !== 'https:') {
      resolve({ ok: true })
      return
    }

    const host = url.hostname
    const port = Number(url.port || 443)
    const origin = url.origin
    const socket = tls.connect({
      host,
      port,
      // IP 地址不发送 SNI；只有域名才设置 servername
      ...(nodeNet.isIP(host) === 0 ? { servername: host } : {}),
      rejectUnauthorized: false,
    })
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(result)
    }

    socket.setTimeout(SERVER_TEST_TIMEOUT, () => {
      finish({ ok: false, message: `连接超时（${SERVER_TEST_TIMEOUT / 1000} 秒）` })
    })
    socket.once('error', (error) => {
      finish({ ok: false, message: `无法连接：${describeNetworkError(error)}` })
    })
    socket.once('secureConnect', async () => {
      // 握手完成后关闭连接超时：接下来可能等待用户确认证书，
      // 不能让 5 秒超时在用户思考时把连接判死
      socket.setTimeout(0)
      const info = certificateInfoFromPeer(socket.getPeerCertificate())
      // 系统已信任：直接进入 HTTP 探测
      if (socket.authorized) {
        finish({ ok: true })
        return
      }
      const reason = describeTlsAuthorizationError(socket.authorizationError)
      if (isCertificateTrusted(origin, info.fingerprint)) {
        finish({ ok: true })
        return
      }

      try {
        const trusted = await ensureCertificateTrusted(origin, info, reason)
        if (!trusted) {
          finish({ ok: false, message: '未信任服务器证书，已取消连接' })
          return
        }
        finish({ ok: true })
      } catch {
        finish({ ok: false, message: '处理服务器证书失败' })
      }
    })
  })
}

// 启动时的 Node 侧连通性对照探测：只建立 TCP（HTTPS 再加 TLS 握手），
// 不触发证书信任弹窗，仅把结果写进诊断日志。
// 与 Chromium 网络栈的加载结果对比，可区分「进程级网络被拦」与「网络栈/代理问题」。
function probeServerConnectivity(target) {
  return new Promise((resolve) => {
    let url
    try {
      url = new URL(target)
    } catch {
      resolve({ ok: false, stage: 'parse', error: '地址格式错误' })
      return
    }
    const isTls = url.protocol === 'https:'
    const host = url.hostname
    const port = Number(url.port || (isTls ? 443 : 80))
    const startedAt = Date.now()
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ host, port, isTls, elapsedMs: Date.now() - startedAt, ...result })
    }
    // IP 地址不发送 SNI；只有域名才设置 servername
    const socket = isTls
      ? tls.connect({
        host,
        port,
        ...(nodeNet.isIP(host) === 0 ? { servername: host } : {}),
        rejectUnauthorized: false,
      })
      : nodeNet.connect({ host, port })

    socket.setTimeout(SERVER_TEST_TIMEOUT, () => {
      finish({ ok: false, stage: 'timeout', error: 'ETIMEDOUT' })
    })
    socket.once('error', (error) => {
      finish({ ok: false, stage: 'connect', ...describeUnknownError(error) })
    })
    if (isTls) {
      socket.once('secureConnect', () => {
        finish({
          ok: true,
          stage: 'secureConnect',
          // authorized=false 表示证书未被系统信任；对照时用于排除证书因素
          authorized: socket.authorized,
          authorizationError: socket.authorizationError ? String(socket.authorizationError) : '',
        })
      })
    } else {
      socket.once('connect', () => {
        finish({ ok: true, stage: 'connect' })
      })
    }
  })
}

// 启动环境基线：记录版本、平台、联网状态、系统代理结论与 Node 侧直连结果。
// 正式版从 Finder 启动时与终端环境不同（本地网络权限、系统代理），这几项是首要排查依据
function logStartupEnvironment() {
  writeLog('INFO', 'startup', {
    appVersion: desktopVersion.appVersion,
    compat: desktopVersion.compat,
    packaged: app.isPackaged,
    serverUrl,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    online: net.isOnline(),
    logFile: getLogFile(),
  })
  // 系统代理结论：若返回 PROXY 且该代理不可用，Chromium 会报 ERR_ADDRESS_UNREACHABLE
  session.defaultSession.resolveProxy(serverUrl)
    .then((proxy) => { writeLog('INFO', 'proxy', { serverUrl, proxy }) })
    .catch((error) => { writeLog('WARN', 'proxy-failed', describeUnknownError(error)) })
  // Node 侧直连对照：与页面加载结果同时看，才能判断是网络被拦还是网络栈问题
  probeServerConnectivity(serverUrl)
    .then((result) => { writeLog('INFO', 'node-probe', result) })
    .catch((error) => { writeLog('WARN', 'node-probe-failed', describeUnknownError(error)) })
}

// 主窗口加载失败对话框是否已显示：避免同一轮失败重复弹窗
let loadFailureDialogVisible = false
// 最近一次已提示过的版本组合：避免页面刷新/跳转时重复弹同一个版本提示
let versionNoticeKey = ''

// 主窗口加载失败时不能只留一个白窗口：弹出原生对话框说明原因，
// 并提供「重试 / 服务器地址… / 退出」三个出口。
// 常见原因：服务未启动、地址填错、HTTPS 自签名证书未受信任。
function showLoadFailure(errorDescription) {
  if (isQuitting || loadFailureDialogVisible) return
  // 证书确认刚结束（尤其是用户选择取消）时不再叠加一个通用的加载失败提示
  if (/ERR_CERT_/.test(errorDescription) && Date.now() - certPromptAt < 10000) return
  loadFailureDialogVisible = true

  const reason = describeNetworkError({ message: errorDescription })
  // 证书错误额外给出可执行的下一步，避免用户只看到英文错误码
  const certHint = /ERR_CERT_/.test(errorDescription)
    ? '如果服务器使用自签名 HTTPS 证书，请先在系统中信任该证书；也可以在托盘菜单「服务器地址…」中改用 http 地址。'
    : ''
  // 局域网不可达时指向 macOS 的「本地网络」权限：这是正式版最常见的失败原因
  const localNetworkHint = /ERR_ADDRESS_UNREACHABLE|EHOSTUNREACH|ENETUNREACH/.test(errorDescription)
    ? '如果服务器在同一局域网内，请打开「系统设置 → 隐私与安全性 → 本地网络」，允许「家庭云音乐」访问，然后重新打开客户端。'
    : ''
  // 附带日志路径：正式版没有终端输出，出问题时可以直接把日志文件发出来定位
  const logHint = getLogFile() === '' ? '' : `诊断日志：${getLogFile()}`
  const detail = [`服务器：${serverUrl}`, `原因：${reason}`, certHint, localNetworkHint, logHint]
    .filter((line) => line !== '')
    .join('\n\n')

  const win = mainWindow !== null && !mainWindow.isDestroyed() ? mainWindow : null
  // 加载失败时 ready-to-show 可能不会触发，先显示窗口再挂对话框，
  // 否则提示框会依附在一个不可见窗口上
  if (win !== null && !win.isVisible()) win.show()

  const options = {
    type: 'error',
    title: '无法打开页面',
    message: '无法连接音乐服务',
    detail,
    buttons: ['重试', '服务器地址…', '退出'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  }
  const result = win !== null ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
  result.then(({ response }) => {
    loadFailureDialogVisible = false
    if (isQuitting) return
    if (response === 0) {
      loadMainWindow()
    } else if (response === 1) {
      openServerSettings()
    } else {
      app.quit()
    }
  }).catch(() => {
    loadFailureDialogVisible = false
  })
}

// 解析服务端返回的 compat 对象；字段非法时返回 null
function parseCompatObject(value) {
  if (value === null || typeof value !== 'object') return null
  const current = Number(value.current)
  const max = Number(value.max)
  const min = Number(value.min)
  if (![current, max, min].every((item) => Number.isInteger(item) && item >= 0)) return null
  if (min > current || current > max) return null
  return { current, max, min }
}

// 页面加载完成后检查服务端版本：
// 旧服务端没有 /api/version 时只提示一次；协议不兼容时说明该升级哪一端。
// 这里使用主进程原生对话框，因此即使服务端下发的是旧前端也能看到提示。
async function checkServerVersion() {
  if (mainWindow === null || mainWindow.isDestroyed()) return
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, SERVER_TEST_TIMEOUT)
  try {
    const response = await net.fetch(`${serverUrl}/api/version`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    })
    // 旧服务端没有 /api/version：未匹配路由会落到 /api/ 鉴权，返回 401；
    // 也有部署可能直接返回 404。两种情况都按“不支持版本协商”提示。
    if (response.status === 404 || response.status === 401) {
      const key = `legacy|${serverUrl}`
      if (versionNoticeKey === key) return
      versionNoticeKey = key
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '服务端版本较旧',
        message: '服务端不支持版本协商',
        detail: `客户端 ${desktopVersion.appVersion}（协议 ${desktopVersion.compat}）\n服务端未提供 /api/version，可能是旧版本。\n新功能可能不可用，建议升级服务端。`,
        buttons: ['继续使用', '服务器地址…'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      if (!isQuitting && result.response === 1) openServerSettings()
      return
    }
    if (!response.ok) return
    const data = await response.json()
    const serverVersion = typeof data?.appVersion === 'string' ? data.appVersion : ''
    const serverCompat = parseCompatObject(data?.compat) ?? parseCompat(data?.compatCode)
    const clientCompat = parseCompat(desktopVersion.compat)
    if (serverVersion === '' || serverCompat === null || clientCompat === null) return

    const negotiation = negotiate(clientCompat, serverCompat)
    if (negotiation.compatible) return
    const key = `${serverUrl}|${serverVersion}|${negotiation.action}`
    if (versionNoticeKey === key) return
    versionNoticeKey = key

    const result = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '版本不兼容',
      message: '客户端与服务端版本不兼容',
      detail: [
        `客户端 ${desktopVersion.appVersion}（协议 ${formatCompat(clientCompat)}）`,
        `服务端 ${serverVersion}（协议 ${formatCompat(serverCompat)}）`,
        actionText(negotiation.action),
      ].join('\n'),
      buttons: ['继续使用', '退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    if (!isQuitting && result.response === 1) app.quit()
  } catch (error) {
    // 网络失败由 did-fail-load 统一提示；这里把版本检查的失败原因也记进诊断日志
    writeLog('WARN', 'version-check-failed', {
      url: `${serverUrl}/api/version`,
      ...describeUnknownError(error),
    })
  } finally {
    clearTimeout(timer)
  }
}

// 加载主窗口页面：内置页面优先，异常时回退到服务端下发页面。
// 失败由 did-fail-load 统一提示，这里只记录日志。
function loadMainWindow() {
  if (mainWindow === null || mainWindow.isDestroyed()) return
  // 内置前端由本地回环服务提供，/api 请求由该服务转发到当前服务器；
  // 未构建内置资源时（开发模式）仍加载服务端页面
  const pageUrl = appOrigin !== '' ? `${appOrigin}/` : serverUrl
  writeLog('INFO', 'load-start', { serverUrl, pageUrl })
  mainWindow.loadURL(pageUrl).catch((error) => {
    // ERR_ABORTED 来自退出或重新加载时的正常中断，不属于故障
    if (error.code === 'ERR_ABORTED') return
    // 诊断日志：loadURL 的 reject 与 did-fail-load 互为补充，两边都记便于比对
    writeLog('ERROR', 'load-reject', { serverUrl, pageUrl, ...describeUnknownError(error) })
    console.error(`无法加载页面（${pageUrl}）：${error.message}`)
  })
}

// 确认当前 https 服务器证书是否已放行：已信任直接通过，
// 首次启动或换到新地址时走与「测试连接」相同的 TLS 探测与弹窗流程。
//
// 必须在任何 /api 代理请求之前调用：Chromium 会缓存「证书错误」结论，
// 先失败一次再信任证书，同进程内后续请求仍然被挡（页面能打开但接口全挂）。
async function ensureServerCertificateReady() {
  if (!serverUrl.startsWith('https://')) return
  const result = await probeServerCertificate(serverUrl)
  writeLog(result.ok ? 'INFO' : 'WARN', 'server-certificate-probe', {
    serverUrl,
    ok: result.ok,
    message: result.message,
  })
}

// 应用新的服务器地址：持久化后关闭所有依赖旧地址的窗口，再重载主窗口。
// 歌词窗/搜索窗/歌词设置窗都按新地址在下次打开时重建。
// 地址未变化时也重载主窗口：设置页的「保存」同时充当连接失败后的重试入口。
async function applyServerUrl(next) {
  const changed = next !== serverUrl
  serverUrl = next
  updateSettings({ serverUrl: next })
  if (changed) {
    lyricsManager?.disposeAll()
    lyricsSettingsWindow?.destroy()
  }
  // 先确认证书再加载页面：页面一加载就会打 /api，证书没放行会让首个请求失败并被缓存
  await ensureServerCertificateReady()
  loadMainWindow()
}

// 打开本地服务器地址恢复窗：页面不依赖当前服务器，
// 即使填错地址导致主窗口打不开，也能从菜单/托盘回来修改。
function openServerSettings() {
  if (serverSettingsWindow !== null && !serverSettingsWindow.isDestroyed()) {
    serverSettingsWindow.focus()
    return
  }
  serverSettingsWindow = new BrowserWindow({
    width: 460,
    height: 300,
    resizable: false,
    title: '服务器地址',
    show: false,
    // 不设置 parent：主窗口可能被隐藏到托盘或停在错误页，
    // 恢复窗必须始终能独立显示在前台
    webPreferences: {
      preload: path.join(__dirname, 'server-settings-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  serverSettingsWindow.setMenuBarVisibility(false)
  serverSettingsWindow.once('ready-to-show', () => { serverSettingsWindow?.show() })
  serverSettingsWindow.on('closed', () => { serverSettingsWindow = null })
  serverSettingsWindow.loadFile(path.join(__dirname, 'server-settings.html')).catch((error) => {
    console.error(`无法加载服务器地址窗口：${error.message}`)
  })
}

// 判断恢复的坐标是否仍落在任一显示器工作区内（至少保留 50×50 可点击区域），
// 显示器拔插或分辨率变化后避免窗口出现在屏幕外
function isBoundsVisible(x, y, width, height) {
  return screen.getAllDisplays().some(({ workArea }) => {
    const overlapWidth = Math.min(x + width, workArea.x + workArea.width) - Math.max(x, workArea.x)
    const overlapHeight = Math.min(y + height, workArea.y + workArea.height) - Math.max(y, workArea.y)
    return overlapWidth >= 50 && overlapHeight >= 50
  })
}

// 从 settings.json 读取窗口位置与尺寸：非法值回退默认尺寸，坐标缺失时交由系统决定
function loadWindowBounds() {
  const saved = loadSettings().window
  if (typeof saved !== 'object' || saved === null) {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }
  }
  const { width, height, x, y } = saved
  // 尺寸必须是正数有限值，否则窗口可能不可见
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }
  }
  const bounds = { width, height }
  // 坐标是可选项：首次运行尚未写入；仅接受有限数字，且必须仍落在某个显示器工作区内
  if (Number.isFinite(x) && Number.isFinite(y) && isBoundsVisible(x, y, width, height)) {
    bounds.x = x
    bounds.y = y
  }
  return bounds
}

// 去抖保存当前窗口几何信息：resize/move 高频触发，500ms 内只写一次最新值
function scheduleBoundsSave() {
  if (boundsTimer !== null) clearTimeout(boundsTimer)
  boundsTimer = setTimeout(() => {
    boundsTimer = null
    if (mainWindow === null || mainWindow.isDestroyed()) return
    const { width, height, x, y } = mainWindow.getBounds()
    // 只更新 window 字段并合并写盘，保留任务 10 可能写入的 lyrics 等字段
    updateSettings({ window: { width, height, x, y } })
  }, BOUNDS_SAVE_DELAY)
}

// 切换主窗口显示/隐藏：托盘点击与托盘菜单共用
function toggleWindow() {
  if (mainWindow === null || mainWindow.isDestroyed()) return
  if (mainWindow.isVisible()) {
    mainWindow.hide()
  } else {
    mainWindow.show()
    mainWindow.focus()
  }
}

// 创建主窗口：安全配置逐项显式声明（上下文隔离开、Node 集成关、沙箱开）
function createWindow() {
  mainWindow = new BrowserWindow({
    ...loadWindowBounds(),
    // 首屏就绪前不显示，避免白屏闪烁
    show: false,
    webPreferences: {
      // 预加载脚本：页面与主进程之间唯一的白名单桥接入口
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  // 安全：页面只允许在客户端内置页面或当前服务器同源范围内导航；
  // will-navigate 覆盖页面内跳转，will-redirect 覆盖服务端 302 等重定向（否则可被导向远程站点）
  const guardNavigation = (event, targetUrl) => {
    if (!isAppOrigin(targetUrl) && !isSameOrigin(targetUrl)) {
      event.preventDefault()
    }
  }
  mainWindow.webContents.on('will-navigate', guardNavigation)
  mainWindow.webContents.on('will-redirect', guardNavigation)

  // 安全：拒绝一切新窗口请求（外链打开浏览器不在本任务范围）
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  // 页面主框架加载失败（服务未启动、地址错误、证书不受信）时给出可操作提示，
  // 避免正式版只显示一个没有内容的白窗口；子资源失败不打断使用。
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // 诊断日志：真实错误码优先记录，弹窗里只有翻译后的中文结论
    writeLog(isMainFrame ? 'ERROR' : 'WARN', 'load-fail', {
      errorCode,
      errorDescription,
      validatedURL,
      isMainFrame,
      serverUrl,
    })
    if (!isMainFrame) return
    // -3 = ERR_ABORTED：主动重载或退出时的正常中断
    if (errorCode === -3) return
    // 只处理内置页面或当前配置的服务地址，外部跳转失败不弹窗
    if (typeof validatedURL === 'string' && validatedURL !== '' && !isAppOrigin(validatedURL) && !isSameOrigin(validatedURL)) return
    showLoadFailure(errorDescription)
  })

  // 临时框架加载失败：能区分 DNS/连接阶段失败与页面渲染阶段失败，
  // 只写日志不弹窗，避免与 did-fail-load 的提示重复
  mainWindow.webContents.on('did-fail-provisional-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    writeLog(isMainFrame ? 'ERROR' : 'DEBUG', 'load-fail-provisional', {
      errorCode,
      errorDescription,
      validatedURL,
      isMainFrame,
    })
  })

  // 页面加载成功后做一次版本协商：旧服务端没有 /api/version 时给出原生提示，
  // 协议不兼容时明确说明升级客户端还是服务端
  mainWindow.webContents.on('did-finish-load', () => {
    void checkServerVersion()
  })

  // 渲染进程崩溃或被系统回收时同样给出明确提示，允许用户手动重新加载
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting) return
    const win = mainWindow !== null && !mainWindow.isDestroyed() ? mainWindow : null
    const options = {
      type: 'error',
      title: '页面异常',
      message: '页面进程异常退出',
      detail: `原因：${details.reason}`,
      buttons: ['重新加载', '退出'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    }
    const result = win !== null ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
    result.then(({ response }) => {
      if (isQuitting) return
      if (response === 0) {
        mainWindow?.reload()
      } else {
        app.quit()
      }
    }).catch(() => {})
  })

  // 关闭窗口不退出：隐藏到托盘，真正退出由托盘「退出」或应用菜单触发
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  // 拖动/缩放后去抖写盘，实现窗口尺寸记忆
  mainWindow.on('resize', scheduleBoundsSave)
  mainWindow.on('move', scheduleBoundsSave)

  // 加载后端服务（后端同源托管前端构建产物）；
  // 后端未启动时 loadURL 会 reject，必须捕获，否则产生未处理的 Promise 拒绝。
  // 这里只写日志、不弹阻塞式对话框，避免后端不可用时卡住启动流程。
  loadMainWindow()
}

// 创建托盘：macOS 用文本标题占位图标，菜单提供主窗口/歌词窗开关、穿透切换与退出
function createTray() {
  tray = new Tray(nativeImage.createEmpty())
  tray.setToolTip('家庭云音乐')
  const contextMenu = Menu.buildFromTemplate([
    { label: '显示/隐藏', click: toggleWindow },
    { type: 'separator' },
    // 桌面歌词入口：与主窗口同一管理器，首次点击才创建歌词窗
    { label: '显示/隐藏桌面歌词', click: () => { lyricsManager?.toggle() } },
    // 穿透恢复路径之一：穿透后歌词窗收不到鼠标事件，仍可通过托盘菜单关闭穿透
    { label: '切换桌面歌词点击穿透', click: () => { lyricsManager?.toggleClickThrough() } },
    { type: 'separator' },
    // 服务器地址：本地恢复窗，地址填错导致主窗口打不开时仍可使用
    { label: '服务器地址…', click: openServerSettings },
    { label: '退出', click: () => { app.quit() } },
  ])

  if (process.platform === 'darwin') {
    // macOS 托盘（状态栏）支持纯文本标题，无图标时用 ♪ 作为常驻入口标识
    tray.setTitle('♪')
    // macOS 上 setContextMenu 会接管左键点击，导致「点击切换」失效：
    // 左键手动切换显示，右键才弹出上下文菜单
    tray.on('click', toggleWindow)
    tray.on('right-click', () => { tray?.popUpContextMenu(contextMenu) })
    return
  }

  // 其他平台保持系统默认：左键点击切换显示/隐藏，右键弹出菜单
  tray.setContextMenu(contextMenu)
  tray.on('click', toggleWindow)
}

// 精简应用菜单：保留编辑（Cmd+C/V）、刷新与退出；macOS 提供标准应用菜单
function createMenu() {
  const template = []
  if (process.platform === 'darwin') {
    template.push({ role: 'appMenu' })
  }
  // 编辑菜单：提供撤销/重做/剪切/复制/粘贴/全选等标准快捷键
  template.push({ role: 'editMenu' })
  template.push({
    label: '视图',
    submenu: [
      { role: 'reload', accelerator: 'CmdOrCtrl+R' },
    ],
  })
  template.push({
    label: '服务器',
    submenu: [
      { label: '服务器地址…', click: openServerSettings },
      { label: '重置为 localhost:8080', click: () => { void applyServerUrl(DEFAULT_SERVER_URL) } },
    ],
  })
  template.push({
    label: '文件',
    submenu: [{ role: 'quit', label: '退出' }],
  })
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// 单实例锁：未拿到锁说明已有实例在运行，立即退出；已有实例在 second-instance 中聚焦
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow === null || mainWindow.isDestroyed()) return
    // 最小化时先还原再聚焦，保证二次启动能把窗口带到前台
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
  })

  // 应用就绪：创建窗口/托盘/菜单，并注册白名单 IPC
  app.whenReady().then(async () => {
    // 诊断日志先初始化：后续任何网络事件都能落盘。
    // 日志写在 userData/logs/main.log，正式版没有终端输出，这是唯一的排障依据
    initLogging(app.getPath('userData'))
    logStartupEnvironment()
    // 本地状态 IPC 必须在页面加载前注册，保证前端同步读取能拿到已保存内容
    registerLocalState()

    // 开发模式 Dock 图标：打包后由 .app bundle 内的 icns 提供，无需运行时设置；
    // 图标文件缺失时忽略，不影响应用启动
    if (process.platform === 'darwin' && !app.isPackaged && app.dock) {
      try {
        app.dock.setIcon(path.join(__dirname, '..', 'build', 'icon.png'))
      } catch {
        // 未生成图标（例如未执行 pnpm icons）时保持 Electron 默认图标
      }
    }

    // 歌词窗管理器必须在托盘创建前就绪：托盘菜单点击时通过该实例控制歌词窗。
    // 传入 getter 而非固定值：设置页修改服务器地址后，新建歌词窗要使用新地址
    lyricsManager = createLyricsWindowManager({
      getServerUrl: () => serverUrl,
      // 播放控制命令：歌词窗只发命令，真正执行仍在主窗口唯一的 PlayerProvider 内
      onCommand: (command) => {
        if (mainWindow === null || mainWindow.isDestroyed()) return
        mainWindow.webContents.send('player:command', command)
      },
      // 歌词窗的设置入口：打开独立设置窗（单例）
      onOpenSettings: () => { lyricsSettingsWindow?.show() },
      // 歌词窗显隐变化：广播给主窗口，用于「词」按钮高亮（托盘/快捷键路径同样覆盖）
      onVisibilityChange: (visible) => {
        if (mainWindow === null || mainWindow.isDestroyed()) return
        mainWindow.webContents.send('lyrics:window-state', visible)
      },
      // 桌面歌词搜索窗绑定/解绑后：让主窗口重新拉取歌词，桥接会立即推送新内容
      onLyricsRefresh: () => {
        if (mainWindow === null || mainWindow.isDestroyed()) return
        mainWindow.webContents.send('lyrics:changed')
      },
    })
    lyricsSettingsWindow = createLyricsSettingsWindowManager({ getServerUrl: () => serverUrl })

    // 桌面客户端版本信息：preload 在窗口创建时同步读取，
    // 必须在 createWindow() 之前注册，否则 sendSync 拿不到返回值
    ipcMain.on('app:version-info', (event) => {
      event.returnValue = {
        appVersion: desktopVersion.appVersion,
        compat: parseCompat(desktopVersion.compat) ?? { current: 0, max: 0, min: 0 },
        capabilities: ['cert-trust', 'server-settings', 'desktop-lyrics'],
      }
    })

    // 先在默认会话上安装证书校验钩子，再创建窗口：
    // 已按指纹信任的证书直接放行，其余交给 Chromium 与证书确认弹窗
    installCertificateVerification()

    // 首个 /api 代理请求之前先确认 https 证书：未信任时弹窗，信任后再放行请求，
    // 否则 Chromium 会把「证书错误」缓存到进程结束（现象：页面能开、接口全 502）
    await ensureServerCertificateReady()

    // 启动内置页面的本地回环服务：必须在创建窗口前完成，页面加载依赖它的地址。
    // 界面资源优先取热更新缓存（已逐文件校验、版本更高），没有缓存时用 asar 内的 dist
    // （打包前由 scripts/sync-dist.cjs 同步）。资源缺失时（开发模式未构建前端）跳过，
    // 回退到服务端下发页面
    const updateRoot = path.join(app.getPath('userData'), 'client-update')
    const bundledDistDir = path.join(__dirname, '..', 'dist')
    const activeDist = resolveActiveDist({
      updateRoot,
      bundledDir: bundledDistDir,
      // 内置前端版本即客户端版本（发布脚本保证两者一致）：
      // 重装成更高版本后，旧缓存自动失效
      bundledVersion: desktopVersion.appVersion,
      log: writeLog,
    })
    if (activeDist.version !== '') {
      writeLog('INFO', 'client-update-active', { version: activeDist.version, dir: activeDist.dir })
    }
    appServer = createAppServer({
      distDir: activeDist.dir,
      getServerUrl: () => serverUrl,
      log: (level, event, data) => writeLog(level, event, data),
    })
    if (appServer.hasAssets()) {
      appOrigin = await appServer.start()
    } else {
      writeLog('WARN', 'app-server-skipped', { reason: '内置前端资源缺失' })
    }

    createWindow()
    createTray()
    createMenu()

    // 后台检查服务端是否下发了更新的前端：下载并校验成功后不切换界面，
    // 下次启动由 resolveActiveDist 选中，避免刷新页面打断正在播放的音乐。
    // 内置资源缺失（开发模式）或服务端不支持该接口时自动跳过，不影响正常使用
    if (appOrigin !== '') {
      void downloadClientUpdate({
        serverUrl,
        updateRoot,
        currentVersion: activeDist.version !== '' ? activeDist.version : desktopVersion.appVersion,
        compat: desktopVersion.compat,
        log: writeLog,
      }).then((result) => {
        if (result.updated) {
          writeLog('INFO', 'client-update-downloaded', { version: result.version, dir: result.dir })
        } else {
          writeLog('DEBUG', 'client-update-skipped', { reason: result.reason })
        }
      })
    }

    // 服务器地址读取：主窗口设置页与本地恢复窗共用；返回当前生效地址
    ipcMain.handle('server:get-url', (event) => {
      if (!isTrustedSender(event) && !isRecoverySender(event)) return ''
      return serverUrl
    })
    // 服务器地址保存：只接受纯 origin；主窗口与恢复窗都可调用。
    // 先返回结果，再在下一轮事件循环应用地址：重载会销毁发起请求的页面，
    // 若同步重载，渲染进程可能收不到保存结果，无法展示错误/成功提示
    ipcMain.handle('server:set-url', (event, raw) => {
      if (!isTrustedSender(event) && !isRecoverySender(event)) {
        return { ok: false, error: '无权修改服务器地址' }
      }
      const next = normalizeServerUrl(raw)
      if (next === '') {
        return {
          ok: false,
          error: '请输入有效地址，例如 http://192.168.1.10:8080（不支持路径、查询串与账号密码）',
        }
      }
      setImmediate(() => { void applyServerUrl(next) })
      return { ok: true, url: next }
    })
    // 恢复默认地址：与保存使用同一套校验与生效流程
    ipcMain.handle('server:reset-url', (event) => {
      if (!isTrustedSender(event) && !isRecoverySender(event)) {
        return { ok: false, error: '无权修改服务器地址' }
      }
      setImmediate(() => { void applyServerUrl(DEFAULT_SERVER_URL) })
      return { ok: true, url: DEFAULT_SERVER_URL }
    })
    // 测试连接：只探测输入地址，不保存、不影响当前连接。
    // 成功与否都只返回结论，是否保存由用户另行决定
    ipcMain.handle('server:test-url', async (event, raw) => {
      if (!isTrustedSender(event) && !isRecoverySender(event)) {
        return { ok: false, message: '无权测试服务器地址' }
      }
      const target = normalizeServerUrl(raw)
      if (target === '') {
        return {
          ok: false,
          message: '请输入有效地址，例如 http://192.168.1.10:8080（不支持路径、查询串与账号密码）',
        }
      }
      return testServerUrl(target)
    })
    // 已信任证书列表：设置页展示地址、主体与指纹，用于核对和撤销
    ipcMain.handle('cert:list', (event) => {
      if (!isTrustedSender(event) && !isRecoverySender(event)) return []
      return Object.entries(trustedCertificateStore())
        .map(([origin, entry]) => ({ origin, ...entry }))
        .sort((a, b) => a.origin.localeCompare(b.origin))
    })
    // 撤销某个地址的证书信任：只删除本地指纹记录，不修改系统钥匙串；
    // 撤销后下次连接会重新进入证书确认流程
    ipcMain.handle('cert:revoke', (event, origin) => {
      if (!isTrustedSender(event) && !isRecoverySender(event)) {
        return { ok: false, error: '无权修改证书信任' }
      }
      if (typeof origin !== 'string' || normalizeOrigin(origin) === '') {
        return { ok: false, error: '证书地址无效' }
      }
      forgetTrustedCertificate(origin)
      return { ok: true }
    })

    // 关闭本地恢复窗：只接受恢复窗自身请求，避免页面误关
    ipcMain.on('server:close-settings', (event) => {
      if (!isRecoverySender(event)) return
      serverSettingsWindow?.close()
    })

    // 歌词载荷：同源发送方校验后转发给歌词窗（窗口未创建时由管理器暂存）
    ipcMain.on('lyrics:update', (event, payload) => {
      if (!isTrustedSender(event)) return
      lyricsManager?.update(payload)
    })
    // 歌词窗开关：主窗口的「桌面歌词」按钮调用；非同源发送方一律忽略
    ipcMain.on('lyrics:toggle-window', (event) => {
      if (!isTrustedSender(event)) return
      lyricsManager?.toggle()
    })

    // 歌词设置读取：设置窗加载时调用；同源校验后返回归一化配置
    ipcMain.handle('lyrics:get-settings', (event) => {
      if (!isTrustedSender(event)) return null
      return readLyricsSettings()
    })
    // 歌词窗显隐查询：主窗口刷新后回填「词」按钮高亮
    ipcMain.handle('lyrics:get-window-state', (event) => {
      if (!isTrustedSender(event)) return false
      return lyricsManager?.isVisible() === true
    })
    // 歌词设置写入：主进程归一化后落盘，并立即应用到歌词窗（布局/置顶/样式）
    ipcMain.handle('lyrics:update-settings', (event, patch) => {
      if (!isTrustedSender(event)) return null
      const next = updateLyricsSettings(patch)
      lyricsManager?.applySettings()
      return next
    })

    // 点击穿透恢复路径之一：穿透后歌词窗收不到鼠标事件，全局快捷键是最直接的入口；
    // 另一条恢复路径为托盘菜单「切换桌面歌词点击穿透」；注册失败只记日志，不阻断启动
    try {
      const registered = globalShortcut.register('CommandOrControl+Shift+L', () => {
        lyricsManager?.toggleClickThrough()
      })
      if (!registered) {
        console.warn('桌面歌词穿透快捷键注册失败（CommandOrControl+Shift+L 已被占用）')
      }
    } catch (error) {
      console.warn(`桌面歌词穿透快捷键注册异常：${error.message}`)
    }

    // macOS 点击 Dock 重新激活：无窗口时重建，有窗口时直接显示
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
      } else {
        mainWindow?.show()
        mainWindow?.focus()
      }
    })
  })

  // 退出前标记：让 close 处理器放行真正关闭；同时立即落盘待写入的窗口尺寸
  app.on('before-quit', () => {
    isQuitting = true
    if (boundsTimer !== null) {
      clearTimeout(boundsTimer)
      boundsTimer = null
      if (mainWindow !== null && !mainWindow.isDestroyed()) {
        const { width, height, x, y } = mainWindow.getBounds()
        updateSettings({ window: { width, height, x, y } })
      }
    }
    // 注销全局快捷键并销毁歌词窗（销毁前由管理器落盘最后位置）
    globalShortcut.unregisterAll()
    lyricsManager?.destroy()
    lyricsManager = null
    // 设置窗同样需要销毁；设置已在每次修改时落盘，无需额外保存
    lyricsSettingsWindow?.destroy()
    lyricsSettingsWindow = null
    // 关闭内置页面的本地服务，避免退出时残留监听端口
    void appServer?.close()
    appServer = null
    // 立即落盘本地状态：避免去抖窗口内的最后一次写入丢失
    flushLocalState()
  })

  // 窗口全部关闭：本应用以托盘为常驻入口，所有平台都不退出
  app.on('window-all-closed', () => {
    // 有意不调用 app.quit()
  })
}
