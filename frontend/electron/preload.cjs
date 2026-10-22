// 预加载脚本：通过 contextBridge 只向页面暴露白名单桌面能力，
// 不暴露 ipcRenderer / require / process / 文件系统等任何 Node 对象
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('mosDesktop', {
  // 固定的桌面环境标记：前端据此做特性检测，Web 端不存在该对象
  isDesktop: true,
  // 推送当前曲目与歌词行；主进程侧仅接受 'lyrics:update' 这一固定通道
  updateLyrics: (payload) => {
    ipcRenderer.send('lyrics:update', payload)
  },
  // 请求显示/隐藏桌面歌词窗（任务 10 实现，当前为主进程占位）
  toggleLyricsWindow: () => {
    ipcRenderer.send('lyrics:toggle-window')
  },
})
