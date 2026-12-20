// 本地存储工具测试：桌面端优先走 preload 桥接，浏览器端回退 localStorage
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getLocalItem, removeLocalItem, setLocalItem } from './localStore'

describe('本地存储工具', () => {
  afterEach(() => {
    // 清理注入的桌面桥接与浏览器存储，避免用例间串扰
    delete window.mosDesktop
    localStorage.clear()
  })

  it('TestFallsBackToLocalStorageInBrowser', () => {
    // 无桌面桥接时读写删除均落到 localStorage
    setLocalItem('test-key', 'value')
    expect(localStorage.getItem('test-key')).toBe('value')
    expect(getLocalItem('test-key')).toBe('value')
    removeLocalItem('test-key')
    expect(localStorage.getItem('test-key')).toBeNull()
    expect(getLocalItem('test-key')).toBeNull()
  })

  it('TestUsesDesktopBridgeWhenAvailable', () => {
    // 注入桌面桥接：读写删除全部走桥接，不触碰 localStorage
    const store = new Map<string, string>()
    const bridge = {
      get: vi.fn((key: string) => store.get(key) ?? null),
      set: vi.fn((key: string, value: string) => { store.set(key, value) }),
      remove: vi.fn((key: string) => { store.delete(key) }),
    }
    window.mosDesktop = {
      isDesktop: true,
      updateLyrics: vi.fn(),
      toggleLyricsWindow: vi.fn(),
      localState: bridge,
    }

    setLocalItem('mos:player', '{"queue":[]}')
    expect(bridge.set).toHaveBeenCalledWith('mos:player', '{"queue":[]}')
    expect(localStorage.getItem('mos:player')).toBeNull()

    expect(getLocalItem('mos:player')).toBe('{"queue":[]}')
    expect(bridge.get).toHaveBeenCalledWith('mos:player')

    removeLocalItem('mos:player')
    expect(bridge.remove).toHaveBeenCalledWith('mos:player')
    expect(getLocalItem('mos:player')).toBeNull()
  })
})
