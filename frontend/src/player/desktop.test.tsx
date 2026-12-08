// 桌面桥接测试：Web 端零副作用、Electron 壳内推送曲目信息、进度 1s 尾随节流、
// 同步歌词行定位，以及卸载后停止推送
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import type { MediaInfo } from '../api/files'
import type { LyricsResult } from '../api/media'
import { PlayerProvider, usePlayer } from './PlayerContext'
import type { Track } from './PlayerContext'
import { useDesktopBridge } from './desktop'
import type { DesktopLyricsPayload } from './desktop'
import { notifyLyricsChanged } from './lyricsEvents'
import { server } from '../test/msw-handlers'

// 构造媒体标签：专辑与封面用固定缺省值，聚焦标题/歌手断言
function mediaOf(title: string, artist: string): MediaInfo {
  return { title, artist, album: '专辑A', hasCover: false, duration: 0 }
}

// 测试曲目：对象同一性由 PlayerContext 保持
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A') }

// 桥接探针组件：只调用 hook、不渲染内容，模拟 AppLayout 内的 DesktopBridge
function BridgeProbe() {
  useDesktopBridge()
  return null
}

// 渲染 PlayerProvider + 状态探针 + 桥接 hook；
// 探针以 getter 暴露最新上下文，避免解构导致读到旧闭包
function renderBridge(): { player: ReturnType<typeof usePlayer>; unmount: () => void } {
  let latest: ReturnType<typeof usePlayer> | null = null
  function Probe() {
    latest = usePlayer()
    return null
  }
  const view = render(
    <MemoryRouter>
      <PlayerProvider>
        <Probe />
        <BridgeProbe />
      </PlayerProvider>
    </MemoryRouter>,
  )
  return { get player() { return latest! }, unmount: view.unmount }
}

// 读取最后一次推送的载荷（断言辅助）
function lastPayload(mock: ReturnType<typeof vi.fn>): DesktopLyricsPayload {
  const calls = mock.mock.calls
  expect(calls.length).toBeGreaterThan(0)
  return calls[calls.length - 1][0] as DesktopLyricsPayload
}

// 推进播放进度：jsdom 不自动派发 timeupdate，手动设置 currentTime 后派发
function advanceTo(seconds: number): void {
  const audio = document.querySelector('audio')!
  act(() => {
    audio.currentTime = seconds
    audio.dispatchEvent(new Event('timeupdate'))
  })
}

// 安装模拟桌面桥：返回 updateLyrics 以便断言调用次数与载荷
function installDesktop(): ReturnType<typeof vi.fn> {
  const updateLyrics = vi.fn()
  window.mosDesktop = {
    isDesktop: true,
    updateLyrics,
    toggleLyricsWindow: vi.fn(),
  }
  return updateLyrics
}

