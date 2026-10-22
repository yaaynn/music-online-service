// 桌面歌词悬浮窗管理器：集中管理歌词窗的创建、显隐、载荷广播、
// 点击穿透、右键菜单与位置/字号/置顶等设置持久化。
// 窗口安全配置与主窗口一致：上下文隔离、关闭 Node 集成、开启沙箱。
const path = require('node:path')
const { BrowserWindow, Menu, ipcMain, screen } = require('electron')
const { loadSettings, updateSettings } = require('./settings.cjs')

// 默认窗口尺寸：契约锁定 760×180
const DEFAULT_WIDTH = 760
const DEFAULT_HEIGHT = 180
// 默认字号：与渲染页初始 CSS 变量一致
const DEFAULT_FONT_SIZE = 24
// 可选字号档位：右键菜单「字体大小」的 radio 项
const FONT_SIZES = [18, 24, 32, 40]
// 默认位置与屏幕工作区边缘的间距
const EDGE_MARGIN = 24
// 拖动写盘去抖间隔：与主窗口尺寸记忆保持同一节奏
const MOVE_SAVE_DELAY = 500
// 恢复坐标时至少需要保留的可点击区域（宽/高），避免窗口完全落在屏幕外
const MIN_VISIBLE_EDGE = 50

// 读取 settings.json 中的 lyrics 字段：缺失或类型非法时返回空对象
function readStoredLyrics() {
  const stored = loadSettings().lyrics
  return typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? stored : {}
}

// 判断坐标是否仍落在任一显示器工作区内（显示器拔插/分辨率变化后防止窗口丢失）
function isBoundsVisible(x, y, width, height) {
  return screen.getAllDisplays().some(({ workArea }) => {
    const overlapWidth = Math.min(x + width, workArea.x + workArea.width) - Math.max(x, workArea.x)
    const overlapHeight = Math.min(y + height, workArea.y + workArea.height) - Math.max(y, workArea.y)
    return overlapWidth >= MIN_VISIBLE_EDGE && overlapHeight >= MIN_VISIBLE_EDGE
  })
}

// 计算默认位置：主显示器工作区右下角，距右/下各 24px
function defaultPosition(width, height) {
  const { workArea } = screen.getPrimaryDisplay()
  return {
    x: workArea.x + workArea.width - width - EDGE_MARGIN,
    y: workArea.y + workArea.height - height - EDGE_MARGIN,
  }
}

// 归一化持久化配置：非法数值一律回退默认值，避免窗口尺寸/字号异常
function resolveState() {
  const stored = readStoredLyrics()
  const width = Number.isFinite(stored.width) && stored.width > 0 ? stored.width : DEFAULT_WIDTH
  const height = Number.isFinite(stored.height) && stored.height > 0 ? stored.height : DEFAULT_HEIGHT
  const fontSize = FONT_SIZES.includes(stored.fontSize) ? stored.fontSize : DEFAULT_FONT_SIZE
  const alwaysOnTop = typeof stored.alwaysOnTop === 'boolean' ? stored.alwaysOnTop : true
  const clickThrough = stored.clickThrough === true
  // 坐标必须成对且仍可见，否则使用默认右下角
  let position
  if (
    Number.isFinite(stored.x) &&
    Number.isFinite(stored.y) &&
    isBoundsVisible(stored.x, stored.y, width, height)
  ) {
    position = { x: stored.x, y: stored.y }
  } else {
    position = defaultPosition(width, height)
  }
  return { width, height, fontSize, alwaysOnTop, clickThrough, ...position }
}

// 合并写入 lyrics 字段：只覆盖传入的键，window 等顶层字段由 settings.cjs 保留
function persistLyrics(patch) {
  updateSettings({ lyrics: { ...readStoredLyrics(), ...patch } })
}

