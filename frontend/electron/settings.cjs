// 桌面壳持久化配置：所有设置集中在 userData/settings.json，
// 任务 10 的歌词窗配置会写入同一文件，因此更新时必须"读取-合并-写"，避免互相覆盖
const fs = require('node:fs')
const path = require('node:path')
const { app } = require('electron')

// 配置文件绝对路径：跟随应用 userData 目录（macOS 位于 ~/Library/Application Support/<应用名>）
function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json')
}

// 读取配置：文件不存在、JSON 损坏或顶层不是普通对象时一律返回空对象，绝不抛错
function loadSettings() {
  try {
    const raw = fs.readFileSync(settingsPath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed
    }
    return {}
  } catch {
    return {}
  }
}

// 更新配置：先读取现有内容再做浅层合并，只覆盖传入的顶层字段，保留 window/lyrics 等其余字段；
// 写盘失败静默忽略（尺寸记忆属于非关键能力，不应阻断窗口启动）
function updateSettings(patch) {
  const merged = { ...loadSettings(), ...patch }
  const file = settingsPath()
  // 临时文件与目标同目录，保证 rename 在同一文件系统内完成
  const tempFile = `${file}.tmp`
  try {
    // userData 一般已存在，但首次运行或目录被清理时仍需要兜底创建
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 先写临时文件再原子 rename，避免进程中断留下半截 JSON
    fs.writeFileSync(tempFile, JSON.stringify(merged, null, 2), 'utf8')
    fs.renameSync(tempFile, file)
  } catch {
    // 写盘失败不影响窗口运行；清理可能残留的临时文件
    try {
      fs.rmSync(tempFile, { force: true })
    } catch {
      // 清理失败同样忽略
    }
  }
  return merged
}

module.exports = { loadSettings, updateSettings }
