// 上传会话本地持久化：以文件指纹（名称 + 大小 + 最后修改时间）为键，
// 把 uploadId 与分片参数保存在 localStorage，刷新/断网后可凭重新选择的同一文件续传。
// 只保存元信息，不保存文件内容：大文件放进 IndexedDB 会长期占用大量浏览器配额。

// localStorage 键名：所有未完成上传会话的映射表
export const UPLOAD_SESSIONS_KEY = 'mos:upload-sessions'

// 本地保留的最大会话条数：超出时按最近更新时间截断，避免 localStorage 无限增长
const MAX_STORED_UPLOADS = 50

// 本地保存的上传会话记录
export interface StoredUpload {
  uploadId: string
  path: string
  filename: string
  chunkSize: number
  totalChunks: number
  updatedAt: number
}

// 保存会话时由调用方提供的字段（updatedAt 由本模块写入）
export interface StoredUploadInput {
  uploadId: string
  path: string
  filename: string
  chunkSize: number
  totalChunks: number
}

// 文件指纹：名称、大小、最后修改时间共同标识一份本地文件。
// 这是弱标识，不做内容哈希；同指纹的另一份文件会被当作同一文件续传。
export function fileFingerprint(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`
}

// 校验从 localStorage 读回的单项记录形态：损坏或旧格式记录一律丢弃
function isStoredUpload(value: unknown): value is StoredUpload {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.uploadId === 'string' &&
    typeof v.path === 'string' &&
    typeof v.filename === 'string' &&
    typeof v.chunkSize === 'number' && v.chunkSize > 0 &&
    typeof v.totalChunks === 'number' && v.totalChunks > 0 &&
    typeof v.updatedAt === 'number'
  )
}

// 读取全部会话：localStorage 不可用（隐私模式/配额）或内容损坏时按空表处理，
// 不能因为无法续传而阻断当前正常上传
function readAll(): Record<string, StoredUpload> {
  try {
    const raw = localStorage.getItem(UPLOAD_SESSIONS_KEY)
    if (raw === null) return {}
    const data: unknown = JSON.parse(raw)
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return {}
    const result: Record<string, StoredUpload> = {}
    for (const [key, value] of Object.entries(data)) {
      if (isStoredUpload(value)) result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

// 写回全部会话：写入失败只意味着无法跨刷新续传，不影响正在进行的上传
function writeAll(sessions: Record<string, StoredUpload>): void {
  try {
    localStorage.setItem(UPLOAD_SESSIONS_KEY, JSON.stringify(sessions))
  } catch {
    // 忽略写入失败（配额/隐私模式）
  }
}

// 保存/更新一个上传会话：按文件指纹覆盖旧记录，并按最近更新时间裁剪条数上限
export function saveStoredUpload(file: File, input: StoredUploadInput): void {
  const all = readAll()
  all[fileFingerprint(file)] = { ...input, updatedAt: Date.now() }

  const keys = Object.keys(all)
  if (keys.length > MAX_STORED_UPLOADS) {
    // 更新时间越新的记录越可能仍可续传，优先保留
    keys.sort((a, b) => all[b].updatedAt - all[a].updatedAt)
    for (const key of keys.slice(MAX_STORED_UPLOADS)) {
      delete all[key]
    }
  }
  writeAll(all)
}

// 查找可复用的会话：指纹、目标目录、文件名一致，且分片总数与当前分片大小吻合。
// 分片边界不一致（如版本升级调整 CHUNK_SIZE）时旧分片无法对应，返回 null 表示重新开始。
export function findStoredUpload(file: File, path: string): StoredUpload | null {
  const record = readAll()[fileFingerprint(file)]
  if (record === undefined) return null
  if (record.path !== path || record.filename !== file.name) return null
  if (record.totalChunks !== Math.ceil(file.size / record.chunkSize)) return null
  return record
}

// 清除指定文件的会话记录（上传成功、主动取消或服务端会话已失效时调用）
export function clearStoredUpload(file: File): void {
  const all = readAll()
  const key = fileFingerprint(file)
  if (!(key in all)) return
  delete all[key]
  writeAll(all)
}
