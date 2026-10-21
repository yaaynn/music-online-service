// api() 请求客户端行为测试：错误体解析、Bearer 认证头、401 事件广播
import { describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { api, ApiError, ensureAuthorized, errorMessage, getToken, setToken, UNAUTHORIZED_EVENT } from './client'
import { server } from '../test/msw-handlers'

describe('api() 请求客户端', () => {
  it('TestApiParsesErrorBody', async () => {
    // 覆盖默认 handler：返回 401 与后端中文错误体
    server.use(
      http.get('*/api/demo', () =>
        HttpResponse.json({ error: '未登录' }, { status: 401 })),
    )
    // 捕获 api() 抛出的错误再做属性断言；若 api() 意外成功则此处直接失败
    const err: unknown = await api('/api/demo').then(
      () => {
        throw new Error('应当抛出 ApiError，却成功返回了')
      },
      (e: unknown) => e,
    )
    // 错误必须是 ApiError，且携带状态码 401 与后端中文消息
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(401)
    expect((err as ApiError).message).toBe('未登录')
  })

  it('TestApiSendsBearer', async () => {
    // 预置会话令牌到 sessionStorage
    setToken('test-token')
    expect(getToken()).toBe('test-token')
    // 在 handler 中捕获请求头供断言
    let authorization: string | null = null
    server.use(
      http.get('*/api/demo', ({ request }) => {
        authorization = request.headers.get('Authorization')
        return HttpResponse.json({ ok: true })
      }),
    )
    await api('/api/demo')
    // 有令牌时必须附带 Authorization: Bearer 头
    expect(authorization).toBe('Bearer test-token')
  })

  it('TestApiBroadcasts401', async () => {
    server.use(
      http.get('*/api/demo', () =>
        HttpResponse.json({ error: '未登录' }, { status: 401 })),
    )
    // 监听 window 上的 401 广播事件
    const listener = vi.fn()
    window.addEventListener(UNAUTHORIZED_EVENT, listener)
    try {
      // 忽略预期中的 401 错误，只关注事件广播
      await api('/api/demo').catch(() => undefined)
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener(UNAUTHORIZED_EVENT, listener)
    }
  })
})

// 会话兜底（下载/媒体流等不经过 api() 的入口）与错误文案归一化
describe('ensureAuthorized() 与 errorMessage()', () => {
  it('TestEnsureAuthorizedBroadcasts401', async () => {
    // me 返回 401：ensureAuthorized 不向调用方抛错，但 401 广播必须照常触发
    server.use(
      http.get('*/api/auth/me', () =>
        HttpResponse.json({ error: '未登录' }, { status: 401 })),
    )
    const listener = vi.fn()
    window.addEventListener(UNAUTHORIZED_EVENT, listener)
    try {
      await expect(ensureAuthorized()).resolves.toBeUndefined()
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener(UNAUTHORIZED_EVENT, listener)
    }
  })

  it('TestEnsureAuthorizedSwallowsNetworkError', async () => {
    // 断网：fetch 直接拒绝，ensureAuthorized 必须静默吞掉，不影响下载/播放主流程
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError('Failed to fetch'))
    try {
      await expect(ensureAuthorized()).resolves.toBeUndefined()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('TestErrorMessage', () => {
    // ApiError 保留后端中文消息；其余异常一律归一为统一的中文网络提示
    expect(errorMessage(new ApiError(500, '后端消息'))).toBe('后端消息')
    expect(errorMessage(new TypeError('Failed to fetch'))).toBe('网络异常，请稍后重试')
    expect(errorMessage('未知错误')).toBe('网络异常，请稍后重试')
  })
})
