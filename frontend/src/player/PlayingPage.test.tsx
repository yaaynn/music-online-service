// 全屏播放页测试：当前曲目信息展示、无曲目空状态、播放暂停切换、
// 上下曲切歌、以及返回按钮回到上一页（文件页）
import { useEffect } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaInfo } from '../api/files'
import { FilesPage } from '../files/FilesPage'
import { FavoritesProvider } from '../collection/FavoritesContext'
import { PlayerProvider, usePlayer } from './PlayerContext'
import type { Track } from './PlayerContext'
import { PlayingPage } from './PlayingPage'
import { QueuePanel } from './QueuePanel'

// 构造标签信息（用于验证标题/歌手/专辑字段的展示）
function mediaOf(title: string, artist: string, album: string): MediaInfo {
  return { title, artist, album, hasCover: false, duration: 0 }
}

// 两首测试曲目：顺序模式下用于验证「下一首 / 上一首」的标题切换
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A', '专辑A') }
const trackB: Track = { path: 'b.mp3', name: 'b.mp3', media: mediaOf('标题B', '歌手B', '专辑B') }
// 单曲队列：每首用例共用同一个数组实例，避免 Seeder 的依赖数组每次渲染都变化
const singleTrack: Track[] = [trackA]
const twoTracks: Track[] = [trackA, trackB]

// 探针 Seeder：挂载时把给定队列交给播放器，构造"当前曲目"；不渲染任何内容。
// play 在 audio 元素挂载后会重建一次，故这里可能调用两次，结果一致（幂等覆盖同一队列与下标）
function Seeder({ tracks, start }: { tracks: Track[]; start: number }) {
  const { play } = usePlayer()
  useEffect(() => {
    play(tracks, start)
  }, [play, tracks, start])
  return null
}

// 在内存路由 + 播放器上下文中渲染全屏播放页；tracks 为空表示不构造当前曲目；
// 同时挂载队列抽屉，验证本页入口与共享开关联动（关闭时不渲染任何内容）
function renderPage(tracks?: Track[], start = 0): void {
  render(
    <MemoryRouter initialEntries={['/playing']}>
      <PlayerProvider>
        {/* 播放页内的收藏按钮依赖收藏上下文 */}
        <FavoritesProvider>
          {tracks !== undefined && <Seeder tracks={tracks} start={start} />}
          <PlayingPage />
          <QueuePanel />
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
  )
}

