// 通用变更信号测试：本页广播的合并、skipLocal 只写跨标签页信标、
// storage 键过滤与 clear 处理、聚焦补刷的 30 秒节流、卸载时取消排队刷新
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChangeSignal } from './changeSignal'

// 测试用信号：键名与事件名独立，避免与其他模块的信标串扰
const signal = createChangeSignal('mos:test-changed-at', 'test-changed')

// 事件合并窗口（与实现保持一致）：断言「未触发」时需等过该窗口
const AFTER_DEBOUNCE_MS = 400

// 构造订阅探针：返回 handler 与卸载函数
function setup(opts?: { refreshOnFocus?: boolean; ignoreLocal?: boolean }) {
  const handler = vi.fn()
  const view = renderHook(() => signal.useChanged(handler, opts))
  return { handler, unmount: view.unmount }
}

describe('通用变更信号', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('TestNotifyDebouncedAndWritesBeacon', async () => {
    const { handler } = setup()
    // 连续两次广播（如批量操作）应合并为一次刷新
    act(() => { signal.notify() })
    act(() => { signal.notify() })
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    // 跨标签页信标同步写入，其他标签页凭 storage 事件感知
    expect(localStorage.getItem('mos:test-changed-at')).not.toBeNull()
  })

  it('TestSkipLocalWritesBeaconOnly', async () => {
    const { handler } = setup()
    // 调用方已就地刷新：只写信标，不派发本页事件
    act(() => { signal.notify({ skipLocal: true }) })
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEBOUNCE_MS))
    expect(handler).not.toHaveBeenCalled()
    expect(localStorage.getItem('mos:test-changed-at')).not.toBeNull()
  })

  it('TestStorageEvents', async () => {
    const { handler } = setup()
    // 其他 key 的变更与本信号无关：等待合并窗口后仍不应触发
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'other-key' }))
    })
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEBOUNCE_MS))
    expect(handler).not.toHaveBeenCalled()
    // 信标键命中：视为数据变更
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:test-changed-at' }))
    })
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    // key 为 null 表示 localStorage.clear()，一并视为变更
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
    })
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(2))
  })

  it('TestFocusRefreshThrottled', () => {
    // 固定时钟：控制 30 秒节流窗口
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { handler } = setup()
    // 挂载时刻即节流基准：30 秒内聚焦不触发，避免首帧重复请求
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(handler).not.toHaveBeenCalled()
    // 超过 30 秒后聚焦补刷一次（覆盖其他设备的修改）
    now += 31_000
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(handler).toHaveBeenCalledTimes(1)
    // focus 后紧跟的可见性恢复仍被节流，不重复请求
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('TestIgnoreLocalStillHandlesStorage', async () => {
    const { handler } = setup({ ignoreLocal: true })
    // 本页广播被忽略：页面自身操作已就地刷新，订阅方不应重复请求
    act(() => { signal.notify() })
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEBOUNCE_MS))
    expect(handler).not.toHaveBeenCalled()
    // 其他标签页的 storage 通知不受 ignoreLocal 影响
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:test-changed-at' }))
    })
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
  })

  it('TestUnmountCancelsPendingRefresh', async () => {
    const { handler, unmount } = setup()
    act(() => { signal.notify() })
    // 合并窗口内卸载：排队中的刷新必须取消，避免向已卸载页面写状态
    unmount()
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEBOUNCE_MS))
    expect(handler).not.toHaveBeenCalled()
  })
})
