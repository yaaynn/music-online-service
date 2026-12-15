// 诊断日志：把客户端关键网络事件写入 userData/logs/main.log。
// 目的：正式版（Finder 启动的 .app）连接失败时，能拿到 Chromium 的真实错误码，
// 而不是只看到被翻译成中文的“地址不可达”。
// 只记录事件名、错误码、地址与版本号，不记录账号口令、令牌等敏感信息。
const fs = require('node:fs')
const path = require('node:path')

// 单个日志文件上限：超过后把旧内容轮转成 main.log.1，避免长期运行无限增长
const MAX_LOG_BYTES = 1024 * 1024

// 当前日志文件绝对路径；未初始化时为空串，写日志会静默跳过
let logFile = ''

// 初始化日志目录与文件：传入 Electron 的 userData 目录，
// 便于测试时用临时目录隔离，不污染真实用户数据
function initLogging(userDataDir) {
  try {
    const dir = path.join(userDataDir, 'logs')
    fs.mkdirSync(dir, { recursive: true })
    logFile = path.join(dir, 'main.log')
    return logFile
  } catch {
    // 目录不可写（例如只读挂载）时退化为不记录，不能影响应用启动
    logFile = ''
    return ''
  }
}

// 读取当前日志文件路径：用于在界面或终端里告知用户日志位置
function getLogFile() {
  return logFile
}

// 统一提取错误信息：兼容 Error、字符串与 { code, message } 三种来源。
// errno 在 Chromium 网络错误里常与 code 同时出现，一并保留便于检索
function describeUnknownError(error) {
  if (error === null || error === undefined) return { message: '' }
  if (typeof error === 'string') return { message: error }
  const message = typeof error.message === 'string' ? error.message : String(error)
  const result = { message }
  if (typeof error.code === 'string' || typeof error.code === 'number') result.code = error.code
  if (typeof error.errno === 'number') result.errno = error.errno
  if (typeof error.name === 'string' && error.name !== 'Error') result.name = error.name
  return result
}

// 追加一行日志：时间戳 + 级别 + 事件名 + JSON 详情。
// 同步写入：日志量小，且崩溃前也能落盘；写入失败一律静默，不影响主流程
function writeLog(level, event, data) {
  if (logFile === '') return
  const line = `${new Date().toISOString()} ${level} ${event}${data === undefined ? '' : ` ${safeJson(data)}`}\n`
  try {
    rotateIfNeeded()
    fs.appendFileSync(logFile, line)
  } catch {
    // 磁盘满、权限变化等情况下放弃本条日志
  }
}

// 序列化详情：遇到循环引用或不可序列化字段时退回字符串，保证写日志本身不抛错
function safeJson(data) {
  try {
    return JSON.stringify(data)
  } catch {
    return JSON.stringify({ detail: String(data) })
  }
}

// 超过上限时轮转：保留最近一份旧日志，便于对比“上次正常/本次失败”
function rotateIfNeeded() {
  try {
    const stats = fs.statSync(logFile)
    if (stats.size < MAX_LOG_BYTES) return
    fs.renameSync(logFile, `${logFile}.1`)
  } catch {
    // 文件不存在（首次写入）或轮转失败时继续追加
  }
}

module.exports = { initLogging, writeLog, describeUnknownError, getLogFile }
