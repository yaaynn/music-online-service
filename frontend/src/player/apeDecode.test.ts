// APE 解码模块测试：WAV 封装格式、拉取与解码成功/失败分支、取消行为
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import decodeApe from '@audio/decode-ape'
import { server } from '../test/msw-handlers'
import {
  ApeDecodeError,
  ApeFetchError,
  buildWavBlob,
  decodeApeToWavUrl,
  isAbortError,
} from './apeDecode'

// 解码器在测试中统一 mock：避免 jsdom 内实例化 WASM
vi.mock('@audio/decode-ape', () => ({ default: vi.fn() }))
const decodeMock = vi.mocked(decodeApe)

describe('APE 解码', () => {
  beforeEach(() => {
    // jsdom 没有 Worker：回退到主线程解码分支（即被 mock 的 decodeApe）
    vi.stubGlobal('Worker', undefined)
    // jsdom 未实现 createObjectURL：提供固定返回值的桩
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:ape-test'),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    decodeMock.mockReset()
    Reflect.deleteProperty(URL, 'createObjectURL')
  })

  it('TestBuildWavBlobHeaderAndSamples', async () => {
    // 双声道 3 帧：验证 RIFF/WAVE 头字段与帧交织的 16-bit 样本
    const left = new Float32Array([0, 0.5, -0.5])
    const right = new Float32Array([0, -0.5, 0.5])
    const blob = buildWavBlob([left, right], 44100)
    expect(blob.type).toBe('audio/wav')
    const buffer = await blob.arrayBuffer()
    // 44 字节头 + 3 帧 * 2 声道 * 2 字节
    expect(buffer.byteLength).toBe(56)
    const view = new DataView(buffer)
    const ascii = (offset: number, len: number) =>
      String.fromCharCode(...new Uint8Array(buffer, offset, len))
    expect(ascii(0, 4)).toBe('RIFF')
    expect(ascii(8, 4)).toBe('WAVE')
    expect(view.getUint16(22, true)).toBe(2)
    expect(view.getUint32(24, true)).toBe(44100)
    expect(view.getUint32(40, true)).toBe(12)
    // 第一帧左右声道均为 0，第二帧左 +0.5、右 -0.5
    expect(view.getInt16(44, true)).toBe(0)
    expect(view.getInt16(46, true)).toBe(0)
    expect(view.getInt16(48, true)).toBeGreaterThan(16000)
    expect(view.getInt16(50, true)).toBeLessThan(-16000)
  })

  it('TestDecodeApeToWavUrlSuccess', async () => {
    decodeMock.mockResolvedValue({
      channelData: [new Float32Array([0, 1])],
      sampleRate: 8000,
    })
    const url = await decodeApeToWavUrl('专辑/歌曲.ape')
    expect(url).toBe('blob:ape-test')
    expect(decodeMock).toHaveBeenCalledTimes(1)
  })

  it('TestFetch404ThrowsFetchError', async () => {
    server.use(http.get('*/api/media/stream', () => new HttpResponse(null, { status: 404 })))
    await expect(decodeApeToWavUrl('missing.ape')).rejects.toMatchObject({
      name: 'ApeFetchError',
      status: 404,
    })
  })

  it('TestDecodeFailureThrowsDecodeError', async () => {
    decodeMock.mockRejectedValue(new Error('unsupported header'))
    await expect(decodeApeToWavUrl('bad.ape')).rejects.toBeInstanceOf(ApeDecodeError)
  })

  it('TestAbortedSignalRejectsWithAbortError', async () => {
    const controller = new AbortController()
    controller.abort()
    const error = await decodeApeToWavUrl('a.ape', controller.signal).catch((err: unknown) => err)
    expect(isAbortError(error)).toBe(true)
    expect(decodeMock).not.toHaveBeenCalled()
  })

  it('TestFetchErrorClassIsExported', () => {
    // 保证调用方可按状态码判断 404
    expect(new ApeFetchError(404).status).toBe(404)
  })
})
