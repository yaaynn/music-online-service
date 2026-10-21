// 底部播放条测试：曲目信息展示、进度条存在与拖动 seek（写回 audio.currentTime）
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { MediaInfo } from '../api/files'
import { PlayerBar } from './PlayerBar'
import { PlayerProvider, usePlayer } from './PlayerContext'
import type { Track } from './PlayerContext'

// 构造标签信息（专辑/封面缺省为零值）
function mediaOf(title: string, artist: string): MediaInfo {
  return { title, artist, album: '', hasCover: false }
}

// 测试曲目：带完整标题与歌手标签
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A') }

// 渲染 PlayerProvider + 探针 + 播放条（探针模式同 PlayerContext.test.tsx；
// 返回对象的 player getter 每次访问读最新值，不可解构）
function renderBar(): { player: ReturnType<typeof usePlayer> } {
  let latest: ReturnType<typeof usePlayer> | null = null
  function Probe() {
    const player = usePlayer()
    latest = player
    return null
  }
  render(
    <PlayerProvider>
      <Probe />
      <PlayerBar />
    </PlayerProvider>,
  )
  return { get player() { return latest! } }
}

describe('底部播放条', () => {
  it('TestBarShowsTrack', () => {
    const rp = renderBar()
    act(() => { rp.player.play([trackA], 0) })
    // 底栏展示标签中的标题与歌手
    expect(screen.getByText('标题A')).toBeInTheDocument()
    expect(screen.getByText('歌手A')).toBeInTheDocument()
    // 进度条（input[type=range]，以可访问名与音量条区分）存在
    const seekBar = screen.getByRole('slider', { name: '播放进度' })
    expect(seekBar).toBeInTheDocument()
    // jsdom 不加载媒体元数据：手动定义 duration=180 并派发 timeupdate 让上下文同步时长
    const audio = document.querySelector('audio')!
    Object.defineProperty(audio, 'duration', { value: 180, configurable: true })
    act(() => { audio.dispatchEvent(new Event('timeupdate')) })
    // 进度条 change 到中点（90/180）→ seek 写回 audio.currentTime
    fireEvent.change(seekBar, { target: { value: '90' } })
    expect(audio.currentTime).toBe(90)
  })
})
