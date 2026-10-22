// Electron 主进程：创建加载后端页面的桌面窗口，并提供托盘常驻、单实例、
// 窗口尺寸记忆、安全导航限制与歌词桥接 IPC；桌面歌词窗由 lyrics-window.cjs 管理
const path = require('node:path')
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen, globalShortcut } = require('electron')
const { loadSettings, updateSettings } = require('./settings.cjs')
const { createLyricsWindowManager } = require('./lyrics-window.cjs')

// 后端服务地址：默认本地 8080，可用环境变量 MOS_SERVER 覆盖（开发与局域网部署共用）
const SERVER_URL = process.env.MOS_SERVER || 'http://localhost:8080'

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
// 桌面歌词窗管理器：首次 toggle 时才创建歌词窗，退出时统一销毁
let lyricsManager = null
// 最近一次收到的歌词载荷：主进程暂存后转发给歌词窗管理器
let lastLyricsPayload = null
// 窗口尺寸写盘定时器句柄
let boundsTimer = null

// 判断目标 URL 是否与服务器同源（协议 + 主机 + 端口）；解析失败一律视为不同源
function isSameOrigin(targetUrl) {
  try {
    return new URL(targetUrl).origin === new URL(SERVER_URL).origin
  } catch {
    return false
  }
}

// 校验 IPC 发送方：只接受来自服务器同源页面的调用，其余来源直接丢弃
function isTrustedSender(event) {
  const frameUrl = event.senderFrame?.url
  return typeof frameUrl === 'string' && isSameOrigin(frameUrl)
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
  mainWindow.loadURL(SERVER_URL).catch((error) => {
    // ERR_ABORTED 来自退出或重新加载时的正常中断，不属于故障，直接忽略
    if (error.code === 'ERR_ABORTED') return
    console.error(`无法连接音乐服务（${SERVER_URL}）：${error.message}`)
  })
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
    // 歌词窗管理器必须在托盘创建前就绪：托盘菜单点击时通过该实例控制歌词窗
    lyricsManager = createLyricsWindowManager()

    createWindow()
    createTray()
    createMenu()

    // 歌词载荷：同源发送方校验后暂存并转发给歌词窗（窗口未创建时只暂存）
    ipcMain.on('lyrics:update', (event, payload) => {
      if (!isTrustedSender(event)) return
      lastLyricsPayload = payload
      lyricsManager?.update(payload)
    })
    // 歌词窗开关：主窗口的「桌面歌词」按钮调用；非同源发送方一律忽略
    ipcMain.on('lyrics:toggle-window', (event) => {
      if (!isTrustedSender(event)) return
      lyricsManager?.toggle()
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
  })

  // 窗口全部关闭：本应用以托盘为常驻入口，所有平台都不退出
  app.on('window-all-closed', () => {
    // 有意不调用 app.quit()
  })
}
