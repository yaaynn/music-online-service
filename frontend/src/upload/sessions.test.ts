// 上传会话持久化测试：保存/查找/清除、路径与分片边界校验、损坏数据兜底、条数上限
import { beforeEach, describe, expect, it } from 'vitest'
import {
  UPLOAD_SESSIONS_KEY,
  clearStoredUpload,
  findStoredUpload,
  saveStoredUpload,
} from './sessions'

// 每个用例前清空本地记录，避免用例之间互相污染
beforeEach(() => {
  localStorage.clear()
})

// 构造带固定修改时间的测试文件：指纹稳定，便于精确命中/不命中记录
function makeFile(name: string, size: number, lastModified: number): File {
  return new File([new Uint8Array(size)], name, { lastModified })
}

describe('上传会话持久化', () => {
  it('TestSaveFindClear', () => {
    const file = makeFile('x.bin', 10, 1000)
    saveStoredUpload(file, {
      uploadId: 'u1',
      path: 'music',
      filename: 'x.bin',
      chunkSize: 4,
      totalChunks: 3,
    })

    // 同一文件、同一目标目录可命中，字段原样保留
    const found = findStoredUpload(file, 'music')
    expect(found).not.toBeNull()
    expect(found?.uploadId).toBe('u1')
    expect(found?.totalChunks).toBe(3)

    // 清除后不再命中
    clearStoredUpload(file)
    expect(findStoredUpload(file, 'music')).toBeNull()
  })

  it('TestPathAndChunkBoundaryMismatch', () => {
    const file = makeFile('x.bin', 10, 1000)
    saveStoredUpload(file, {
      uploadId: 'u1',
      path: 'music',
      filename: 'x.bin',
      chunkSize: 4,
      totalChunks: 3,
    })

    // 目标目录不同：分片落在别处，不能复用
    expect(findStoredUpload(file, 'other')).toBeNull()
    // 分片边界不一致（分片总数与文件大小/分片大小计算不符）：不能复用
    saveStoredUpload(file, {
      uploadId: 'u1',
      path: 'music',
      filename: 'x.bin',
      chunkSize: 8,
      totalChunks: 3,
    })
    expect(findStoredUpload(file, 'music')).toBeNull()
    // 文件本身变化（大小不同即不同指纹）：同样不命中
    expect(findStoredUpload(makeFile('x.bin', 11, 1000), 'music')).toBeNull()
  })

  it('TestCorruptedStorageIgnored', () => {
    // 非 JSON：读取按空表处理，不抛异常
    localStorage.setItem(UPLOAD_SESSIONS_KEY, '{not json')
    const file = makeFile('x.bin', 10, 1000)
    expect(findStoredUpload(file, 'music')).toBeNull()
    // 非法结构（数组/字段类型错误）同样被过滤，保存新记录仍可正常工作
    localStorage.setItem(UPLOAD_SESSIONS_KEY, JSON.stringify({
      bad: { uploadId: 1, path: 'music' },
    }))
    saveStoredUpload(file, {
      uploadId: 'u2',
      path: 'music',
      filename: 'x.bin',
      chunkSize: 4,
      totalChunks: 3,
    })
    expect(findStoredUpload(file, 'music')?.uploadId).toBe('u2')
  })

  it('TestStoredUploadLimit', () => {
    // 保存超过上限的会话：只保留最近更新的 50 条，避免 localStorage 无限增长
    for (let i = 0; i < 60; i++) {
      saveStoredUpload(makeFile(`f${i}.bin`, 10, 1000 + i), {
        uploadId: `u${i}`,
        path: 'music',
        filename: `f${i}.bin`,
        chunkSize: 4,
        totalChunks: 3,
      })
    }
    const stored = JSON.parse(localStorage.getItem(UPLOAD_SESSIONS_KEY) ?? '{}') as Record<string, unknown>
    expect(Object.keys(stored)).toHaveLength(50)
  })
})
