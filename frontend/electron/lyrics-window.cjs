// 桌面歌词悬浮窗管理器：集中管理歌词窗的创建、显隐、载荷广播、点击穿透、
// 播放控制命令转发、水平/垂直布局切换、右键菜单与位置/外观设置持久化。
// 窗口安全配置与主窗口一致：上下文隔离、关闭 Node 集成、开启沙箱。
const path = require('node:path')
const { BrowserWindow, Menu, ipcMain, screen } = require('electron')
const {
  readRawLyrics,
  readLyricsSettings,
  updateLyricsSettings,
  ORIENTATIONS,
} = require('./lyrics-settings.cjs')
const { updateSettings } = require('./settings.cjs')

// 水平布局的默认尺寸：横向长条，容纳标题/当前行/翻译/下一行/时间
const DEFAULT_WIDTH = 760
const DEFAULT_HEIGHT = 210
// 垂直竖排布局的默认尺寸：窄高条，页面旋转 90° 后横向仍能容纳一行歌词
const VERTICAL_WIDTH = 340
const VERTICAL_HEIGHT = 700
// 布局版本：旧版本没有 layoutVersion 字段，按 1 处理并做一次尺寸迁移
const LAYOUT_VERSION = 2
// v2 布局的最小高度：容纳「当前行 + 翻译行 + 下一行 + 时间」四行内容
const LAYOUT_V2_HEIGHT = 210
// 默认位置与屏幕工作区边缘的间距
const EDGE_MARGIN = 24
// 拖动写盘去抖间隔：与主窗口尺寸记忆保持同一节奏
const MOVE_SAVE_DELAY = 500
// 恢复坐标时至少需要保留的可点击区域（宽/高），避免窗口完全落在屏幕外
const MIN_VISIBLE_EDGE = 50
// 两种布局的默认尺寸：切换时按此补足缺失的记忆值
const LAYOUT_DEFAULTS = {
  horizontal: { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT },
  vertical: { width: VERTICAL_WIDTH, height: VERTICAL_HEIGHT },
}
// 歌词窗可转发的播放控制命令白名单：其余命令一律丢弃
const PLAYER_COMMANDS = ['prev', 'next', 'toggle']

// 判断坐标是否仍落在任一显示器工作区内（显示器拔插/分辨率变化后防止窗口丢失）
function isBoundsVisible(x, y, width, height) {
  return screen.getAllDisplays().some(({ workArea }) => {
    const overlapWidth = Math.min(x + width, workArea.x + workArea.width) - Math.max(x, workArea.x)
    const overlapHeight = Math.min(y + height, workArea.y + workArea.height) - Math.max(y, workArea.y)
    return overlapWidth >= MIN_VISIBLE_EDGE && overlapHeight >= MIN_VISIBLE_EDGE
  })
}

// 计算默认位置：水平布局贴右下角，垂直布局贴右侧居中
function defaultPosition(orientation, width, height) {
  const { workArea } = screen.getPrimaryDisplay()
  const x = workArea.x + workArea.width - width - EDGE_MARGIN
  const y = orientation === 'vertical'
    ? workArea.y + Math.max(EDGE_MARGIN, Math.round((workArea.height - height) / 2))
    : workArea.y + workArea.height - height - EDGE_MARGIN
  return { x, y }
}

// 归一化单个布局的尺寸与坐标：尺寸非法回退默认，坐标必须成对且仍可见
function resolveLayout(orientation, stored) {
  const fallback = LAYOUT_DEFAULTS[orientation]
  const source = typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? stored : {}
  const width = Number.isFinite(source.width) && source.width > 0 ? source.width : fallback.width
  const height = Number.isFinite(source.height) && source.height > 0 ? source.height : fallback.height
  // 竖排三列布局需要更宽的窗口：旧配置的 300px 会自动抬到新的默认宽度
  const finalWidth = orientation === 'vertical' ? Math.max(width, fallback.width) : width
  const layout = { width: finalWidth, height }
  if (
    Number.isFinite(source.x) &&
    Number.isFinite(source.y) &&
    isBoundsVisible(source.x, source.y, finalWidth, height)
  ) {
    layout.x = source.x
    layout.y = source.y
  }
  return layout
}

// 合并写入 lyrics 字段：只覆盖传入的键，window 等顶层字段由 settings.cjs 保留
function persistLyrics(patch) {
  updateSettings({ lyrics: { ...readRawLyrics(), ...patch } })
}

