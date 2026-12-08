// 服务器地址恢复窗预加载脚本：仅暴露地址读写与关闭窗口四个白名单方法，
// 不向本地页面暴露 ipcRenderer / require / process 等任何 Node 能力。
// 本窗口由 file:// 加载，不依赖服务器，用于地址填错后仍能修改配置。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('mosServerSettings', {
  // 读取当前生效的服务器地址（主进程校验发送方后返回）
  getServerUrl: () => ipcRenderer.invoke('server:get-url'),
  // 保存新地址：主进程归一化为纯 origin 并持久化，返回 { ok, url?, error? }
  setServerUrl: (url) => ipcRenderer.invoke('server:set-url', url),
  // 恢复默认地址 http://localhost:8080
  resetServerUrl: () => ipcRenderer.invoke('server:reset-url'),
  // 测试输入地址是否可访问：只探测、不保存，返回 { ok, message }
  testServerUrl: (url) => ipcRenderer.invoke('server:test-url', url),
  // 关闭本窗口（主进程只接受恢复窗自身的请求）
  closeSettings: () => ipcRenderer.send('server:close-settings'),
})
