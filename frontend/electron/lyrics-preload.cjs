// 歌词窗/歌词设置窗预加载脚本：通过 contextBridge 只暴露白名单方法，
// 不向页面暴露 ipcRenderer / require / process 等任何 Node 能力
const { contextBridge, ipcRenderer } = require('electron')

// 播放控制命令白名单：页面侧先做一次拦截，主进程还会再校验一次
const PLAYER_COMMANDS = ['prev', 'next', 'toggle']

contextBridge.exposeInMainWorld('lyricsDesktop', {
  // 订阅主进程推送的渲染载荷；返回取消订阅函数，供页面卸载/重挂载时清理监听
  onRender: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, payload) => { callback(payload) }
    ipcRenderer.on('lyrics:render', listener)
    return () => { ipcRenderer.removeListener('lyrics:render', listener) }
  },
  // 请求切换点击穿透（主进程会校验发送方必须是歌词窗自身）
  toggleClickThrough: () => {
    ipcRenderer.send('lyrics:toggle-click-through')
  },
  // 发送播放控制命令：白名单之外的命令直接丢弃，不进入 IPC
  sendCommand: (command) => {
    if (!PLAYER_COMMANDS.includes(command)) return
    ipcRenderer.send('lyrics:command', command)
  },
  // 请求打开独立歌词设置窗口（主进程会校验发送方）
  openSettings: () => {
    ipcRenderer.send('lyrics:open-settings')
  },
  // 穿透模式下临时暂停/恢复鼠标穿透：指针进入工具栏时暂停以允许点击按钮，
  // 离开工具栏后恢复穿透。主进程仅在穿透模式下接受该请求
  setMousePassthrough: (ignore) => {
    ipcRenderer.send('lyrics:set-mouse-passthrough', ignore === true)
  },
  // 手动拖动窗口：主进程按屏幕坐标偏移移动窗口，松手时落盘位置
  startWindowDrag: (screenX, screenY) => {
    ipcRenderer.send('lyrics:drag-start', screenX, screenY)
  },
  moveWindowDrag: (screenX, screenY) => {
    ipcRenderer.send('lyrics:drag-move', screenX, screenY)
  },
  endWindowDrag: () => {
    ipcRenderer.send('lyrics:drag-end')
  },
  // 请求打开独立歌词搜索窗口（主进程会校验发送方并提供当前曲目信息）
  openSearch: () => {
    ipcRenderer.send('lyrics:open-search')
  },
  // 歌词绑定/解绑后通知主窗口刷新歌词（搜索窗使用）
  refreshLyrics: () => {
    ipcRenderer.send('lyrics:refresh')
  },
  // 关闭当前歌词搜索窗口（只允许关闭搜索窗自身）
  closeWindow: () => {
    ipcRenderer.send('lyrics:close-window')
  },
  // 读取歌词设置：设置窗加载时回填表单
  getSettings: () => ipcRenderer.invoke('lyrics:get-settings'),
  // 提交部分设置：主进程归一化后落盘并立即应用，返回完整配置
  updateSettings: (patch) => ipcRenderer.invoke('lyrics:update-settings', patch),
})
