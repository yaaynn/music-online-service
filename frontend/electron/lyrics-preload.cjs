// 歌词窗预加载脚本：通过 contextBridge 只暴露两个白名单方法，
// 不向页面暴露 ipcRenderer / require / process 等任何 Node 能力
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('lyricsDesktop', {
  // 订阅主进程推送的渲染载荷；包装后只把载荷交给回调，不暴露事件对象
  onRender: (callback) => {
    if (typeof callback !== 'function') return
    ipcRenderer.on('lyrics:render', (_event, payload) => { callback(payload) })
  },
  // 请求切换点击穿透（主进程会校验发送方必须是歌词窗自身）
  toggleClickThrough: () => {
    ipcRenderer.send('lyrics:toggle-click-through')
  },
})
