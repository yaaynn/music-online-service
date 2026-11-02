// 分片上传 API：init（分配会话）→ chunk（逐块顺序写原始字节）→ complete（落位）三步编排；
// 支持断点续传：init 会话持久化在 localStorage，刷新/断网后重新选择同一文件，
// 先查 status 跳过服务端已收分片再继续上传；分片写入失败自动重试（幂等覆盖），
// 主动取消时清理服务端分片。目标已存在（409）时后端保留分片，UI 可凭会话仅重发 complete 改名重试。
import { api, ApiError } from './client'
import {
  clearStoredUpload,
  findStoredUpload,
  saveStoredUpload,
} from '../upload/sessions'

// 单个分片的目标大小：4MB（测试可注入更小的块大小以构造多块场景）
export const CHUNK_SIZE = 4 * 1024 * 1024

// 上传会话：init 成功后由后端分配 uploadId；path/filename 为目标目录与文件名
export interface UploadSession {
  uploadId: string
  path: string
  filename: string
}

// 服务端会话快照：已收分片下标（升序）与这些分片的字节总数，供续传时跳过已传部分
export interface UploadStatus {
  uploadId: string
  path: string
  filename: string
  totalChunks: number
  receivedChunks: number[]
  receivedBytes: number
}

// 上传流程可选参数：
//   - signal     用于主动取消（中止请求并清理服务端会话）；
//   - retries    分片失败后的额外重试次数（默认 2，仅网络异常与 5xx/408/429 重试）；
//   - retryDelayMs 首次重试等待毫秒数（默认 500，之后按 2 倍递增）。
export interface UploadFileOptions {
  signal?: AbortSignal
  retries?: number
  retryDelayMs?: number
}

// 上传流程错误：在 ApiError 基础上附带当前会话，供 UI 在 complete 阶段 409
// （目标已存在）时取得 uploadId 走改名重试；instanceof ApiError 依然成立，
// status/message 与后端返回保持一致
export class UploadSessionError extends ApiError {
  constructor(
    status: number,
    message: string,
    public readonly session: UploadSession, // 失败时已建立的上传会话（分片已保留）
  ) {
    super(status, message)
  }
}

// 主动取消上传的错误：与普通失败区分，UI 不把它计入失败汇总，也不弹冲突框
export class UploadCancelledError extends Error {
  constructor() {
    super('上传已取消')
    this.name = 'UploadCancelledError'
  }
}

// 初始化上传会话：告知目标目录、文件名与分片总数，返回含 uploadId 的会话；
// chunkSize 仅供测试注入小分片（默认 CHUNK_SIZE）
export async function initUpload(
  path: string,
  file: File,
  chunkSize: number = CHUNK_SIZE,
): Promise<UploadSession> {
  const { uploadId } = await api<{ uploadId: string }>('/api/upload/init', {
    method: 'POST',
    body: JSON.stringify({
      path,
      filename: file.name,
      totalChunks: Math.ceil(file.size / chunkSize),
    }),
  })
  return { uploadId, path, filename: file.name }
}

// 写入单个分片：body 为原始字节（Blob）。api() 仅对字符串 body 设 JSON Content-Type，
// Blob 原样发出，不会误带 JSON 头；重复写同一分片是幂等覆盖，可安全重试
export async function writeChunk(
  s: UploadSession,
  index: number,
  blob: Blob,
  signal?: AbortSignal,
): Promise<void> {
  await api<void>(`/api/upload/chunk?uploadId=${encodeURIComponent(s.uploadId)}&index=${index}`, {
    method: 'POST',
    body: blob,
    signal,
  })
}

// 完成上传：后端校验分片齐全后落位并返回最终路径；filename 未传时沿用会话原始文件名
export async function completeUpload(
  s: UploadSession,
  filename?: string,
  signal?: AbortSignal,
): Promise<void> {
  await api<void>('/api/upload/complete', {
    method: 'POST',
    body: JSON.stringify({
      uploadId: s.uploadId,
      path: s.path,
      filename: filename ?? s.filename,
    }),
    signal,
  })
}

// 查询服务端会话状态：返回已收分片，供续传跳过；未知/过期会话由后端返回 404
export async function queryUpload(uploadId: string, signal?: AbortSignal): Promise<UploadStatus> {
  return api<UploadStatus>(`/api/upload/status?uploadId=${encodeURIComponent(uploadId)}`, { signal })
}

// 取消上传：删除服务端会话的全部分片。取消后必须能执行完，因此不接 AbortSignal
export async function cancelUpload(uploadId: string): Promise<void> {
  await api<void>('/api/upload/cancel', {
    method: 'POST',
    body: JSON.stringify({ uploadId }),
  })
}

// 判断是否为主动取消（fetch 被 AbortController 中止时抛出 name=AbortError 的异常）
function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError'
}

// 信号已中止时立即抛出 AbortError，避免继续发起新请求
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('上传已取消', 'AbortError')
}

