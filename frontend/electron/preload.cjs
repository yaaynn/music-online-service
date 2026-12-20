// 预加载脚本：通过 contextBridge 只向页面暴露白名单桌面能力，
// 不暴露 ipcRenderer / require / process / 文件系统等任何 Node 对象
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('mosDesktop', {
  // 固定的桌面环境标记：前端据此做特性检测，Web 端不存在该对象
  isDesktop: true,
  // 客户端产品版本与协议三元组：版本门禁据此与服务端协商，
  // 旧版 preload 没有该字段时前端会提示客户端过旧
  versionInfo: ipcRenderer.sendSync('app:version-info'),
  // 推送当前曲目与歌词行；主进程侧仅接受 'lyrics:update' 这一固定通道
  updateLyrics: (payload) => {
    ipcRenderer.send('lyrics:update', payload)
  },
  // 请求显示/隐藏桌面歌词窗（任务 10 实现，当前为主进程占位）
  toggleLyricsWindow: () => {
    ipcRenderer.send('lyrics:toggle-window')
  },
  // 订阅歌词窗转发的播放控制命令（上一首/下一首/播放暂停）；
  // 返回取消订阅函数，供桥接 hook 卸载时清理
  onPlayerCommand: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, command) => { callback(command) }
    ipcRenderer.on('player:command', listener)
    return () => { ipcRenderer.removeListener('player:command', listener) }
  },
  // 查询桌面歌词窗当前是否可见：主窗口刷新后回填「词」按钮高亮
  getLyricsWindowState: () => ipcRenderer.invoke('lyrics:get-window-state'),
  // 订阅歌词窗显隐变化；返回取消订阅函数
  onLyricsWindowState: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, visible) => { callback(visible === true) }
    ipcRenderer.on('lyrics:window-state', listener)
    return () => { ipcRenderer.removeListener('lyrics:window-state', listener) }
  },
  // 订阅歌词变更（桌面歌词搜索窗绑定/解绑后由主进程转发）
  onLyricsChanged: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = () => { callback() }
    ipcRenderer.on('lyrics:changed', listener)
    return () => { ipcRenderer.removeListener('lyrics:changed', listener) }
  },
  // 读取客户端当前连接的服务器地址（设置页回填）
  getServerUrl: () => ipcRenderer.invoke('server:get-url'),
  // 保存服务器地址：主进程校验为纯 origin 后持久化并重载主窗口，
  // 返回 { ok, url?, error? }；页面可能因重载收不到返回值，调用方先做乐观提示
  setServerUrl: (url) => ipcRenderer.invoke('server:set-url', url),
  // 恢复默认服务器地址 http://localhost:8080
  resetServerUrl: () => ipcRenderer.invoke('server:reset-url'),
  // 测试地址是否可访问：只探测、不保存，返回 { ok, message }
  testServerUrl: (url) => ipcRenderer.invoke('server:test-url', url),
  // 读取应用内已信任的服务器证书（origin + SHA-256 指纹），供设置页展示
  listTrustedCertificates: () => ipcRenderer.invoke('cert:list'),
  // 撤销某个地址的证书信任；只改客户端本地记录，不影响系统钥匙串
  revokeTrustedCertificate: (origin) => ipcRenderer.invoke('cert:revoke', origin),
  // 本地状态存储：写入 userData/client-state.json，跨启动保留播放器偏好与播放列表。
  // 读取同步返回（sendSync），写入/删除为异步消息；值统一为字符串
  localState: {
    get: (key) => ipcRenderer.sendSync('local-state:get', key),
    set: (key, value) => {
      ipcRenderer.send('local-state:set', key, value)
    },
    remove: (key) => {
      ipcRenderer.send('local-state:remove', key)
    },
  },
})
