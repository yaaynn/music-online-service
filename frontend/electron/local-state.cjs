// 客户端本地状态存储：把前端需要跨启动保留的键值写入 userData/client-state.json。
// 背景：桌面端页面由本地回环服务提供，端口每次启动随机分配，而 localStorage 按源（含端口）
// 隔离，导致播放器偏好、播放列表等无法跨启动保留。这里经主进程落盘解决。
// 读取保持同步（sendSync），写入走内存缓存 + 去抖写盘，避免频繁落盘阻塞渲染进程。
const fs = require('node:fs')
const path = require('node:path')
const { app, ipcMain } = require('electron')

// 内存缓存：首次访问时从磁盘加载，后续读写都基于它
let cache = null
// 写盘去抖定时器句柄；null 表示当前没有待执行的写盘
let writeTimer = null
// 写盘定时器延迟（毫秒）：播放器快照等可能短时间连续写入
const WRITE_DELAY_MS = 150

// 状态文件绝对路径：跟随应用 userData 目录
function statePath() {
  return path.join(app.getPath('userData'), 'client-state.json')
}

// 加载状态：文件不存在、JSON 损坏或顶层不是普通对象时返回空对象
function load() {
  if (cache !== null) return cache
  try {
    const raw = fs.readFileSync(statePath(), 'utf8')
    const parsed = JSON.parse(raw)
    cache = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    cache = {}
  }
  return cache
}

// 同步读取某个键：只返回字符串值，缺失或类型不符返回 null
function getItem(key) {
  if (typeof key !== 'string' || key === '') return null
  const value = load()[key]
  return typeof value === 'string' ? value : null
}

// 把缓存原子写入磁盘：先写同目录临时文件再 rename，避免中断留下半截 JSON
function flush() {
  writeTimer = null
  const file = statePath()
  const tempFile = `${file}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tempFile, JSON.stringify(load(), null, 2), 'utf8')
    fs.renameSync(tempFile, file)
  } catch {
    // 写盘失败不影响运行；清理可能残留的临时文件
    try {
      fs.rmSync(tempFile, { force: true })
    } catch {
      // 清理失败同样忽略
    }
  }
}

// 安排一次去抖写盘：已有待执行任务时不重复安排
function scheduleFlush() {
  if (writeTimer !== null) return
  writeTimer = setTimeout(flush, WRITE_DELAY_MS)
}

// 写入某个键：值必须为字符串；内容未变化时跳过写盘
function setItem(key, value) {
  if (typeof key !== 'string' || key === '' || typeof value !== 'string') return
  const map = load()
  if (map[key] === value) return
  map[key] = value
  scheduleFlush()
}

// 删除某个键：不存在时无操作
function removeItem(key) {
  if (typeof key !== 'string' || key === '') return
  const map = load()
  if (!(key in map)) return
  delete map[key]
  scheduleFlush()
}

// 注册 IPC：同步读取（sendSync），异步写入/删除（send）
function registerLocalState() {
  ipcMain.on('local-state:get', (event, key) => {
    event.returnValue = getItem(key)
  })
  ipcMain.on('local-state:set', (_event, key, value) => {
    setItem(key, value)
  })
  ipcMain.on('local-state:remove', (_event, key) => {
    removeItem(key)
  })
}

// 立即落盘：退出前调用，避免去抖窗口内的最后一次写入丢失
function flushLocalState() {
  if (writeTimer !== null) {
    clearTimeout(writeTimer)
    writeTimer = null
  }
  flush()
}

module.exports = { registerLocalState, flushLocalState }
