// 去重扫描接口测试：NDJSON 跨块解析、进度回调、结果返回、error 事件与 HTTP 错误映射
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './client'
import { ScanStreamError, isScanAborted, scanDuplicates } from './dedupe'
import type { DedupeScanResult } from './dedupe'

// 把若干行拼成 NDJSON 并按固定字节数切块，模拟网络分块（行边界必然被切开）
function ndjsonResponse(lines: string[], chunkSize = 7): Response {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize))
      }
      controller.close()
    },
  })
  return new Response(body, { status: 200 })
}

// 扫描结果样例（字段与后端 json tag 一致）
const scanResult: DedupeScanResult = {
  groups: [
    {
      hash: 'a'.repeat(64),
      size: 1024,
      files: [
        {
          path: 'a/1.mp3',
          name: '1.mp3',
          size: 1024,
          modTime: '2026-01-01T00:00:00Z',
          readOnly: false,
          media: null,
          hash: 'a'.repeat(64),
        },
      ],
    },
  ],
  summary: {
    groupCount: 1,
    duplicateFiles: 0,
    reclaimableBytes: 0,
    scannedFiles: 1,
    hashedFiles: 1,
    elapsedMs: 12,
  },
  errors: [],
}

// 每个用例后还原 fetch，避免桩影响其他测试
afterEach(() => {
  vi.restoreAllMocks()
})

describe('scanDuplicates()', () => {
  it('TestParsesChunkedNdjson', async () => {
    // 进度事件与 done 事件被切块传输：应逐行解析、按顺序回调进度并返回 done 的结果
    const lines = [
      JSON.stringify({ type: 'progress', phase: 'walking', scanned: 3 }),
      JSON.stringify({ type: 'progress', phase: 'hashing', total: 2, hashed: 1, current: 'a/1.mp3' }),
      JSON.stringify({ type: 'done', result: scanResult }),
    ]
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ndjsonResponse(lines))

    const progress: string[] = []
    const result = await scanDuplicates(
      { path: 'a b', includeLibraries: true, minSize: 1024 },
      { onProgress: (p) => progress.push(`${p.phase}:${p.scanned}/${p.hashed}/${p.total}`) },
    )

    expect(result).toEqual(scanResult)
    expect(progress).toEqual(['walking:3/0/0', 'hashing:0/1/2'])
    // 查询参数必须正确编码（URLSearchParams 会把空格编码为 +），并携带范围与最小大小
    const url = String(fetchSpy.mock.calls[0][0])
    expect(url.startsWith('/api/tools/dedupe/scan?')).toBe(true)
    const query = new URL(url, 'http://localhost').searchParams
    expect(query.get('path')).toBe('a b')
    expect(query.get('libraries')).toBe('1')
    expect(query.get('minSize')).toBe('1024')
  })

  it('TestErrorEventBecomesScanStreamError', async () => {
    // 流内 error 事件（HTTP 已为 200）应转成 ScanStreamError，并保留后端中文消息
    const lines = [
      JSON.stringify({ type: 'progress', phase: 'walking', scanned: 0 }),
      JSON.stringify({ type: 'error', message: '无法读取目录' }),
    ]
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(ndjsonResponse(lines))

    const err: unknown = await scanDuplicates().then(
      () => { throw new Error('应当抛出 ScanStreamError，却成功返回了') },
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ScanStreamError)
    expect((err as Error).message).toBe('无法读取目录')
  })

  it('TestHttpErrorUsesBackendMessage', async () => {
    // 非 2xx：解析后端 {"error":...} 中文消息，状态码保留在 ApiError 上
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: '扫描目录不存在' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    ))

    const err: unknown = await scanDuplicates({ path: 'nope' }).then(
      () => { throw new Error('应当抛出 ApiError，却成功返回了') },
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(400)
    expect((err as ApiError).message).toBe('扫描目录不存在')
  })

  it('TestIsScanAborted', async () => {
    // 主动取消以 AbortError 体现；其他异常（网络失败）不应被误判为取消
    expect(isScanAborted(new DOMException('aborted', 'AbortError'))).toBe(true)
    expect(isScanAborted(new TypeError('Failed to fetch'))).toBe(false)
    expect(isScanAborted(null)).toBe(false)
  })
})