// 创建歌词窗管理器：getServerUrl 返回主窗口同源的 Web 服务地址（由主进程持有，
// 设置页修改服务器地址后会变化，因此必须每次调用时取值而不是创建时固定），
// 歌词页加载 /desktop-lyrics 路由，与播放页复用同一套 React 渲染；
// onCommand 把歌词窗的播放控制命令转给主窗口，onOpenSettings 打开独立设置窗
function createLyricsWindowManager({ getServerUrl, onCommand, onOpenSettings, onVisibilityChange, onLyricsRefresh }) {
  // 歌词窗引用：首次 toggle 才创建；hide 不销毁，退出时统一 destroy
  let win = null
  // 歌词搜索窗引用：单例，绑定完成后由页面请求关闭
  let searchWin = null
  // 最近一次渲染载荷：窗口显示/重建后补发，保证内容不丢
  let lastPayload = null
  // 当前外观设置：由 lyrics-settings.cjs 归一化，设置页修改后经 applySettings 刷新
  let settings = readLyricsSettings()
  // 两种布局各自记忆的尺寸与位置：切换布局不会覆盖另一套
  let layouts = {
    horizontal: { ...LAYOUT_DEFAULTS.horizontal },
    vertical: { ...LAYOUT_DEFAULTS.vertical },
  }
  // 当前布局方向
  let orientation = settings.orientation
  // 当前置顶/穿透状态：菜单勾选与载荷都以此为准
  let alwaysOnTop = settings.alwaysOnTop
  let clickThrough = false
  // 拖动写盘定时器句柄
  let moveTimer = null
  // 首次创建后等待页面加载完成再显示（透明窗口未加载时显示会闪空白）
  let pendingShow = false

  // 归一化持久化配置：布局、设置与穿透状态统一在这里读取
  function resolveState() {
    const raw = readRawLyrics()
    const resolved = {
      horizontal: resolveLayout('horizontal', raw.layouts?.horizontal ?? {
        width: raw.width,
        height: raw.height,
        x: raw.x,
        y: raw.y,
      }),
      vertical: resolveLayout('vertical', raw.layouts?.vertical),
    }
    // 布局升级迁移：v1 的 180px 高度放不下翻译行，首次加载时把水平布局补到 210；
    // 之后用户调整的高度会保留，不会每次启动都被抬高
    const storedVersion = Number.isFinite(raw.layoutVersion) ? raw.layoutVersion : 1
    if (storedVersion < LAYOUT_VERSION) {
      if (resolved.horizontal.height < LAYOUT_V2_HEIGHT) {
        resolved.horizontal.height = LAYOUT_V2_HEIGHT
      }
      persistLyrics({ layoutVersion: LAYOUT_VERSION })
    }
    return {
      layouts: resolved,
      orientation: settings.orientation,
      clickThrough: raw.clickThrough === true,
    }
  }

  // 取某布局的最终 bounds：有记忆坐标直接使用，否则放到默认位置
  function boundsFor(targetOrientation) {
    const layout = layouts[targetOrientation]
    if (Number.isFinite(layout.x) && Number.isFinite(layout.y)) return layout
    return { ...layout, ...defaultPosition(targetOrientation, layout.width, layout.height) }
  }

  // 把当前穿透状态应用到窗口：开启时同时转发鼠标移动，便于页面保持 hover 视觉
  function applyClickThrough() {
    if (win === null || win.isDestroyed()) return
    if (clickThrough) {
      win.setIgnoreMouseEvents(true, { forward: true })
    } else {
      win.setIgnoreMouseEvents(false)
    }
  }

  // 发送渲染载荷：附带主进程掌管的外观配置、布局与穿透状态，页面只做纯展示
  function sendRender() {
    if (win === null || win.isDestroyed()) return
    const base = lastPayload !== null && typeof lastPayload === 'object' ? lastPayload : {}
    win.webContents.send('lyrics:render', {
      ...base,
      // 保留顶层 fontSize：旧版页面仍可读取
      fontSize: settings.fontSize,
      clickThrough,
      orientation,
      config: settings,
    })
  }

  // 把窗口几何信息写入内存与磁盘：按当前布局记录，同时更新顶层字段兼容旧版本读取
  function storeBounds(bounds) {
    layouts[orientation] = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
    persistLyrics({
      layouts,
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
    })
  }

  // 保存当前窗口几何信息：只在窗口仍存活时读取
  function saveBounds() {
    if (win === null || win.isDestroyed()) return
    storeBounds(win.getBounds())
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

  // 切换布局：先保存当前布局的实际几何，再套用目标布局的记忆值；
  // 目标布局没有记忆位置时使用默认位置（水平右下、垂直右侧居中）
  function applyOrientation(next) {
    if (!ORIENTATIONS.includes(next) || next === orientation) return
    if (win !== null && !win.isDestroyed()) {
      // 切换前把当前窗口的实际位置写回旧布局，保证切回来时位置不丢
      layouts[orientation] = win.getBounds()
    }
    orientation = next
    if (win !== null && !win.isDestroyed()) {
      const target = boundsFor(orientation)
      win.setBounds({
        x: target.x,
        y: target.y,
        width: target.width,
        height: target.height,
      })
      // setBounds 可能被系统微调，写回实际值
      const actual = win.getBounds()
      layouts[orientation] = actual
      persistLyrics({
        layouts,
        orientation,
        width: actual.width,
        height: actual.height,
        x: actual.x,
        y: actual.y,
      })
    } else {
      // 窗口尚未创建：只记录方向，下次创建时按该布局的尺寸/位置打开
      persistLyrics({ orientation })
    }
    sendRender()
  }

  // 重新读取设置并立即应用：设置页修改后调用。
  // 布局/置顶变化需要动窗口属性，其余字段只需重发载荷让页面换样式
  function applySettings() {
    settings = readLyricsSettings()
    if (win !== null && !win.isDestroyed()) {
      if (settings.alwaysOnTop !== alwaysOnTop) {
        alwaysOnTop = settings.alwaysOnTop
        win.setAlwaysOnTop(alwaysOnTop, 'screen-saver')
      }
      if (settings.orientation !== orientation) {
        applyOrientation(settings.orientation)
      }
    } else {
      // 窗口未创建：同步内存状态，下次创建时生效
      alwaysOnTop = settings.alwaysOnTop
      orientation = settings.orientation
    }
    sendRender()
  }

  // 设置置顶状态：使用 screen-saver 层级，避免被普通窗口遮挡
  function setAlwaysOnTopState(next) {
    const updated = updateLyricsSettings({ alwaysOnTop: next === true })
    settings = updated
    alwaysOnTop = updated.alwaysOnTop
    if (win !== null && !win.isDestroyed()) {
      win.setAlwaysOnTop(alwaysOnTop, 'screen-saver')
    }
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

  // 切换点击穿透：双击、工具栏按钮、托盘菜单、全局快捷键共用。
  // 窗口尚未创建时直接忽略（不翻转、不持久化）：否则托盘可在无窗状态下
  // 误开穿透并写盘，导致下次打开歌词窗即处于不可点击状态。
  function toggleClickThrough() {
    if (win === null || win.isDestroyed()) return
    setClickThrough(!clickThrough)
  }

  // 右键菜单：关闭 / 设置 / 置顶 / 点击穿透；字体等外观项统一在设置窗中调整
  function showContextMenu() {
    if (win === null || win.isDestroyed()) return
    const menu = Menu.buildFromTemplate([
      { label: '关闭桌面歌词', click: () => { hide() } },
      { label: '歌词设置…', click: () => { onOpenSettings?.() } },
      { type: 'separator' },
      {
        label: '窗口置顶',
        type: 'checkbox',
        checked: alwaysOnTop,
        click: (item) => { setAlwaysOnTopState(item.checked) },
      },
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
    // 创建前重新读取设置：设置窗可能在歌词窗之前就被打开并修改过
    settings = readLyricsSettings()
    const state = resolveState()
    layouts = state.layouts
    orientation = state.orientation
    alwaysOnTop = settings.alwaysOnTop
    clickThrough = state.clickThrough
    const bounds = boundsFor(orientation)

    win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        // 专用预加载脚本：只暴露 onRender/命令/穿透/设置读写等白名单方法
        preload: path.join(__dirname, 'lyrics-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    // 置顶使用 screen-saver 层级，确保浮在全屏应用之上
    win.setAlwaysOnTop(alwaysOnTop, 'screen-saver')
    applyClickThrough()

    // 安全：歌词页只允许加载本站的 /desktop-lyrics；will-navigate 覆盖页面内跳转，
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
    // 显隐状态广播：主窗口据此高亮「词」按钮；关闭同样视为不可见
    win.on('show', () => { onVisibilityChange?.(true) })
    win.on('hide', () => { onVisibilityChange?.(false) })
    win.on('closed', () => {
      win = null
      onVisibilityChange?.(false)
    })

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

    // 加载共享 React 歌词页：与主窗口同源，逐字渲染逻辑只有一份；
    // 加载失败时记录中文错误并清除待显示标记，避免窗口永远静默不显示
    win.loadURL(`${getServerUrl()}/desktop-lyrics`).catch((error) => {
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

  // 当前歌词窗是否可见：主窗口重新加载后查询一次，回填「词」按钮高亮
  function isVisible() {
    return win !== null && !win.isDestroyed() && win.isVisible()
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

  // 判断给定 webContents 是否来自歌词窗：命令、穿透、设置入口都只接受歌词窗自身
  function isLyricsSender(sender) {
    return win !== null && !win.isDestroyed() && sender === win.webContents
  }

  // 判断是否来自歌词搜索窗：只允许它请求刷新歌词/关闭自身
  function isSearchSender(sender) {
    return searchWin !== null && !searchWin.isDestroyed() && sender === searchWin.webContents
  }

  // 打开独立歌词搜索窗：从最近载荷取当前曲目，复用主窗口的搜索弹窗组件。
  // 单例：已打开时只聚焦，避免重复窗口
  function openSearch() {
    if (lastPayload === null || typeof lastPayload.path !== 'string' || lastPayload.path === '') return
    if (searchWin !== null && !searchWin.isDestroyed()) {
      searchWin.focus()
      return
    }
    const params = new URLSearchParams({
      path: lastPayload.path,
      title: typeof lastPayload.title === 'string' ? lastPayload.title : '',
      artist: typeof lastPayload.artist === 'string' ? lastPayload.artist : '',
    })
    searchWin = new BrowserWindow({
      width: 560,
      height: 640,
      minWidth: 480,
      minHeight: 520,
      title: '搜索歌词',
      backgroundColor: '#14161b',
      webPreferences: {
        // 与歌词窗共用白名单 preload：只额外用到刷新/关闭两个方法
        preload: path.join(__dirname, 'lyrics-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    // 安全：搜索窗同样只允许本站页面跳转，拒绝新窗口
    const preventNavigation = (event) => { event.preventDefault() }
    searchWin.webContents.on('will-navigate', preventNavigation)
    searchWin.webContents.on('will-redirect', preventNavigation)
    searchWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    searchWin.on('closed', () => { searchWin = null })
    searchWin.loadURL(`${getServerUrl()}/desktop-lyrics-search?${params.toString()}`).catch((error) => {
      console.error('加载歌词搜索窗失败:', error)
    })
  }

  // 点击穿透 IPC：只接受歌词窗自身发送，主窗口/其他页面伪造一律忽略
  const clickThroughHandler = (event) => {
    if (!isLyricsSender(event.sender)) return
    toggleClickThrough()
  }
  ipcMain.on('lyrics:toggle-click-through', clickThroughHandler)

  // 播放控制命令：转发给主窗口的播放器实例（唯一播放器，避免歌词窗自开一路播放）
  const commandHandler = (event, command) => {
    if (!isLyricsSender(event.sender)) return
    if (!PLAYER_COMMANDS.includes(command)) return
    onCommand?.(command)
  }
  ipcMain.on('lyrics:command', commandHandler)

  // 打开设置窗：同样只接受歌词窗自身发起的请求
  const openSettingsHandler = (event) => {
    if (!isLyricsSender(event.sender)) return
    onOpenSettings?.()
  }
  ipcMain.on('lyrics:open-settings', openSettingsHandler)

  // 打开歌词搜索窗：只接受歌词窗自身发起的请求
  const openSearchHandler = (event) => {
    if (!isLyricsSender(event.sender)) return
    openSearch()
  }
  ipcMain.on('lyrics:open-search', openSearchHandler)

  // 歌词变更：搜索窗绑定/解绑后请求主窗口重新拉取并推送给歌词窗
  const refreshHandler = (event) => {
    if (!isLyricsSender(event.sender) && !isSearchSender(event.sender)) return
    onLyricsRefresh?.()
  }
  ipcMain.on('lyrics:refresh', refreshHandler)

  // 关闭搜索窗：只允许搜索窗关闭自己，避免其他页面误关窗口
  const closeSearchHandler = (event) => {
    if (!isSearchSender(event.sender)) return
    searchWin.close()
  }
  ipcMain.on('lyrics:close-window', closeSearchHandler)

  // 穿透模式下临时接管鼠标：指针进入工具栏时暂停穿透（ignore=false），
  // 让「取消穿透」按钮可点击；离开工具栏后恢复穿透。非穿透模式一律保持可点击
  const mousePassthroughHandler = (event, ignore) => {
    if (!isLyricsSender(event.sender)) return
    if (win === null || win.isDestroyed()) return
    if (!clickThrough) {
      win.setIgnoreMouseEvents(false)
      return
    }
    win.setIgnoreMouseEvents(ignore === true, { forward: true })
  }
  ipcMain.on('lyrics:set-mouse-passthrough', mousePassthroughHandler)

  // 手动拖动窗口：按下时记录屏幕坐标与窗口起点，移动时按偏移移动窗口。
  // 不走原生拖拽区是因为该区域收不到 hover/active，无法做按下反馈
  let dragOrigin = null
  const dragStartHandler = (event, screenX, screenY) => {
    if (!isLyricsSender(event.sender)) return
    if (win === null || win.isDestroyed()) return
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) return
    const bounds = win.getBounds()
    dragOrigin = { screenX, screenY, windowX: bounds.x, windowY: bounds.y }
  }
  const dragMoveHandler = (event, screenX, screenY) => {
    if (!isLyricsSender(event.sender) || dragOrigin === null) return
    if (win === null || win.isDestroyed()) return
    if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) return
    win.setPosition(
      dragOrigin.windowX + Math.round(screenX - dragOrigin.screenX),
      dragOrigin.windowY + Math.round(screenY - dragOrigin.screenY),
      false,
    )
  }
  const dragEndHandler = (event) => {
    if (!isLyricsSender(event.sender)) return
    dragOrigin = null
    // 立即落盘，避免松手后 500ms 去抖尚未触发就退出导致位置丢失
    flushBoundsSave()
  }
  ipcMain.on('lyrics:drag-start', dragStartHandler)
  ipcMain.on('lyrics:drag-move', dragMoveHandler)
  ipcMain.on('lyrics:drag-end', dragEndHandler)

  // 退出清理：落盘最后位置、注销 IPC、销毁窗口（隐藏状态同样要销毁）
  function destroy() {
    flushBoundsSave()
    ipcMain.removeListener('lyrics:toggle-click-through', clickThroughHandler)
    ipcMain.removeListener('lyrics:command', commandHandler)
    ipcMain.removeListener('lyrics:open-settings', openSettingsHandler)
    ipcMain.removeListener('lyrics:open-search', openSearchHandler)
    ipcMain.removeListener('lyrics:refresh', refreshHandler)
    ipcMain.removeListener('lyrics:close-window', closeSearchHandler)
    ipcMain.removeListener('lyrics:set-mouse-passthrough', mousePassthroughHandler)
    ipcMain.removeListener('lyrics:drag-start', dragStartHandler)
    ipcMain.removeListener('lyrics:drag-move', dragMoveHandler)
    ipcMain.removeListener('lyrics:drag-end', dragEndHandler)
    const target = win
    win = null
    if (target !== null && !target.isDestroyed()) target.destroy()
  }

  // 销毁所有页面窗口但保留管理器与 IPC 监听：切换服务器地址后调用。
  // 旧地址下的页面已无法继续工作，下次显示时按新地址重建；歌词载荷与
  // 位置等设置仍保留在管理器/磁盘中，重建后自动补发。
  function disposeAll() {
    // 先落盘位置，避免切换地址丢掉用户刚拖到的位置
    flushBoundsSave()
    const targetWin = win
    win = null
    pendingShow = false
    if (targetWin !== null && !targetWin.isDestroyed()) targetWin.destroy()

    const targetSearch = searchWin
    searchWin = null
    if (targetSearch !== null && !targetSearch.isDestroyed()) targetSearch.destroy()
  }

  return {
    toggle,
    show,
    hide,
    update,
    setClickThrough,
    toggleClickThrough,
    isClickThrough: () => clickThrough,
    isVisible,
    applySettings,
    disposeAll,
    destroy,
  }
}

module.exports = { createLyricsWindowManager }
