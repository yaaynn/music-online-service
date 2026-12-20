// 前端界面热更新：服务端把与内置资源同构的前端产物连同清单一并下发，
// 客户端逐文件按 SHA-256 校验后缓存到用户目录，下次启动优先加载缓存版本。
//
// 设计取舍：
//   - 只在版本更高且协议一致时更新，绝不降级；
//   - 下载到暂存目录，全部校验通过后才原子改名为正式目录，
//     中途失败不会留下看似可用的半成品；
//   - 本次启动不切换界面：重新加载页面会打断正在播放的音乐，
//     统一在下次启动由 resolveActiveDist 选中；
//   - 缓存目录位于 userData，删除该目录即回到安装包内置的前端。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { net } = require('electron')

// 服务端清单路径与文件名（与 web/update.go 的常量对应）
const MANIFEST_PATH = 'manifest.json'
// 就绪标记：只有全部文件校验通过后才会写入，作为目录可用的凭据
const READY_FLAG = '.ready'
// 暂存目录前缀：下载过程中的目录不参与启动选目录
const STAGING_PREFIX = '.staging-'
// 清单结构版本：服务端结构变化时递增，客户端遇到不支持的结构直接忽略
const MANIFEST_SCHEMA = 1

// 清单上限：防止被篡改的清单把磁盘写满（前端产物实际只有几十个文件、几 MB）
const MAX_FILES = 4000
const MAX_TOTAL_BYTES = 200 * 1024 * 1024
// 请求超时（毫秒）：清单要快，单文件允许更久（弱网下的局域网也够用）
const MANIFEST_TIMEOUT = 8000
const FILE_TIMEOUT = 30000

/**
 * 比较两个点分版本号（忽略前缀 v，非数字段按 0 处理）。
 * @returns {number} 左大于右返回 1，相等 0，小于 -1
 */
function compareVersions(left, right) {
  const parse = (text) => String(text ?? '')
    .replace(/^v/i, '')
    .split('.')
    .map((part) => {
      const matched = /^\d+/.exec(part.trim())
      return matched === null ? 0 : Number(matched[0])
    })
  const a = parse(left)
  const b = parse(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

/**
 * 判断清单里的相对路径是否安全：必须是规范的相对路径，
 * 且不能出现空段、"."、".."、盘符或反斜杠（防止写出缓存目录）。
 */
function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value === '' || value.length > 512) return false
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false
  if (/^[a-zA-Z]:/.test(value)) return false
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

/** 判断版本号能否安全用作目录名。 */
function isSafeVersionName(value) {
  return typeof value === 'string' && /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/.test(value)
}

/**
 * 校验服务端清单结构，返回 { manifest } 或 { error }。
 * 只保留后续真正会用到的字段，其余忽略，避免多余内容影响判断。
 * @param {unknown} raw 清单 JSON
 * @param {string} clientCompat 客户端协议版本（current.max.min）
 */
function validateManifest(raw, clientCompat) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { error: '清单不是对象' }
  if (raw.schema !== MANIFEST_SCHEMA) return { error: `清单结构版本不支持（${String(raw.schema)}）` }
  if (!isSafeVersionName(raw.version)) return { error: '清单版本号不合法' }
  if (typeof raw.compat !== 'string' || raw.compat === '') return { error: '清单缺少协议版本' }
  // 协议不一致说明界面与服务端接口契约不匹配，宁可继续用内置版本
  if (clientCompat !== '' && raw.compat !== clientCompat) {
    return { error: `协议版本不一致（服务端 ${raw.compat}，客户端 ${clientCompat}）` }
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) return { error: '清单没有文件' }
  if (raw.files.length > MAX_FILES) return { error: '清单文件数量超限' }

  const files = []
  const seen = new Set()
  let total = 0
  for (const item of raw.files) {
    if (item === null || typeof item !== 'object') return { error: '清单文件条目非法' }
    if (!isSafeRelativePath(item.path)) return { error: `文件路径非法：${String(item.path)}` }
    if (seen.has(item.path)) return { error: `文件重复：${item.path}` }
    if (!Number.isInteger(item.size) || item.size < 0 || item.size > MAX_TOTAL_BYTES) {
      return { error: `文件大小非法：${item.path}` }
    }
    if (typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) {
      return { error: `文件摘要非法：${item.path}` }
    }
    total += item.size
    if (total > MAX_TOTAL_BYTES) return { error: '清单总大小超限' }
    seen.add(item.path)
    files.push({ path: item.path, size: item.size, sha256: item.sha256 })
  }
  return { manifest: { version: raw.version, compat: raw.compat, files } }
}