// 可被取消的等待：用于重试退避；取消时立刻结束等待并抛出 AbortError
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('上传已取消', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('上传已取消', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// 判断错误是否值得重试：4xx（除 408/429）是确定性失败，重试不会改变结果；
// 网络异常（非 ApiError）与 5xx/408/429 视为暂时性失败
function isRetryable(e: unknown): boolean {
  if (e instanceof ApiError) {
    return e.status >= 500 || e.status === 408 || e.status === 429
  }
  return true
}

// 带退避重试地执行一次分片写入：分片写入幂等，失败重发不会污染数据
async function withRetry<T>(
  fn: () => Promise<T>,
  retries: number,
  retryDelayMs: number,
  signal?: AbortSignal,
): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (e) {
      // 主动取消不重试；确定性 4xx 或重试次数用尽则原样上抛
      if (isAbortError(e) || !isRetryable(e) || attempt >= retries) throw e
      attempt++
      await sleep(retryDelayMs * 2 ** (attempt - 1), signal)
    }
  }
}

// 编排完整上传：优先续传（status 跳过已收分片），否则 init → 逐块写 → complete；
// 每写完一块回调 onProgress(sent, total)，续传时进度从已传字节起算；
// 任一失败原样上抛（init 之后的 ApiError 附带会话，409 由 UI 捕获走改名重试）；
// 主动取消会清理服务端分片与本地记录，并抛出 UploadCancelledError。
// chunkSize 仅供测试注入小分片（默认 CHUNK_SIZE）
export async function uploadFile(
  path: string,
  file: File,
  onProgress?: (sent: number, total: number) => void,
  chunkSize: number = CHUNK_SIZE,
  options: UploadFileOptions = {},
): Promise<UploadSession> {
  const { signal, retries = 2, retryDelayMs = 500 } = options
  const totalChunks = Math.ceil(file.size / chunkSize)
  let session: UploadSession | null = null

  try {
    throwIfAborted(signal)

    // 1. 查找本地会话：只有分片大小一致才可复用，否则分片边界不同、已传数据无法拼接
    let resumeStatus: UploadStatus | null = null
    const stored = findStoredUpload(file, path)
    if (stored !== null) {
      if (stored.chunkSize !== chunkSize) {
        // 版本升级调整了分片大小：旧分片边界不可复用，丢弃记录重新开始
        clearStoredUpload(file)
      } else {
        try {
          const status = await queryUpload(stored.uploadId, signal)
          // 服务端记录必须与当前目标/文件名/分片数完全一致，才允许跳过已传分片
          if (
            status.path === path &&
            status.filename === file.name &&
            status.totalChunks === totalChunks
          ) {
            resumeStatus = status
          } else {
            clearStoredUpload(file)
          }
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) {
            // 服务端会话已过期、已取消或服务已重启清理：本地记录失效，重新 init
            clearStoredUpload(file)
          } else {
            throw e
          }
        }
      }
    }

    // 2. 无可复用会话则新建
    if (resumeStatus === null) {
      session = await initUpload(path, file, chunkSize)
    } else {
      session = { uploadId: resumeStatus.uploadId, path, filename: file.name }
    }

    // 3. 立即持久化：init 成功后即使页面刷新，重新选择同一文件也能续传
    saveStoredUpload(file, {
      uploadId: session.uploadId,
      path: session.path,
      filename: session.filename,
      chunkSize,
      totalChunks,
    })

    // 4. 续传时从服务端已收分片起算：跳过这些块，进度也从已收字节开始
    const received = new Set<number>(
      resumeStatus === null
        ? []
        : resumeStatus.receivedChunks.filter((i) => i >= 0 && i < totalChunks),
    )
    let sent = resumeStatus === null ? 0 : Math.min(resumeStatus.receivedBytes, file.size)
    if (sent > 0) onProgress?.(sent, file.size)

    // 5. 按下标顺序补传缺失分片，末块可能不足 chunkSize
    for (let i = 0; i < totalChunks; i++) {
      if (received.has(i)) continue
      throwIfAborted(signal)
      const blob = file.slice(i * chunkSize, Math.min((i + 1) * chunkSize, file.size))
      await withRetry(() => writeChunk(session!, i, blob, signal), retries, retryDelayMs, signal)
      sent += blob.size
      onProgress?.(sent, file.size)
    }
    await completeUpload(session, undefined, signal)
  } catch (e) {
    // 主动取消：尽力清理服务端分片，清除本地记录，并以专用错误通知 UI
    if (isAbortError(e)) {
      if (session !== null) {
        try {
          await cancelUpload(session.uploadId)
        } catch {
          // 取消清理尽力而为：即使服务端删除失败，本地记录仍会清除，用户可重新上传
        }
      }
      clearStoredUpload(file)
      throw new UploadCancelledError()
    }
    // init 之后的 HTTP 失败附带会话（409 改名重试需要 uploadId，且分片已保留）
    if (e instanceof ApiError && session !== null) {
      throw new UploadSessionError(e.status, e.message, session)
    }
    throw e
  }

  // 成功落位后才清除续传记录；失败/取消均保留或显式清除（取消已在 catch 清除）
  clearStoredUpload(file)
  return session
}
