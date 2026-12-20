// 内置页面的本地回环服务：为桌面客户端提供打包在客户端内的前端资源，
// 并把 /api 请求转发到当前配置的服务器。
//
// 这样页面与接口同源（http://127.0.0.1:<随机端口>），前端代码继续使用相对路径 /api/**，
// 认证 Cookie 也落在该源上，服务端与前端都不需要为“页面不在服务器上”做额外改动。
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { Readable } = require('node:stream')
const { net } = require('electron')

// 静态资源类型表：只需覆盖前端产物实际会用到的扩展名
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
}

// 转发时需要丢弃的逐跳头：这些头描述的是客户端与本地服务之间的连接，不属于上游响应
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade'])
// 只转发业务真正需要的请求头。
// 其余头（缓存协商、来源、压缩协商、Chromium 自动生成的头）由网络栈与上游各自处理，
// 手动转发会触发非法参数或被拦截（ERR_INVALID_ARGUMENT / ERR_BLOCKED_BY_CLIENT）
const FORWARD_REQUEST_HEADERS = new Set([
  'cookie',
  'authorization',
  'content-type',
  'accept',
  'accept-language',
  'user-agent',
  // 音频流拖动进度依赖 Range；条件请求用于封面等静态资源的协商
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
])
// 上游已经解压过的响应不能再声明压缩，否则浏览器会按压缩格式解析失败
const DECODED_HEADERS = new Set(['content-encoding'])

/**
 * 创建本地回环服务。
 * @param {object} options
 * @param {string} options.distDir 内置前端资源目录（打包后位于 asar 内的 dist）
 * @param {() => string} options.getServerUrl 返回当前服务器地址（协议 + 主机 + 端口）
 * @param {(level: string, event: string, data?: object) => void} [options.log] 诊断日志
 */
