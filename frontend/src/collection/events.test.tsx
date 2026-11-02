// 歌单/收藏变更信号测试：两类信标相互独立，各自的订阅只响应自身事件与 storage 键；
// 同时验证 skipLocal 只写跨标签页信标、不触发本页订阅
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  notifyFavoritesChanged,
  notifyPlaylistsChanged,
  useFavoritesChanged,
  usePlaylistsChanged,
} from './events'

// 事件合并窗口（与实现保持一致）：断言「未触发」时需等过该窗口
const AFTER_DEBOUNCE_MS = 400

// 同时订阅歌单与收藏，用于验证两类信号不会串扰
function setup() {
  const playlists = vi.fn()
  const favorites = vi.fn()
  renderHook(() => {
    usePlaylistsChanged(playlists)
    useFavoritesChanged(favorites)
  })
  return { playlists, favorites }
}

describe('歌单与收藏变更信号', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('TestSignalsAreIsolated', async () => {
    const { playlists, favorites } = setup()
    // 本页歌单广播：只触发歌单订阅
    act(() => { notifyPlaylistsChanged() })
    await waitFor(() => expect(playlists).toHaveBeenCalledTimes(1))
    expect(favorites).not.toHaveBeenCalled()

    // 收藏信标：只触发收藏订阅
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:favorites-changed-at' }))
    })
    await waitFor(() => expect(favorites).toHaveBeenCalledTimes(1))
    expect(playlists).toHaveBeenCalledTimes(1)

    // 歌单信标：只触发歌单订阅
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:playlists-changed-at' }))
    })
    await waitFor(() => expect(playlists).toHaveBeenCalledTimes(2))
    expect(favorites).toHaveBeenCalledTimes(1)
  })

  it('TestSkipLocalStillWritesBeacon', async () => {
    const { playlists, favorites } = setup()
    // 歌单页面自身操作：skipLocal 不触发本页订阅，但信标写入供其他标签页使用
    act(() => { notifyPlaylistsChanged({ skipLocal: true }) })
    act(() => { notifyFavoritesChanged({ skipLocal: true }) })
    await new Promise((resolve) => setTimeout(resolve, AFTER_DEBOUNCE_MS))
    expect(playlists).not.toHaveBeenCalled()
    expect(favorites).not.toHaveBeenCalled()
    expect(localStorage.getItem('mos:playlists-changed-at')).not.toBeNull()
    expect(localStorage.getItem('mos:favorites-changed-at')).not.toBeNull()
  })
})