// 创建歌词窗管理器：主进程只创建一个实例，内部持有唯一窗口引用与最近载荷
function createLyricsWindowManager() {
  // 歌词窗引用：首次 toggle 才创建；hide 不销毁，退出时统一 destroy
  let win = null
  // 最近一次渲染载荷：窗口显示/重建后补发，保证内容不丢
  let lastPayload = null
  // 当前字号/置顶/穿透状态：菜单勾选与载荷都以此为准
  let fontSize = DEFAULT_FONT_SIZE
  let alwaysOnTop = true
  let clickThrough = false
  // 拖动写盘定时器句柄
  let moveTimer = null
  // 首次创建后等待页面加载完成再显示（透明窗口未加载时显示会闪空白）
  let pendingShow = false

  // 把当前穿透状态应用到窗口：开启时同时转发鼠标移动，便于页面保持 hover 视觉
  function applyClickThrough() {
    if (win === null || win.isDestroyed()) return
    if (clickThrough) {
      win.setIgnoreMouseEvents(true, { forward: true })
    } else {
      win.setIgnoreMouseEvents(false)
    }
  }

  // 发送渲染载荷：附带主进程掌管的字号与穿透状态，页面只做纯展示
  function sendRender() {
    if (win === null || win.isDestroyed()) return
    const base = lastPayload !== null && typeof lastPayload === 'object' ? lastPayload : {}
    win.webContents.send('lyrics:render', { ...base, fontSize, clickThrough })
  }

  // 保存当前窗口几何信息：只在窗口仍存活时读取，写盘合并 lyrics 字段
  function saveBounds() {
    if (win === null || win.isDestroyed()) return
    const { x, y, width, height } = win.getBounds()
    persistLyrics({ x, y, width, height })
  }

  // 立即落盘待执行的拖动写盘（退出/销毁前调用，避免丢失最后一次位置）
  function flushBoundsSave() {
    if (moveTimer !== null) {
      clearTimeout(moveTimer)
      moveTimer = null
    }
    saveBounds()
  }

  // 拖动去抖：500ms 内多次 move 只写一次最新位置
  function scheduleBoundsSave() {
    if (moveTimer !== null) clearTimeout(moveTimer)
    moveTimer = setTimeout(() => {
      moveTimer = null
      saveBounds()
    }, MOVE_SAVE_DELAY)
  }

  // 设置置顶状态：使用 screen-saver 层级，避免被普通窗口遮挡
  function setAlwaysOnTopState(next) {
    alwaysOnTop = next === true
    if (win !== null && !win.isDestroyed()) {
      win.setAlwaysOnTop(alwaysOnTop, 'screen-saver')
    }
    persistLyrics({ alwaysOnTop })
  }

  // 设置字号：仅接受预设档位，持久化后立即重发载荷让页面更新 CSS 变量
  function setFontSize(next) {
    if (!FONT_SIZES.includes(next)) return
    fontSize = next
    persistLyrics({ fontSize })
    sendRender()
  }

  // 设置点击穿透：平台事实是开启后窗口收不到鼠标事件，
  // 因此恢复入口只能依赖全局快捷键与托盘菜单（见 main.cjs）
  function setClickThrough(flag) {
    clickThrough = flag === true
    applyClickThrough()
    persistLyrics({ clickThrough })
    // 重发载荷让页面显示/隐藏「已穿透 · ⌘⇧L 恢复」提示
    sendRender()
  }

  // 切换点击穿透：双击、托盘菜单、全局快捷键共用。
  // 窗口尚未创建时直接忽略（不翻转、不持久化）：否则托盘可在无窗状态下
  // 误开穿透并写盘，导致下次打开歌词窗即处于不可点击状态。
  // 已创建但隐藏时仍允许切换，保持穿透状态与设置一致。
  function toggleClickThrough() {
    if (win === null || win.isDestroyed()) return
    setClickThrough(!clickThrough)
  }

  // 右键菜单：关闭 / 置顶开关 / 字号档位 / 点击穿透
  function showContextMenu() {
    if (win === null || win.isDestroyed()) return
    const menu = Menu.buildFromTemplate([
      { label: '关闭桌面歌词', click: () => { hide() } },
      { type: 'separator' },
      {
        label: '窗口置顶',
        type: 'checkbox',
        checked: alwaysOnTop,
        click: (item) => { setAlwaysOnTopState(item.checked) },
      },
      {
        label: '字体大小',
        submenu: [
          { label: '小 18', type: 'radio', checked: fontSize === 18, click: () => { setFontSize(18) } },
          { label: '中 24', type: 'radio', checked: fontSize === 24, click: () => { setFontSize(24) } },
          { label: '大 32', type: 'radio', checked: fontSize === 32, click: () => { setFontSize(32) } },
          { label: '特大 40', type: 'radio', checked: fontSize === 40, click: () => { setFontSize(40) } },
        ],
      },
      { type: 'separator' },
      {
        label: '点击穿透',
        type: 'checkbox',
        checked: clickThrough,
        click: () => { toggleClickThrough() },
      },
    ])
    menu.popup({ window: win })
  }

  // 创建歌词窗：透明、无边框、置顶、跳过任务栏，安全选项与主窗口一致
  function createWindow() {
    const state = resolveState()
    fontSize = state.fontSize
    alwaysOnTop = state.alwaysOnTop
    clickThrough = state.clickThrough

    win = new BrowserWindow({
      x: state.x,
      y: state.y,
      width: state.width,
      height: state.height,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        // 专用预加载脚本：只暴露 onRender 与 toggleClickThrough 两个白名单方法
        preload: path.join(__dirname, 'lyrics-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    // 置顶使用 screen-saver 层级，确保浮在全屏应用之上
    win.setAlwaysOnTop(alwaysOnTop, 'screen-saver')
    applyClickThrough()

    // 安全：歌词页只允许加载本地 lyrics.html；will-navigate 覆盖页面内跳转，
    // will-redirect 覆盖服务端重定向，两者一律阻止，避免页面被导向外部地址
    const preventNavigation = (event) => {
      event.preventDefault()
    }
    win.webContents.on('will-navigate', preventNavigation)
    win.webContents.on('will-redirect', preventNavigation)
    // 安全：拒绝一切新窗口请求
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // 右键菜单：只在歌词窗自身的上下文菜单事件中弹出
    win.webContents.on('context-menu', () => { showContextMenu() })

    // 拖动后去抖写盘；关闭前落盘，避免 Cmd+W 等关闭路径丢失最后位置
    win.on('move', scheduleBoundsSave)
    win.on('close', () => { flushBoundsSave() })
    win.on('closed', () => { win = null })

    // 页面每次加载完成后补发最近载荷：首次创建时窗口尚未就绪，提前 send 会被丢弃；
    // 使用 on 而非 once，保证 Cmd+R 重载后仍能恢复歌词内容。首次加载完成后再显示，
    // 避免出现空白透明窗口
    win.webContents.on('did-finish-load', () => {
      sendRender()
      if (pendingShow) {
        pendingShow = false
        if (win !== null && !win.isDestroyed()) win.show()
      }
    })

    // 加载失败时记录中文错误并清除待显示标记，避免窗口永远静默不显示；
    // ERR_ABORTED 来自退出/重载时的正常中断，不属于故障
    win.loadFile(path.join(__dirname, 'lyrics.html')).catch((error) => {
      pendingShow = false
      if (error.code === 'ERR_ABORTED') return
      console.error(`无法加载桌面歌词页面：${error.message}`)
    })
  }

  // 隐藏歌词窗：不销毁，保留页面状态与最近载荷
  function hide() {
    if (win !== null && !win.isDestroyed() && win.isVisible()) win.hide()
  }

  // 显示歌词窗：首次调用才创建；已创建时立即显示并补发载荷
  function show() {
    if (win === null || win.isDestroyed()) {
      pendingShow = true
      createWindow()
      return
    }
    // 页面仍在加载：等 did-finish-load 后再显示，避免空白闪窗
    if (win.webContents.isLoading()) {
      pendingShow = true
      return
    }
    win.show()
    sendRender()
  }

  // 切换显示/隐藏：歌词窗不存在时创建并显示
  function toggle() {
    if (win === null || win.isDestroyed()) {
      show()
      return
    }
    if (win.isVisible()) {
      hide()
    } else {
      show()
    }
  }

  // 接收主窗口载荷：暂存并广播给歌词窗；窗口未创建时只暂存，首次显示补发
  function update(payload) {
    lastPayload = payload !== null && typeof payload === 'object' ? payload : null
    sendRender()
  }

  // 判断给定 webContents 是否来自歌词窗：用于点击穿透 IPC 的来源校验
  function isLyricsSender(sender) {
    return win !== null && !win.isDestroyed() && sender === win.webContents
  }

  // 点击穿透 IPC：只接受歌词窗自身发送，主窗口/其他页面伪造一律忽略；
  // 处理器放在管理器内部，因为只有这里持有歌词窗引用并能做身份比较
  const clickThroughHandler = (event) => {
    if (!isLyricsSender(event.sender)) return
    toggleClickThrough()
  }
  ipcMain.on('lyrics:toggle-click-through', clickThroughHandler)

  // 退出清理：落盘最后位置、注销 IPC、销毁窗口（隐藏状态同样要销毁）
  function destroy() {
    flushBoundsSave()
    ipcMain.removeListener('lyrics:toggle-click-through', clickThroughHandler)
    const target = win
    win = null
    if (target !== null && !target.isDestroyed()) target.destroy()
  }

  return {
    toggle,
    show,
    hide,
    update,
    setClickThrough,
    toggleClickThrough,
    isClickThrough: () => clickThrough,
    destroy,
  }
}

module.exports = { createLyricsWindowManager }
