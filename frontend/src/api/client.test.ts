// api() 请求客户端行为测试：错误体解析、401 自动刷新并重放、并发单飞、401 事件广播
import { describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { api, ApiError, ensureAuthorized, errorMessage, UNAUTHORIZED_EVENT } from './client'
import { server } from '../test/msw-handlers'

describe('api() 请求客户端', () => {
  it('TestApiParsesErrorBody', async () => {
    // 覆盖默认 handler：刷新也失败，只验证最终 401 的错误体解析
    server.use(
      http.post('*/api/auth/refresh', () =>
        HttpResponse.json({ error: '登录已过期' }, { status: 401 })),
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

  it('TestApiRefreshesAndRetriesOn401', async () => {
    // 首次请求返回 401，刷新成功后重放应拿到 200
    let demoCalls = 0
    server.use(
      http.get('*/api/demo', () => {
        demoCalls += 1
        return demoCalls === 1
          ? HttpResponse.json({ error: '未登录' }, { status: 401 })
          : HttpResponse.json({ ok: true })
      }),
    )

    await expect(api<{ ok: boolean }>('/api/demo')).resolves.toEqual({ ok: true })
    // 401 后必须重放一次并成功，总调用次数为 2
    expect(demoCalls).toBe(2)
  })

  it('TestApiRefreshSingleFlight', async () => {
    // 两个并发请求同时 401：刷新请求只应发出一次，二者共用同一刷新结果
    let refreshCalls = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const counts = new Map<string, number>()
    // 每个路径首次返回 401，重放时返回 200
    const handlerFor = (key: string) => () => {
      const n = (counts.get(key) ?? 0) + 1
      counts.set(key, n)
      return n === 1
        ? HttpResponse.json({ error: '未登录' }, { status: 401 })
        : HttpResponse.json({ ok: key })
    }
    server.use(
      http.post('*/api/auth/refresh', async () => {
        refreshCalls += 1
        await gate
        return HttpResponse.json({ username: 'alice' })
      }),
      http.get('*/api/a', handlerFor('a')),
      http.get('*/api/b', handlerFor('b')),
    )

    const first = api<{ ok: string }>('/api/a')
    const second = api<{ ok: string }>('/api/b')
    // 等到第一个刷新请求进入挂起状态：此时单飞机制应已生效
    while (refreshCalls === 0) {
      await new Promise((resolve) => { setTimeout(resolve, 0) })
    }
    expect(refreshCalls).toBe(1)
    release()
    await expect(Promise.all([first, second])).resolves.toEqual([{ ok: 'a' }, { ok: 'b' }])
    // 放行后也不应再发起第二次刷新
    expect(refreshCalls).toBe(1)
  })

  it('TestApiBroadcasts401WhenRefreshFails', async () => {
    // 刷新失败时：只广播一次 401，让 AuthContext 清除登录态
    server.use(
      http.post('*/api/auth/refresh', () =>
        HttpResponse.json({ error: '登录已过期' }, { status: 401 })),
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