describe('全屏播放页', () => {
  afterEach(() => {
    // 恢复原型上的 play/pause 桩，避免用例间统计串扰
    vi.restoreAllMocks()
    // 清除桌面能力 mock，防止污染后续用例（Web 环境不存在 mosDesktop）
    delete window.mosDesktop
  })

  it('TestShowsTrackInfo', async () => {
    renderPage(singleTrack)
    // 标题/歌手/专辑来自标签信息
    expect(screen.getByText('标题A')).toBeInTheDocument()
    expect(screen.getByText('歌手A')).toBeInTheDocument()
    expect(screen.getByText('专辑A')).toBeInTheDocument()
    // hasCover=false → 渲染占位封面容器
    expect(document.querySelector('.playing-cover-placeholder')).not.toBeNull()
    // 歌词区容器存在（默认关键字 handler 无歌词，等待降级文案落定）
    expect(document.querySelector('.playing-lyrics')).not.toBeNull()
    expect(await screen.findByText('暂无歌词')).toBeInTheDocument()
  })

  it('TestEmptyState', () => {
    renderPage()
    // 空状态文案精确匹配，并提供返回音乐库的链接
    const empty = screen.getByText('还没有正在播放的歌曲')
    expect(empty.closest('.playing-empty')).not.toBeNull()
    expect(screen.getByRole('link', { name: '返回音乐库' })).toHaveAttribute('href', '/library')
  })

  it('TestTogglePlayPause', async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    renderPage(singleTrack)
    // 清空 Seeder 触发的初始 play 调用记录，只统计点击按钮后的调用
    playSpy.mockClear()
    pauseSpy.mockClear()
    const user = userEvent.setup()
    // 初始为播放中：按钮名「暂停」，点击后真正暂停并切换为「播放」
    await user.click(screen.getByRole('button', { name: '暂停' }))
    expect(pauseSpy).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '播放' })).toBeInTheDocument()
    // 再次点击：恢复播放并切换回「暂停」
    await user.click(screen.getByRole('button', { name: '播放' }))
    expect(playSpy).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '暂停' })).toBeInTheDocument()
  })

  it('TestStopKeepsTrackAndResetsPosition', async () => {
    renderPage(singleTrack)
    const user = userEvent.setup()
    const audio = document.querySelector('audio')!
    // 模拟已播放到 30s
    act(() => {
      audio.currentTime = 30
      audio.dispatchEvent(new Event('timeupdate'))
    })
    // 点击停止：进度归零，仍停留在本页且当前曲目不变，按钮回到播放态
    await user.click(screen.getByRole('button', { name: '停止' }))
    expect(audio.currentTime).toBe(0)
    expect(screen.getByText('标题A')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '播放' }).querySelector('svg')).not.toBeNull()
  })

  it('TestNextPrevSwitchTrack', async () => {
    renderPage(twoTracks, 0)
    const user = userEvent.setup()
    expect(screen.getByText('标题A')).toBeInTheDocument()
    // 下一首 → 标题切换为 B
    await user.click(screen.getByRole('button', { name: '下一首' }))
    expect(screen.getByText('标题B')).toBeInTheDocument()
    // 上一首 → 回到 A
    await user.click(screen.getByRole('button', { name: '上一首' }))
    expect(screen.getByText('标题A')).toBeInTheDocument()
  })

  it('TestQueueButtonOpensPanel', async () => {
    renderPage(singleTrack)
    // 初始抽屉关闭：不存在对话框
    expect(screen.queryByRole('dialog')).toBeNull()
    const user = userEvent.setup()
    // 点击本页「当前播放」按钮 → 打开共享抽屉
    await user.click(screen.getByRole('button', { name: '当前播放' }))
    expect(screen.getByRole('dialog', { name: '当前播放' })).toBeInTheDocument()
  })

  it('TestDesktopLyricsButton', async () => {
    // 注入桌面能力 mock：模拟 Electron 壳内的 mosDesktop
    const desktopApi = {
      isDesktop: true as const,
      updateLyrics: vi.fn(),
      toggleLyricsWindow: vi.fn(),
    }
    window.mosDesktop = desktopApi
    renderPage(singleTrack)
    const user = userEvent.setup()
    // 桌面端点击「桌面歌词」→ 请求主进程切换歌词窗
    await user.click(screen.getByRole('button', { name: '桌面歌词' }))
    expect(desktopApi.toggleLyricsWindow).toHaveBeenCalled()
    // 移除桌面能力后重新渲染：Web 端不出现该按钮
    cleanup()
    delete window.mosDesktop
    renderPage(singleTrack)
    expect(screen.queryByRole('button', { name: '桌面歌词' })).toBeNull()
  })

  it('TestBackButtonReturns', async () => {
    render(
      // 两条历史记录、当前位于 /playing：返回即回到 /files
      <MemoryRouter initialEntries={['/files', '/playing']} initialIndex={1}>
        <PlayerProvider>
          <FavoritesProvider>
            <Seeder tracks={singleTrack} start={0} />
            <Routes>
              <Route path="/files/*" element={<FilesPage />} />
              <Route path="/playing" element={<PlayingPage />} />
            </Routes>
          </FavoritesProvider>
        </PlayerProvider>
      </MemoryRouter>,
    )
    const user = userEvent.setup()
    // 点击返回：navigate(-1) 回到进入前的文件页
    await user.click(screen.getByRole('button', { name: '返回' }))
    // 文件页占位内容出现（默认 handler 返回空目录）
    expect(await screen.findByText('空目录')).toBeInTheDocument()
  })
})
