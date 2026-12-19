// APE（Monkey's Audio）前端解码：浏览器原生 <audio> 不支持 APE，
// 这里带 Cookie 拉取文件流后经 Web Worker 中的 WASM 解码器解码为 PCM，
// 再封装成 16-bit WAV Blob URL 交给现有 <audio> 播放，复用进度、跳转、音量与均衡器。
import decodeApe from '@audio/decode-ape'
import { streamUrl } from '../api/media'

// 拉取 APE 文件失败：保留 HTTP 状态码，供调用方区分 404 文件缺失与其他错误
export class ApeFetchError extends Error {
  constructor(public status: number) {
    super(status > 0 ? `APE 文件请求失败（${status}）` : 'APE 文件请求失败')
    this.name = 'ApeFetchError'
  }
}

// 解码失败：网络与文件正常但 WASM 解码器无法处理该文件
export class ApeDecodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ApeDecodeError'
  }
}

// 解码得到的 PCM 数据：各声道 Float32 样本与采样率
export interface DecodedApePcm {
  channelData: Float32Array[]
  sampleRate: number
}

// Worker 回传消息：成功携带可转移的声道缓冲区，失败携带错误文案
type ApeWorkerReply =
  | { ok: true; channels: ArrayBuffer[]; sampleRate: number }
  | { ok: false; message: string }

// 判断是否为取消导致的异常：取消属于正常流程，不应触发错误提示
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

// 构造标准 AbortError，供主动取消时统一 reject
function createAbortError(): Error {
  const error = new Error('APE 解码已取消')
  error.name = 'AbortError'
  return error
}

// 在 Worker 中解码；运行环境没有 Worker（如测试环境）时回退到主线程直接解码
function decodeInWorker(buffer: ArrayBuffer, signal?: AbortSignal): Promise<DecodedApePcm> {
  if (typeof Worker === 'undefined') {
    return decodeApe(new Uint8Array(buffer))
  }
  return new Promise<DecodedApePcm>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError())
      return
    }
    // 每个解码任务使用独立 Worker，结束后立即终止，避免内存长期占用
    const worker = new Worker(new URL('./apeWorker.ts', import.meta.url), { type: 'module' })

    // 统一收尾：移除监听、终止 Worker，避免取消后仍回调
    const cleanup = () => {
      worker.onmessage = null
      worker.onerror = null
      signal?.removeEventListener('abort', handleAbort)
      worker.terminate()
    }

    // 外部取消：终止 Worker 并 reject AbortError
    const handleAbort = () => {
      cleanup()
      reject(createAbortError())
    }
    signal?.addEventListener('abort', handleAbort, { once: true })

    worker.onmessage = (event: MessageEvent<ApeWorkerReply>) => {
      const reply = event.data
      cleanup()
      if (!reply.ok) {
        reject(new ApeDecodeError(reply.message))
        return
      }
      resolve({
        channelData: reply.channels.map((channel) => new Float32Array(channel)),
        sampleRate: reply.sampleRate,
      })
    }

    worker.onerror = () => {
      cleanup()
      reject(new ApeDecodeError('APE 解码线程异常'))
    }

    // 转移文件缓冲区所有权，避免大文件跨线程复制
    worker.postMessage(buffer, [buffer])
  })
}

// 把 ASCII 标记写入 WAV 头指定偏移
function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}

// 把 PCM 浮点样本封装为 16-bit 立体声/单声道 WAV Blob：
// 浏览器 <audio> 可直接播放，整首解码结果以 Blob URL 形式提供
export function buildWavBlob(channelData: Float32Array[], sampleRate: number): Blob {
  const channelCount = channelData.length
  const frameCount = channelCount > 0 ? channelData[0].length : 0
  const bytesPerSample = 2
  const blockAlign = channelCount * bytesPerSample
  const dataSize = frameCount * blockAlign
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  // RIFF/WAVE 头：PCM 格式（1），16-bit 小端样本
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channelCount, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  // 样本按帧交织写入：浮点 [-1,1] 映射到 16-bit 有符号整数
  let offset = 44
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let channel = 0; channel < channelCount; channel += 1) {
      const sample = Math.max(-1, Math.min(1, channelData[channel][frame]))
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
      offset += bytesPerSample
    }
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

// 拉取并解码 APE 文件，返回可直接赋给 <audio src> 的 Blob URL。
// 调用方负责在切歌/停止时通过 AbortSignal 取消并调用 URL.revokeObjectURL 释放。
export async function decodeApeToWavUrl(path: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw createAbortError()

  let response: Response
  try {
    response = await fetch(streamUrl(path), { signal, credentials: 'same-origin' })
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new ApeFetchError(0)
  }
  if (!response.ok) throw new ApeFetchError(response.status)

  let buffer: ArrayBuffer
  try {
    buffer = await response.arrayBuffer()
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new ApeFetchError(response.status)
  }
  if (signal?.aborted) throw createAbortError()

  let pcm: DecodedApePcm
  try {
    pcm = await decodeInWorker(buffer, signal)
  } catch (error) {
    if (isAbortError(error)) throw error
    if (error instanceof ApeDecodeError) throw error
    throw new ApeDecodeError(error instanceof Error ? error.message : 'APE 解码失败')
  }
  if (signal?.aborted) throw createAbortError()

  const blob = buildWavBlob(pcm.channelData, pcm.sampleRate)
  return URL.createObjectURL(blob)
}
