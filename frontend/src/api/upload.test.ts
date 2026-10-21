// 分片上传 API 测试：init→chunk→complete 的请求序列与 body 契约（handler 收集真实请求断言）、
// 进度回调（末次 (总字节, 总字节)）、失败传播（chunk 失败抛 ApiError 且不再发后续请求）
import { describe, expect, it } from 'vitest'
import { http, HttpResponse } from 'msw'
import { uploadFile } from './upload'
import { ApiError } from './client'
import { server } from '../test/msw-handlers'

// 收集上传三接口的全部请求（body 已解析），供各用例断言请求序列与内容：
// - inits/completes：JSON body
// - chunks：URL query 的 uploadId/index 语义值 + 原始字节 + Content-Type
function trackUploadRequests() {
  const inits: unknown[] = []
  const chunks: { uploadId: string; index: string; bytes: number[]; contentType: string | null }[] = []
  const completes: unknown[] = []
  server.use(
    http.post('*/api/upload/init', async ({ request }) => {
      inits.push(await request.json())
      return HttpResponse.json({ uploadId: 'test-upload-id' })
    }),
    http.post('*/api/upload/chunk', async ({ request }) => {
      const url = new URL(request.url)
      chunks.push({
        uploadId: url.searchParams.get('uploadId') ?? '',
        index: url.searchParams.get('index') ?? '',
        bytes: Array.from(new Uint8Array(await request.arrayBuffer())),
        contentType: request.headers.get('Content-Type'),
      })
      return HttpResponse.json({})
    }),
    http.post('*/api/upload/complete', async ({ request }) => {
      completes.push(await request.json())
      return HttpResponse.json({ path: 'a/x.bin' })
    }),
  )
  return { inits, chunks, completes }
}

describe('分片上传', () => {
  it('TestUploadFlow', async () => {
    const { inits, chunks, completes } = trackUploadRequests()
    // 10 字节文件、块大小 4 → 应切成 3 块（4/4/2 字节）
    const file = new File([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])], 'x.bin')
    await uploadFile('a', file, undefined, 4)
    // init body：目标目录、文件名、分片总数
    expect(inits).toEqual([{ path: 'a', filename: 'x.bin', totalChunks: 3 }])
    // 3 个 chunk：同一 uploadId、下标 0/1/2、body 为对应切片的原始字节
    expect(chunks.map((c) => c.uploadId)).toEqual(['test-upload-id', 'test-upload-id', 'test-upload-id'])
    expect(chunks.map((c) => c.index)).toEqual(['0', '1', '2'])
    expect(chunks.map((c) => c.bytes)).toEqual([[1, 2, 3, 4], [5, 6, 7, 8], [9, 10]])
    // chunk 为原始字节体：不得带 JSON Content-Type 头（api() 仅对字符串 body 设 JSON 头）
    for (const c of chunks) {
      expect(c.contentType).not.toBe('application/json')
    }
    // complete body：会话标识 + 目标位置 + 原始文件名
    expect(completes).toEqual([{ uploadId: 'test-upload-id', path: 'a', filename: 'x.bin' }])
  })

  it('TestUploadProgress', async () => {
    trackUploadRequests()
    const file = new File([new Uint8Array(10)], 'x.bin')
    const calls: [number, number][] = []
    await uploadFile('a', file, (sent, total) => calls.push([sent, total]), 4)
    // 进度至少回调一次，且末次为全量完成 (10, 10)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[calls.length - 1]).toEqual([10, 10])
  })

  it('TestUploadChunkFail', async () => {
    const { completes } = trackUploadRequests()
    // 分片写入 404：后端会话不存在；覆盖 handler 自行收集收到的分片
    // （MSW 后注册的同端点 handler 生效，trackUploadRequests 里的 chunk 收集器不再触发）
    const failedChunks: string[] = []
    server.use(
      http.post('*/api/upload/chunk', async ({ request }) => {
        failedChunks.push(new URL(request.url).searchParams.get('index') ?? '')
        return HttpResponse.json({ error: '上传会话不存在' }, { status: 404 })
      }),
    )
    const file = new File([new Uint8Array(10)], 'x.bin')
    // 失败以 ApiError 上抛（status/message 为后端返回）
    const err = await uploadFile('a', file, undefined, 4).then(
      () => { throw new Error('应当抛错') },
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(404)
    expect((err as ApiError).message).toBe('上传会话不存在')
    // 只发了首块即中止：不再发后续块与 complete
    expect(failedChunks).toEqual(['0'])
    expect(completes).toHaveLength(0)
  })
})