/**
 * 读取某个缓存目录的清单：要求清单、就绪标记与入口页同时存在，
 * 三者缺一说明该目录不可用（下载中断或被人为破坏）。
 * @returns {{version: string}|null}
 */
function readCachedManifest(dir) {
  try {
    if (!fs.existsSync(path.join(dir, READY_FLAG))) return null
    if (!fs.existsSync(path.join(dir, 'index.html'))) return null
    const raw = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_PATH), 'utf8'))
    const checked = validateManifest(raw, '')
    if (checked.error !== undefined) return null
    // 目录名与清单版本必须一致：避免人工改名后版本判断错乱
    if (path.basename(dir) !== checked.manifest.version) return null
    return { version: checked.manifest.version }
  } catch {
    return null
  }
}

/**
 * 选出本次启动要用的界面资源目录。
 * @param {object} options
 * @param {string} options.updateRoot 更新缓存根目录（userData/client-update）
 * @param {string} options.bundledDir 安装包内置的前端目录（asar 内 dist）
 * @param {string} [options.bundledVersion] 内置前端版本：低于它的缓存不再使用
 *   （客户端重装成更高版本后，旧缓存必须让位给新内置前端）
 * @param {(level: string, event: string, data?: object) => void} [options.log] 诊断日志
 * @returns {{dir: string, version: string}} version 为空串表示使用内置版本
 */
function resolveActiveDist({ updateRoot, bundledDir, bundledVersion = '', log }) {
  const fallback = { dir: bundledDir, version: '' }
  let entries
  try {
    entries = fs.readdirSync(updateRoot, { withFileTypes: true })
  } catch {
    // 缓存目录尚未创建：首次启动的正常情况
    return fallback
  }

  const candidates = []
  for (const entry of entries) {
    // 跳过暂存目录与其它隐藏目录
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = path.join(updateRoot, entry.name)
    const manifest = readCachedManifest(dir)
    if (manifest === null) {
      if (typeof log === 'function') log('WARN', 'client-update-invalid', { dir })
      continue
    }
    // 缓存不比安装包内置版本新时没有使用价值，留在磁盘上等下次清理
    if (bundledVersion !== '' && compareVersions(manifest.version, bundledVersion) <= 0) {
      if (typeof log === 'function') log('DEBUG', 'client-update-stale', { dir, version: manifest.version })
      continue
    }
    candidates.push({ dir, version: manifest.version })
  }
  if (candidates.length === 0) return fallback
  // 版本最高的缓存胜出：升级后旧目录会被清理，但清理失败时仍能选到最新
  candidates.sort((left, right) => compareVersions(right.version, left.version))
  return candidates[0]
}

/**
 * 清理除保留版本之外的所有缓存目录（含遗留的暂存目录）。
 * 删除失败只影响磁盘占用，不影响本次更新结果。
 */
function pruneOldVersions(updateRoot, keepVersion) {
  let entries
  try {
    entries = fs.readdirSync(updateRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === keepVersion) continue
    try {
      fs.rmSync(path.join(updateRoot, entry.name), { recursive: true, force: true })
    } catch {
      // 目录被占用（如正在被杀软扫描）时留到下次启动再清理
    }
  }
}

/**
 * 带超时的一次 GET 请求；走 Electron 网络栈以复用会话内已信任的证书。
 */