describe('桌面桥接', () => {
  afterEach(() => {
    // 删除模拟桥，避免用例间串扰；同时恢复真实定时器
    delete window.mosDesktop
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('TestWebDoesNotFetchOrPush', () => {
    // Web 端：未注入 mosDesktop 时不得请求歌词，也不得挂任何推送定时器
    vi.useFakeTimers()
    let lyricRequests = 0
    server.use(
      http.get('*/api/media/lyrics', () => {
        lyricRequests += 1
        return HttpResponse.json({ synced: false, source: 'none', lines: [] })
      }),
    )
    const rp = renderBridge()
    act(() => { rp.player.play([trackA], 0) })
    advanceTo(3)
    // 推进足够长的虚拟时间：若桥接在 Web 端启动定时器，会在此间产生请求
    act(() => { vi.advanceTimersByTime(2000) })
    expect(lyricRequests).toBe(0)
    // 未注入桌面 API：桥接根本没有可调用的推送入口
    expect(window.mosDesktop).toBeUndefined()
    // 页面保持正常，无播放错误提示
    expect(document.querySelector('.player-error')).toBeNull()
  })

  it('TestDesktopPushesAndThrottlesPosition', async () => {
    // 记录歌词请求次数：作为“请求确实发出”的真实等待条件
    let lyricRequests = 0
    server.use(
      http.get('*/api/media/lyrics', () => {
        lyricRequests += 1
        return HttpResponse.json({ synced: false, source: 'none', lines: [] })
      }),
    )
    const updateLyrics = installDesktop()
    const rp = renderBridge()
    // 挂载即推送一次空字段，供桌面歌词窗清屏
    expect(updateLyrics).toHaveBeenCalledTimes(1)
    expect(lastPayload(updateLyrics).title).toBe('')

    // 播放曲目：立即推送，载荷含正确的曲名/歌手与播放态
    act(() => { rp.player.play([trackA], 0) })
    const first = lastPayload(updateLyrics)
    expect(first.title).toBe('标题A')
    // 桌面歌词搜索窗依赖 path 打开搜索，因此载荷必须携带当前曲目路径
    expect(first.path).toBe('a.mp3')
    expect(first.artist).toBe('歌手A')
    expect(first.playing).toBe(true)

    // 等待歌词请求真正发出（非恒真断言），再切换假定时器
    await waitFor(() => expect(lyricRequests).toBe(1))
    await act(async () => { await Promise.resolve() })

    // 进度节流：500ms 窗口内多次 position 变化只额外推送一次（尾随最新值）
    vi.useFakeTimers()
    const before = updateLyrics.mock.calls.length
    advanceTo(1)
    act(() => { vi.advanceTimersByTime(250) })
    advanceTo(2)
    expect(updateLyrics.mock.calls.length).toBe(before)
    act(() => { vi.advanceTimersByTime(250) })
    expect(updateLyrics.mock.calls.length).toBe(before + 1)
    expect(lastPayload(updateLyrics).position).toBe(2)

    // 卸载后不再推送：先安排一次待执行推送，再卸载，推进时间后调用次数保持不变
    advanceTo(3)
    rp.unmount()
    act(() => { vi.advanceTimersByTime(3000) })
    expect(updateLyrics.mock.calls.length).toBe(before + 1)
  })

  it('TestDesktopSendsSyncedLyricLines', async () => {
    // 同步歌词两行：验证“最后一个 time <= position”的二分规则
    const lyrics: LyricsResult = {
      synced: true,
      source: 'lrc',
      lines: [
        { time: 5, text: '第一句' },
        { time: 15, text: '第二句' },
      ],
      // 翻译行与原文按行号对应：用于验证桌面歌词翻译下发
      translation: [
        { time: 5, text: '翻译一' },
        { time: 15, text: '翻译二' },
      ],
    }
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(lyrics)),
    )
    const updateLyrics = installDesktop()
    const rp = renderBridge()
    act(() => { rp.player.play([trackA], 0) })

    // 歌词返回后补推：position 0 早于首行 → 当前行空、下一行为首行
    await waitFor(() => {
      expect(lastPayload(updateLyrics).nextLyric).toBe('第一句')
    })
    expect(lastPayload(updateLyrics).currentLyric).toBe('')
    expect(lastPayload(updateLyrics).currentTranslation).toBe('')
    expect(lastPayload(updateLyrics).lineProgress).toBe(0)

    // 行内中段：5→15 区间按字数估算填充 1.5s，5.75 秒时约为 50%
    vi.useFakeTimers()
    act(() => { rp.player.seek(5.75) })
    act(() => { vi.advanceTimersByTime(500) })
    expect(lastPayload(updateLyrics).lineProgress).toBeCloseTo(0.5, 2)
    expect(lastPayload(updateLyrics).currentTranslation).toBe('翻译一')

    // 跳转到第二行之后：当前行为第二句、下一行为空，末行填充已满
    act(() => { rp.player.seek(20) })
    act(() => { vi.advanceTimersByTime(500) })
    const payload = lastPayload(updateLyrics)
    expect(payload.currentLyric).toBe('第二句')
    expect(payload.currentTranslation).toBe('翻译二')
    expect(payload.nextLyric).toBe('')
    expect(payload.lineProgress).toBe(1)
  })

  it('TestTranslationMatchedByTimeWhenLineCountsDiffer', async () => {
    // 独立翻译文件常缺空白行，导致翻译行数少于原文；
    // 桌面歌词必须按时间就近匹配，不能因行数不一致丢弃整份翻译
    const lyrics: LyricsResult = {
      synced: true,
      source: 'lrc',
      lines: [
        { time: 5, text: '第一句' },
        { time: 15, text: '第二句' },
      ],
      translation: [
        { time: 15.2, text: '翻译二' },
      ],
    }
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(lyrics)),
    )
    const updateLyrics = installDesktop()
    const rp = renderBridge()
    act(() => { rp.player.play([trackA], 0) })

    // 歌词返回后停在首行之前：当前行与翻译都为空
    await waitFor(() => {
      expect(lastPayload(updateLyrics).nextLyric).toBe('第一句')
    })
    expect(lastPayload(updateLyrics).currentTranslation).toBe('')

    // 进入第二行：翻译按时间（15 与 15.2，容差 1 秒）匹配到「翻译二」
    vi.useFakeTimers()
    act(() => { rp.player.seek(15.2) })
    act(() => { vi.advanceTimersByTime(500) })
    const payload = lastPayload(updateLyrics)
    expect(payload.currentLyric).toBe('第二句')
    expect(payload.currentTranslation).toBe('翻译二')
  })

  it('TestForwardsPlayerCommands', () => {
    // 歌词窗没有独立播放器：命令必须经桥接落到主窗口这唯一实例
    let commandHandler: ((command: 'prev' | 'next' | 'toggle') => void) | null = null
    const unsubscribe = vi.fn()
    window.mosDesktop = {
      isDesktop: true,
      updateLyrics: vi.fn(),
      toggleLyricsWindow: vi.fn(),
      onPlayerCommand: (callback) => {
        commandHandler = callback
        return unsubscribe
      },
    }
    const rp = renderBridge()
    // 两首曲目从第一首开始播放
    const trackB: Track = { path: 'b.mp3', name: 'b.mp3', media: mediaOf('标题B', '歌手B') }
    act(() => { rp.player.play([trackA, trackB], 0) })
    expect(rp.player.current?.path).toBe('a.mp3')
    expect(rp.player.playing).toBe(true)

    // 下一首：命令在 act 内触发，播放器切换到第二首
    act(() => { commandHandler?.('next') })
    expect(rp.player.current?.path).toBe('b.mp3')

    // 播放暂停：toggle 把播放态从播放翻到暂停
    act(() => { commandHandler?.('toggle') })
    expect(rp.player.playing).toBe(false)

    // 卸载时取消订阅，避免歌词窗命令重复触发
    rp.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('TestLyricsChangedRefreshesCurrentTrack', async () => {
    // 歌词接口先返回旧歌词，绑定事件后返回新歌词；
    // 桥接应重新拉取并推送，不需要切换歌曲
    let lyricText = '绑定前的歌词'
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json({
        synced: true,
        source: 'bound',
        lines: [{ time: 0, text: lyricText }],
      })),
    )
    const updateLyrics = installDesktop()
    const rp = renderBridge()
    act(() => { rp.player.play([trackA], 0) })
    await waitFor(() => expect(lastPayload(updateLyrics).currentLyric).toBe('绑定前的歌词'))

    // 模拟歌词绑定成功：本地事件触发桥接重新拉取
    lyricText = '绑定后的歌词'
    act(() => { notifyLyricsChanged() })
    await waitFor(() => expect(lastPayload(updateLyrics).currentLyric).toBe('绑定后的歌词'))
  })
})
