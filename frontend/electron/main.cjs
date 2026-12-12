// Electron 主进程：创建加载后端页面的桌面窗口，并提供托盘常驻、单实例、
// 窗口尺寸记忆、安全导航限制与歌词桥接 IPC；桌面歌词窗由 lyrics-window.cjs 管理
const path = require('node:path')
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen, globalShortcut, net, dialog } = require('electron')
const { loadSettings, updateSettings } = require('./settings.cjs')
const { createLyricsWindowManager } = require('./lyrics-window.cjs')
const { createLyricsSettingsWindowManager } = require('./lyrics-settings-window.cjs')
const { readLyricsSettings, updateLyricsSettings } = require('./lyrics-settings.cjs')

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

// 连接测试超时（毫秒）：无响应在这一时限后判定为不可达
const SERVER_TEST_TIMEOUT = 5000

// 把网络错误翻译成可读结论：Electron 的错误信息是 net::ERR_* 形式，
// 直接展示对用户没有帮助，这里按常见原因归类
function describeNetworkError(error) {
  const message = typeof error?.message === 'string' ? error.message : ''
  if (message.includes('ERR_NAME_NOT_RESOLVED')) return '无法解析主机名'
  if (message.includes('ERR_CONNECTION_REFUSED')) return '连接被拒绝，服务可能未启动'
  if (message.includes('ERR_CONNECTION_TIMED_OUT')) return '连接超时'
  if (message.includes('ERR_ADDRESS_UNREACHABLE')) return '地址不可达'
  if (message.includes('ERR_CONNECTION_CLOSED')) return '连接被服务端关闭'
  if (message.includes('ERR_CONNECTION_RESET')) return '连接被重置'
  if (message.includes('ERR_INTERNET_DISCONNECTED')) return '本机网络未连接'
  // HTTPS 证书类错误统一归为「证书不受信任」，提示用户去信任证书或改用 http
  if (message.includes('ERR_CERT_')) return 'HTTPS 证书不受信任、已过期或与地址不匹配'
  return message === '' ? '未知网络错误' : message
}

// 测试服务器地址是否可访问：只探测、不保存，也不修改当前连接。
// 用 /api/auth/me 作为探针：本服务无论是否登录都会返回 JSON
// （200 {username} 或 401 {error}），据此区分「本音乐服务」与「其它 HTTP 服务」。
async function testServerUrl(target) {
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

// 校验 IPC 发送方：只接受来自服务器同源页面的调用，其余来源直接丢弃
function isTrustedSender(event) {
  const frameUrl = event.senderFrame?.url
  return typeof frameUrl === 'string' && isSameOrigin(frameUrl)
}

// 判断是否来自本地服务器地址恢复窗（file:// 页面，不属于服务器同源）
function isRecoverySender(event) {
  return serverSettingsWindow !== null
    && !serverSettingsWindow.isDestroyed()
    && event.sender === serverSettingsWindow.webContents
}

// 主窗口加载失败对话框是否已显示：避免同一轮失败重复弹窗
let loadFailureDialogVisible = false

// 主窗口加载失败时不能只留一个白窗口：弹出原生对话框说明原因，
// 并提供「重试 / 服务器地址… / 退出」三个出口。
// 常见原因：服务未启动、地址填错、HTTPS 自签名证书未受信任。
function showLoadFailure(errorDescription) {
  if (isQuitting || loadFailureDialogVisible) return
  loadFailureDialogVisible = true

  const reason = describeNetworkError({ message: errorDescription })
  // 证书错误额外给出可执行的下一步，避免用户只看到英文错误码
  const certHint = /ERR_CERT_/.test(errorDescription)
    ? '如果服务器使用自签名 HTTPS 证书，请先在系统中信任该证书；也可以在托盘菜单「服务器地址…」中改用 http 地址。'
    : ''
  const detail = [`服务器：${serverUrl}`, `原因：${reason}`, certHint]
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

// 加载主窗口页面：失败由 did-fail-load 统一提示，这里只记录日志。
function loadMainWindow() {
  if (mainWindow === null || mainWindow.isDestroyed()) return
  mainWindow.loadURL(serverUrl).catch((error) => {
    // ERR_ABORTED 来自退出或重新加载时的正常中断，不属于故障
    if (error.code === 'ERR_ABORTED') return
    console.error(`无法连接音乐服务（${serverUrl}）：${error.message}`)
  })
}

// 应用新的服务器地址：持久化后关闭所有依赖旧地址的窗口，再重载主窗口。
// 歌词窗/搜索窗/歌词设置窗都按新地址在下次打开时重建。
// 地址未变化时也重载主窗口：设置页的「保存」同时充当连接失败后的重试入口。
function applyServerUrl(next) {
  const changed = next !== serverUrl
  serverUrl = next
  updateSettings({ serverUrl: next })
  if (changed) {
    lyricsManager?.disposeAll()
    lyricsSettingsWindow?.destroy()
  }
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

  // 安全：页面只允许在当前服务器同源范围内导航；
  // will-navigate 覆盖页面内跳转，will-redirect 覆盖服务端 302 等重定向（否则可被导向远程站点）
  const guardNavigation = (event, targetUrl) => {
    if (!isSameOrigin(targetUrl)) {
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
    if (!isMainFrame) return
    // -3 = ERR_ABORTED：主动重载或退出时的正常中断
    if (errorCode === -3) return
    // 只处理当前配置的服务地址，外部跳转失败不弹窗
    if (typeof validatedURL === 'string' && validatedURL !== '' && !isSameOrigin(validatedURL)) return
    showLoadFailure(errorDescription)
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
      { label: '重置为 localhost:8080', click: () => { applyServerUrl(DEFAULT_SERVER_URL) } },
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
  app.whenReady().then(() => {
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

    createWindow()
    createTray()
    createMenu()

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
      setImmediate(() => { applyServerUrl(next) })
      return { ok: true, url: next }
    })
    // 恢复默认地址：与保存使用同一套校验与生效流程
    ipcMain.handle('server:reset-url', (event) => {
      if (!isTrustedSender(event) && !isRecoverySender(event)) {
        return { ok: false, error: '无权修改服务器地址' }
      }
      setImmediate(() => { applyServerUrl(DEFAULT_SERVER_URL) })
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
  })

  // 窗口全部关闭：本应用以托盘为常驻入口，所有平台都不退出
  app.on('window-all-closed', () => {
    // 有意不调用 app.quit()
  })
}
