// 分片上传 API：init（分配会话）→ chunk（逐块顺序写原始字节）→ complete（落位）三步编排；
// 目标已存在（409）时后端保留分片，UI 可凭会话仅重发 complete 实现改名重试
import { api, ApiError } from './client'

// 单个分片的目标大小：4MB（测试可注入更小的块大小以构造多块场景）
export const CHUNK_SIZE = 4 * 1024 * 1024

// 上传会话：init 成功后由后端分配 uploadId；path/filename 为目标目录与文件名
export interface UploadSession {
  uploadId: string
  path: string
  filename: string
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
// Blob 原样发出，不会误带 JSON 头
export async function writeChunk(s: UploadSession, index: number, blob: Blob): Promise<void> {
  await api<void>(`/api/upload/chunk?uploadId=${encodeURIComponent(s.uploadId)}&index=${index}`, {
    method: 'POST',
    body: blob,
  })
}

// 完成上传：后端校验分片齐全后落位并返回最终路径；filename 未传时沿用会话原始文件名
export async function completeUpload(s: UploadSession, filename?: string): Promise<void> {
  await api<void>('/api/upload/complete', {
    method: 'POST',
    body: JSON.stringify({
      uploadId: s.uploadId,
      path: s.path,
      filename: filename ?? s.filename,
    }),
  })
}

// 编排完整上传：init → 逐块顺序写 → complete，每写完一块回调 onProgress(sent, total)；
// 任一步失败原样上抛（init 之后的 ApiError 附带会话，409 由 UI 捕获走改名重试）；
// chunkSize 仅供测试注入小分片（默认 CHUNK_SIZE）
export async function uploadFile(
  path: string,
  file: File,
  onProgress?: (sent: number, total: number) => void,
  chunkSize: number = CHUNK_SIZE,
): Promise<UploadSession> {
  const s = await initUpload(path, file, chunkSize)
  let sent = 0 // 已发送字节数（进度回调使用）
  try {
    // 按下标顺序切分并写入：末块可能不足 chunkSize
    for (let i = 0; i < Math.ceil(file.size / chunkSize); i++) {
      const blob = file.slice(i * chunkSize, Math.min((i + 1) * chunkSize, file.size))
      await writeChunk(s, i, blob)
      sent += blob.size
      onProgress?.(sent, file.size)
    }
    await completeUpload(s)
  } catch (e) {
    // init 之后的失败：把会话附到错误上再上抛（改名重试需要 uploadId，且分片已保留）
    if (e instanceof ApiError) throw new UploadSessionError(e.status, e.message, s)
    throw e
  }
  return s
}
