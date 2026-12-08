// 桌面歌词设置窗口：单例普通窗口，加载 /desktop-lyrics-settings 路由。
// 页面只通过歌词预加载脚本的白名单 API 读写设置，不直接接触 ipcRenderer。
// 窗口安全配置与主窗口一致：上下文隔离、关闭 Node 集成、开启沙箱。
const path = require('node:path')
const { BrowserWindow } = require('electron')

// 窗口初始尺寸：设置项较少，480×620 可在一屏内显示完整表单
const WIDTH = 480
const HEIGHT = 620

// 创建设置窗口管理器：getServerUrl 返回当前服务器地址（主进程持有，可被修改），
// 与主窗口同源，保证静态资源与路由一致
function createLyricsSettingsWindowManager({ getServerUrl }) {
  // 设置窗引用：重复点击设置按钮只聚焦，不重复创建
  let win = null

  // 安全：只允许在本站同源范围内导航；外部地址一律阻止
  const guardNavigation = (event, targetUrl) => {
    try {
      if (new URL(targetUrl).origin !== new URL(getServerUrl()).origin) event.preventDefault()
    } catch {
      // 无法解析的地址同样视为不可信
      event.preventDefault()
    }
  }

  // 打开设置窗口：已存在则还原并聚焦；否则创建并加载设置路由
  function show() {
    if (win !== null && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      return
    }

    win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      minWidth: 420,
      minHeight: 520,
      title: '桌面歌词设置',
      // 首屏就绪前不显示，避免白屏闪烁
      show: false,
      webPreferences: {
        // 复用歌词窗的预加载脚本：同样只暴露白名单方法（onRender/命令/设置读写）
        preload: path.join(__dirname, 'lyrics-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    win.once('ready-to-show', () => {
      if (win !== null && !win.isDestroyed()) win.show()
    })
    // 安全：页面内跳转与服务端重定向都限制在同源范围
    win.webContents.on('will-navigate', guardNavigation)
    win.webContents.on('will-redirect', guardNavigation)
    // 安全：拒绝一切新窗口请求
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.on('closed', () => { win = null })

    win.loadURL(`${getServerUrl()}/desktop-lyrics-settings`).catch((error) => {
      // ERR_ABORTED 来自退出/重载时的正常中断，不属于故障
      if (error.code === 'ERR_ABORTED') return
      console.error(`无法加载桌面歌词设置页面：${error.message}`)
    })
  }

  // 退出清理：销毁窗口（设置已在每次修改时落盘，无需额外保存）
  function destroy() {
    const target = win
    win = null
    if (target !== null && !target.isDestroyed()) target.destroy()
  }

  return { show, destroy }
}

module.exports = { createLyricsSettingsWindowManager }