async function fetchWithTimeout(url, timeout) {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeout)
  try {
    return await net.fetch(url, { method: 'GET', cache: 'no-store', signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 检查并下载更新的前端产物，校验通过后写入缓存目录。
 * 任何失败都返回 { updated: false }，由调用方按普通启动继续（不影响可用性）。
 * @param {object} options
 * @param {string} options.serverUrl 当前服务器地址（纯 origin）
 * @param {string} options.updateRoot 更新缓存根目录
 * @param {string} options.currentVersion 当前生效的前端版本
 * @param {string} options.compat 客户端协议版本
 * @param {(level: string, event: string, data?: object) => void} [options.log] 诊断日志
 * @returns {Promise<{updated: boolean, version?: string, dir?: string, reason?: string}>}
 */
async function downloadClientUpdate({ serverUrl, updateRoot, currentVersion, compat, log }) {
  const write = typeof log === 'function' ? log : () => {}
  const base = typeof serverUrl === 'string' ? serverUrl.replace(/\/+$/, '') : ''
  if (base === '') return { updated: false, reason: '未配置服务器地址' }

  // 暂存目录在函数外声明：异常路径也要能清理
  let stagingDir = ''
  try {
    const manifestResponse = await fetchWithTimeout(`${base}/client-update/${MANIFEST_PATH}`, MANIFEST_TIMEOUT)
    if (!manifestResponse.ok) {
      // 旧版服务端没有该接口（404）：直接按「无更新」处理
      return { updated: false, reason: `服务端未提供更新清单（HTTP ${manifestResponse.status}）` }
    }
    let raw
    try {
      raw = await manifestResponse.json()
    } catch {
      return { updated: false, reason: '更新清单不是合法 JSON' }
    }

    const checked = validateManifest(raw, compat)
    if (checked.error !== undefined) return { updated: false, reason: checked.error }
    const { manifest } = checked
    if (compareVersions(manifest.version, currentVersion) <= 0) {
      return { updated: false, reason: `已是最新版本（${currentVersion}）` }
    }

    fs.mkdirSync(updateRoot, { recursive: true })
    stagingDir = path.join(updateRoot, `${STAGING_PREFIX}${manifest.version}`)
    fs.rmSync(stagingDir, { recursive: true, force: true })
    fs.mkdirSync(stagingDir, { recursive: true })
    // 规范化后的暂存目录，用于校验每个文件的落点
    const stagingRoot = path.resolve(stagingDir)

    for (const file of manifest.files) {
      const target = path.resolve(stagingRoot, file.path)
      // 二次校验落点：清单路径已过滤，这里防御拼接后的意外逃逸
      if (!target.startsWith(stagingRoot + path.sep)) throw new Error(`文件路径非法：${file.path}`)

      const response = await fetchWithTimeout(
        `${base}/client-update/${file.path.split('/').map(encodeURIComponent).join('/')}`,
        FILE_TIMEOUT,
      )
      if (!response.ok) throw new Error(`下载 ${file.path} 失败（HTTP ${response.status}）`)
      const buffer = Buffer.from(await response.arrayBuffer())
      // 先比长度再算摘要：截断的下载能立刻发现，省掉一次哈希
      if (buffer.length !== file.size) {
        throw new Error(`${file.path} 大小不符（${buffer.length} != ${file.size}）`)
      }
      const digest = crypto.createHash('sha256').update(buffer).digest('hex')
      if (digest !== file.sha256) throw new Error(`${file.path} 校验失败`)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, buffer)
    }

    // 清单与就绪标记最后写：文件齐全后目录才对下次启动可见。
    // 这里必须写回完整的结构（含 schema），否则下次启动自校验会因缺少字段拒绝该目录
    fs.writeFileSync(
      path.join(stagingRoot, MANIFEST_PATH),
      JSON.stringify({ schema: MANIFEST_SCHEMA, ...manifest }),
    )
    fs.writeFileSync(path.join(stagingRoot, READY_FLAG), new Date().toISOString())

    const targetDir = path.join(updateRoot, manifest.version)
    // 同名目录可能是上次升级的残留（含损坏文件），整体替换
    fs.rmSync(targetDir, { recursive: true, force: true })
    fs.renameSync(stagingRoot, targetDir)
    stagingDir = ''
    pruneOldVersions(updateRoot, manifest.version)
    return { updated: true, version: manifest.version, dir: targetDir }
  } catch (error) {
    if (stagingDir !== '') {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true })
      } catch {
        // 清理失败留给下次启动的清理流程，不影响本次启动
      }
    }
    const message = String(error?.message ?? error)
    write('WARN', 'client-update-failed', { message })
    return { updated: false, reason: message }
  }
}

module.exports = {
  compareVersions,
  isSafeRelativePath,
  validateManifest,
  resolveActiveDist,
  downloadClientUpdate,
}
