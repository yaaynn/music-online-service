// 底部播放条测试：曲目信息展示、进度条存在与拖动 seek（写回 audio.currentTime）、
// 播放列表入口与展开播放页跳转
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import type { MediaInfo } from '../api/files'
import { FavoritesProvider } from '../collection/FavoritesContext'
import { PlayerBar } from './PlayerBar'
import { PlayerProvider, usePlayer } from './PlayerContext'
import type { Track } from './PlayerContext'

// 构造标签信息（专辑/封面缺省为零值）
function mediaOf(title: string, artist: string): MediaInfo {
  return { title, artist, album: '', hasCover: false, duration: 0 }
}

// 测试曲目：带完整标题与歌手标签
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A') }

// 渲染 MemoryRouter（PlayerBar 依赖路由上下文）+ PlayerProvider + 探针 + 播放条；
// 占位路由用于验证「展开播放页」的跳转结果（探针模式同 PlayerContext.test.tsx，
// 返回对象的 player getter 每次访问读最新值，不可解构）
function renderBar(): { player: ReturnType<typeof usePlayer> } {
  let latest: ReturnType<typeof usePlayer> | null = null
  function Probe() {
    const player = usePlayer()
    latest = player
    return null
  }
  render(
    <MemoryRouter initialEntries={['/files']}>
      <PlayerProvider>
        {/* 播放条内的收藏按钮依赖收藏上下文，测试按真实布局包裹 */}
        <FavoritesProvider>
          <Probe />
          <PlayerBar />
          <Routes>
            {/* 当前所在页占位：避免未匹配路由告警 */}
            <Route path="/files" element={null} />
            {/* 展开目标占位：点击展开按钮后应落到这里 */}
            <Route path="/playing" element={<p>全屏播放页占位</p>} />
          </Routes>
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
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
    // 时间显示：尚未同步时长时为「当前 00:00 / 总时长 --:--」
    expect(document.querySelector('.player-time')).toHaveTextContent('00:00 / --:--')
    // jsdom 不加载媒体元数据：手动定义 duration=180 并派发 timeupdate 让上下文同步时长
    const audio = document.querySelector('audio')!
    Object.defineProperty(audio, 'duration', { value: 180, configurable: true })
    act(() => { audio.dispatchEvent(new Event('timeupdate')) })
    // 时长同步后时间显示格式化为 mm:ss（00:00 / 03:00）
    expect(document.querySelector('.player-time')).toHaveTextContent('00:00 / 03:00')
    // 进度条 change 到中点（90/180）→ seek 写回 audio.currentTime
    fireEvent.change(seekBar, { target: { value: '90' } })
    expect(audio.currentTime).toBe(90)
  })

  it('TestQueueButtonOpensPanel', () => {
    const rp = renderBar()
    act(() => { rp.player.play([trackA], 0) })
    // 初始面板关闭
    expect(rp.player.queueOpen).toBe(false)
    // 点击「当前播放」→ 共享开关变为打开
    fireEvent.click(screen.getByRole('button', { name: '当前播放' }))
    expect(rp.player.queueOpen).toBe(true)
    // 再次点击 → 关闭
    fireEvent.click(screen.getByRole('button', { name: '当前播放' }))
    expect(rp.player.queueOpen).toBe(false)
  })

  it('TestExpandButtonNavigatesToPlaying', () => {
    const rp = renderBar()
    act(() => { rp.player.play([trackA], 0) })
    // 点击展开按钮：路由跳转到 /playing，占位内容出现
    fireEvent.click(screen.getByRole('button', { name: '展开播放页' }))
    expect(screen.getByText('全屏播放页占位')).toBeInTheDocument()
  })
})
