// 文件变更事件测试：本标签页广播的合并、跨标签页 storage 通知的过滤、
// 聚焦/可见性补刷的 30 秒节流与可关闭选项、卸载时取消排队刷新
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { notifyFilesChanged, useFilesChanged } from './events'

// 事件合并窗口（与实现保持一致）：断言「未触发」时需等过该窗口
const AFTER_DEBOUNCE_MS = 400

// 构造订阅探针：返回 handler 与卸载函数
function setup(opts?: { refreshOnFocus?: boolean; ignoreLocal?: boolean }) {
  const handler = vi.fn()
  const view = renderHook(() => useFilesChanged(handler, opts))
  return { handler, unmount: view.unmount }
}

describe('文件变更事件', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('TestLocalNotifyDebounced', async () => {
    const { handler } = setup()
    // 连续两次广播（如批量操作）应合并为一次刷新
    act(() => { notifyFilesChanged() })
    act(() => { notifyFilesChanged() })
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    // 跨标签页信标同步写入，其他标签页凭 storage 事件感知
    expect(localStorage.getItem('mos:files-changed-at')).not.toBeNull()
  })

  it('TestStorageEvents', async () => {
    const { handler } = setup()
    // 其他 key 的变更与本模块无关：等待合并窗口后仍不应触发
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'other-key' }))
    })
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEBOUNCE_MS))
    expect(handler).not.toHaveBeenCalled()
    // 信标键命中：视为文件变更
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:files-changed-at' }))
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

  it('TestFocusRefreshCanBeDisabled', () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    // 关闭聚焦刷新后，即使超过节流窗口也不触发
    const { handler } = setup({ refreshOnFocus: false })
    now += 31_000
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(handler).not.toHaveBeenCalled()
  })

  it('TestIgnoreLocalStillHandlesStorage', async () => {
    const { handler } = setup({ ignoreLocal: true })
    // 本页广播被忽略：页面自身操作已就地刷新，订阅方不应重复请求
    act(() => { notifyFilesChanged() })
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEBOUNCE_MS))
    expect(handler).not.toHaveBeenCalled()
    // 其他标签页的 storage 通知不受 ignoreLocal 影响
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:files-changed-at' }))
    })
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
  })

  it('TestUnmountCancelsPendingRefresh', async () => {
    const { handler, unmount } = setup()
    act(() => { notifyFilesChanged() })
    // 合并窗口内卸载：排队中的刷新必须取消，避免向已卸载页面写状态
    unmount()
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEBOUNCE_MS))
    expect(handler).not.toHaveBeenCalled()
  })
})