function createAppServer({ distDir, getServerUrl, log }) {
  // 记录当前监听的端口：origin 在 start 之后才有值
  let origin = ''

  // 统一的日志出口：日志模块未注入时静默，避免测试或早期启动阶段报错
  const writeLog = typeof log === 'function' ? log : () => {}

  // 转发单个请求到上游服务器；支持流式请求体与响应体，保证音频 Range 请求不被整段缓冲
  async function proxyRequest(req, res) {
    const serverUrl = getServerUrl()
    if (serverUrl === '') {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '尚未配置服务器地址' }))
      return
    }

    let target
    try {
      // req.url 以 /api/ 开头，直接拼到服务器 origin 上
      target = new URL(req.url, serverUrl)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '请求地址非法' }))
      return
    }

    // 复制请求头：只保留白名单内的头，多值合并为单个字符串，空值跳过
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
      const name = key.toLowerCase()
      if (!FORWARD_REQUEST_HEADERS.has(name)) continue
      const text = Array.isArray(value) ? value.filter((item) => item !== '').join(', ') : value
      if (typeof text !== 'string' || text === '') continue
      headers[name] = text
    }

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    // 客户端中途断开（切歌、暂停、关闭页面）时取消上游请求：
    // 否则 net.fetch 的响应流会一直挂起，HTTP/2 并发流与本地连接被持续占用，
    // 播放几首后新的音频请求将全部卡住
    const controller = new AbortController()
    const init = {
      method: req.method,
      headers,
      signal: controller.signal,
    }
    if (hasBody) {
      // 流式转发请求体：分片上传可能有数十 MB，不能整段读入内存
      init.body = Readable.toWeb(req)
      init.duplex = 'half'
    }

    // 当前上游响应体（Node Readable）；客户端断开时需一并销毁
    let upstreamBody = null
    const abortUpstream = () => {
      controller.abort()
      if (upstreamBody !== null) upstreamBody.destroy()
    }
    res.on('close', () => {
      // 正常写完后 close 也会触发，此时无需取消；未写完则说明客户端中途断开
      if (!res.writableFinished) abortUpstream()
    })

    let response
    try {
      // net.fetch 走 Electron 的网络栈：与页面共享会话 Cookie 与证书校验钩子
      response = await net.fetch(target.toString(), init)
    } catch (error) {
      // 客户端已断开导致的取消无需回写错误响应
      if (res.destroyed || res.writableEnded || controller.signal.aborted) return
      // 记录转发失败时的请求头名（不含值），便于定位是哪个头被网络栈拒绝
      writeLog('ERROR', 'proxy-failed', {
        url: target.toString(),
        message: String(error?.message ?? error),
        requestHeaders: Object.keys(headers),
      })
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '无法连接服务器' }))
      return
    }

    // 回写状态码与响应头：Set-Cookie 可能有多条，必须逐条返回
    res.statusCode = response.status
    const hasEncoding = response.headers.has('content-encoding')
    for (const [key, value] of response.headers.entries()) {
      const name = key.toLowerCase()
      if (HOP_BY_HOP.has(name) || DECODED_HEADERS.has(name)) continue
      if (name === 'set-cookie') continue
      // fetch 已自动解压，原压缩长度不再成立
      if (hasEncoding && name === 'content-length') continue
      res.setHeader(name, value)
    }
    const cookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : []
    if (cookies.length > 0) res.setHeader('set-cookie', cookies)

    // 无响应体（204/304/HEAD）直接结束
    if (response.body === null || req.method === 'HEAD') {
      res.end()
      return
    }
    // 流式回写：音频拖动进度依赖 Range 与 206 响应，不能缓冲整段
    const body = Readable.fromWeb(response.body)
    upstreamBody = body
    body.on('error', (error) => {
      if (controller.signal.aborted) return
      writeLog('WARN', 'proxy-stream-error', { url: target.toString(), message: String(error?.message ?? error) })
      res.destroy()
    })
    body.pipe(res)
  }

  // 静态资源：路径限定在 distDir 内，防止目录穿越；未知路径回退 index.html 由前端路由处理
  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed')
      return
    }

    let decoded
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return
    }

    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '')
    const filePath = path.resolve(distDir, relative)
    // 解析后的路径必须仍位于资源目录内
    if (filePath !== distDir && !filePath.startsWith(distDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }

    const sendFile = (targetPath, statusCode) => {
      fs.stat(targetPath, (statError, stat) => {
        if (statError || !stat.isFile()) {
          if (statusCode === 200 && !path.extname(targetPath)) {
            // 无扩展名的未知路径视为前端路由，回退到入口页
            sendFile(path.join(distDir, 'index.html'), 200)
            return
          }
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Not Found')
          return
        }
        const type = MIME_TYPES[path.extname(targetPath).toLowerCase()] ?? 'application/octet-stream'
        res.writeHead(statusCode, {
          'Content-Type': type,
          'Content-Length': stat.size,
          // 入口页不缓存，保证客户端升级后立刻使用新资源；带哈希的资源可长缓存
          'Cache-Control': targetPath.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
        })
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        const stream = fs.createReadStream(targetPath)
        stream.on('error', () => { res.destroy() })
        stream.pipe(res)
      })
    }

    sendFile(filePath, 200)
  }

  const server = http.createServer((req, res) => {
    const pathname = (() => {
      try {
        return new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      } catch {
        return '/'
      }
    })()
    if (pathname.startsWith('/api/')) {
      void proxyRequest(req, res)
      return
    }
    serveStatic(req, res, pathname)
  })

  return {
    // 启动监听：端口交给系统分配，仅绑定回环地址，不对外暴露
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          const address = server.address()
          const port = typeof address === 'object' && address !== null ? address.port : 0
          origin = `http://127.0.0.1:${port}`
          writeLog('INFO', 'app-server-started', { origin, distDir })
          resolve(origin)
        })
      })
    },
    // 关闭监听：退出流程调用，避免残留端口
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
      })
    },
    // 当前页面源；未启动时为空串
    get origin() { return origin },
    // 资源目录是否存在：开发环境未构建前端时用于回退到远程页面
    hasAssets() { return fs.existsSync(path.join(distDir, 'index.html')) },
  }
}

module.exports = { createAppServer }
