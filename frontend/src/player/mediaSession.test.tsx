// 系统媒体会话测试：验证媒体键 handler 注册、曲目元数据/播放态同步，
// 以及系统下发的播放/暂停/上一曲/下一曲/停止确实作用在同一个播放器实例上。
// jsdom 不实现 Media Session API，这里按需注入最小伪造实现，并做特性检测的负向用例
import { act, render } from '@testing-library/react'
import { useEffect } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaInfo } from '../api/files'
import { PlayerProvider, usePlayer } from './PlayerContext'
import type { Track } from './PlayerContext'
import { useMediaSession } from './mediaSession'

// 伪造的媒体会话：记录注册的 handler 与元数据/播放态赋值
interface FakeMediaSession {
  metadata: FakeMediaMetadata | null
  playbackState: string
  handlers: Map<string, (() => void) | null>
  setActionHandler(action: string, handler: (() => void) | null): void
}

// 伪造的元数据对象：只保留断言需要读取的字段
interface FakeMediaMetadata {
  title: string
  artist: string
  album: string
  artwork: { src: string }[]
}

// 元数据构造桩：与浏览器 MediaMetadata 一样把 init 挂到实例上
class MediaMetadataStub implements FakeMediaMetadata {
  title: string
  artist: string
  album: string
  artwork: { src: string }[]

  constructor(init?: MediaMetadataInit) {
    this.title = init?.title ?? ''
    this.artist = init?.artist ?? ''
    this.album = init?.album ?? ''
    this.artwork = (init?.artwork ?? []).map((item) => ({ src: item.src }))
  }
}

// 当前用例注入的伪造会话（afterEach 统一清理）
let fakeSession: FakeMediaSession | null = null

// 构造标签信息（hasCover 用于验证封面是否进入 artwork）
function mediaOf(title: string, artist: string, album: string, hasCover = false): MediaInfo {
  return { title, artist, album, hasCover, duration: 0 }
}

// 两首测试曲目：验证媒体键「下一曲/上一曲」的切歌行为
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A', '专辑A') }
const trackB: Track = { path: 'b.mp3', name: 'b.mp3', media: mediaOf('标题B', '歌手B', '专辑B') }
const twoTracks: Track[] = [trackA, trackB]

// 注入伪造媒体会话与元数据构造函数（jsdom 默认两者都不存在）
function installFakeSession(): FakeMediaSession {
  const handlers = new Map<string, (() => void) | null>()
  const session: FakeMediaSession = {
    metadata: null,
    playbackState: 'none',
    handlers,
    // null 表示注销该动作，与原生 API 语义一致
    setActionHandler: (action, handler) => { handlers.set(action, handler) },
  }
  Object.defineProperty(navigator, 'mediaSession', { value: session, configurable: true })
  vi.stubGlobal('MediaMetadata', MediaMetadataStub)
  fakeSession = session
  return session
}

// 桥接组件：只执行媒体会话 hook，不渲染内容
function Bridge() {
  useMediaSession()
  return null
}

// 在播放器上下文中渲染桥接：Seeder 挂载时构造当前曲目，Probe 暴露最新上下文值
function renderBridge(tracks: Track[] = twoTracks): { player: ReturnType<typeof usePlayer> } {
  let latest: ReturnType<typeof usePlayer> | null = null
  function Probe() {
    latest = usePlayer()
    return null
  }
  function Seeder() {
    const { play } = usePlayer()
    useEffect(() => { play(tracks, 0) }, [play, tracks])
    return null
  }
  render(
    <MemoryRouter>
      <PlayerProvider>
        <Probe />
        <Seeder />
        <Bridge />
      </PlayerProvider>
    </MemoryRouter>,
  )
  return { get player() { return latest! } }
}

describe('系统媒体会话', () => {
  afterEach(() => {
    // 移除注入的会话与全局桩，避免污染后续用例
    // MediaSession 在 DOM 类型里是 Navigator 的必选属性，故用 Reflect 删除自建属性
    Reflect.deleteProperty(navigator, 'mediaSession')
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    fakeSession = null
  })

  it('TestRegistersHandlersAndSyncsMetadata', () => {
    const session = installFakeSession()
    renderBridge()
    // 五个系统动作全部注册
    for (const action of ['play', 'pause', 'previoustrack', 'nexttrack', 'stop']) {
      expect(session.handlers.get(action)).toBeTypeOf('function')
    }
    // 元数据取当前曲目的标签，播放态为 playing
    expect(session.metadata?.title).toBe('标题A')
    expect(session.metadata?.artist).toBe('歌手A')
    expect(session.metadata?.album).toBe('专辑A')
    // 无内嵌封面时不提供 artwork，避免系统去请求一个 404 地址
    expect(session.metadata?.artwork).toEqual([])
    expect(session.playbackState).toBe('playing')
  })

  it('TestMarkersDrivePlayer', () => {
    const session = installFakeSession()
    const rp = renderBridge()
    // 下一曲 / 上一曲
    act(() => { session.handlers.get('nexttrack')!() })
    expect(rp.player.current).toBe(trackB)
    act(() => { session.handlers.get('previoustrack')!() })
    expect(rp.player.current).toBe(trackA)
    // 暂停 → 播放态同步为 paused；重复下发 pause 不会反向切回播放
    act(() => { session.handlers.get('pause')!() })
    expect(rp.player.playing).toBe(false)
    expect(session.playbackState).toBe('paused')
    act(() => { session.handlers.get('pause')!() })
    expect(rp.player.playing).toBe(false)
    // 播放 → 恢复播放
    act(() => { session.handlers.get('play')!() })
    expect(rp.player.playing).toBe(true)
    // 停止 → 暂停并回到 0:00，当前曲目保持不变
    const audio = document.querySelector('audio')!
    act(() => {
      audio.currentTime = 30
      audio.dispatchEvent(new Event('timeupdate'))
    })
    act(() => { session.handlers.get('stop')!() })
    expect(rp.player.playing).toBe(false)
    expect(audio.currentTime).toBe(0)
    expect(rp.player.current).toBe(trackA)
  })

  it('TestCoverArtworkUsesAbsoluteUrl', () => {
    const withCover: Track = {
      path: 'cover.mp3',
      name: 'cover.mp3',
      media: mediaOf('标题C', '歌手C', '专辑C', true),
    }
    const session = installFakeSession()
    renderBridge([withCover])
    // 有封面时提供绝对地址，系统媒体面板才能取到图片
    expect(session.metadata?.artwork).toHaveLength(1)
    expect(session.metadata?.artwork[0].src).toBe(
      new URL('/api/media/cover?path=cover.mp3', window.location.origin).href,
    )
  })

  it('TestClearsMetadataWhenQueueCleared', () => {
    const session = installFakeSession()
    const rp = renderBridge()
    act(() => { rp.player.clearQueue() })
    // 无当前曲目：清空元数据并标记 none
    expect(session.metadata).toBeNull()
    expect(session.playbackState).toBe('none')
  })

  it('TestUnsupportedEnvironmentIsNoop', () => {
    // 未注入 mediaSession：hook 应静默跳过，不抛错也不注册任何动作
    expect(() => { renderBridge() }).not.toThrow()
    expect(fakeSession).toBeNull()
  })
})
