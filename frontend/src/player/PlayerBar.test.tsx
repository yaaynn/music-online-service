// 底部播放条测试：曲目信息展示、进度条存在与拖动 seek（写回 audio.currentTime）、
// 播放列表入口与展开播放页跳转
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import type { MediaInfo } from '../api/files'
import { FavoritesProvider } from '../collection/FavoritesContext'
import { PlayerBar } from './PlayerBar'
import { PlayerProvider, usePlayer } from './PlayerContext'
import type { Track } from './PlayerContext'
import { EqualizerProvider, useEqualizer } from './EqualizerContext'

// 最小 AudioContext 桩：只让「均衡器」入口按钮可用（本文件不验证音频图本身）
class MinimalAudioContext {
  state: AudioContextState = 'suspended'
  destination = {}
  createMediaElementSource() { return { connect() { /* 未使用 */ } } }
  createBiquadFilter() {
    return {
      type: '', frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 },
      connect() { /* 未使用 */ },
    }
  }
  createGain() { return { gain: { value: 1 }, connect() { /* 未使用 */ } } }
  resume() { this.state = 'running'; return Promise.resolve() }
}

// 每个用例后撤销全局桩（AudioContext）与模拟的桌面桥
afterEach(() => {
  vi.unstubAllGlobals()
  delete window.mosDesktop
})

// 构造标签信息（专辑/封面缺省为零值）
function mediaOf(title: string, artist: string): MediaInfo {
  return { title, artist, album: '', hasCover: false, duration: 0 }
}

// 测试曲目：带完整标题与歌手标签
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A') }

// 渲染 MemoryRouter（PlayerBar 依赖路由上下文）+ PlayerProvider + 探针 + 播放条；
// 占位路由用于验证「展开播放页」的跳转结果（探针模式同 PlayerContext.test.tsx，
// 返回对象的 player getter 每次访问读最新值，不可解构）
function renderBar(): {
  player: ReturnType<typeof usePlayer>
  eq: ReturnType<typeof useEqualizer>
} {
  let latest: ReturnType<typeof usePlayer> | null = null
  let latestEq: ReturnType<typeof useEqualizer> | null = null
  function Probe() {
    const player = usePlayer()
    latest = player
    return null
  }
  // 均衡器探针：读取底栏按钮点击后的共享面板开关
  function EqProbe() {
    latestEq = useEqualizer()
    return null
  }
  render(
    <MemoryRouter initialEntries={['/files']}>
      <PlayerProvider>
        {/* 播放条内的收藏按钮依赖收藏上下文，测试按真实布局包裹 */}
        <FavoritesProvider>
          {/* 底栏的均衡器入口依赖均衡器上下文，测试按真实布局包裹 */}
          <EqualizerProvider>
            <Probe />
            <EqProbe />
            <PlayerBar />
            <Routes>
              {/* 当前所在页占位：避免未匹配路由告警 */}
              <Route path="/files" element={null} />
              {/* 展开目标占位：点击展开按钮后应落到这里 */}
              <Route path="/playing" element={<p>全屏播放页占位</p>} />
            </Routes>
          </EqualizerProvider>
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
  )
  return {
    get player() { return latest! },
    get eq() { return latestEq! },
  }
}

describe('底部播放条', () => {
  it('TestBarPersistsWithoutTrack', () => {
    renderBar()
    // 无当前曲目时播放条仍常驻渲染，控制按钮禁用
    expect(screen.getByText('未在播放')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '播放' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '上一首' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一首' })).toBeDisabled()
  })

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

  it('TestEqualizerButtonOpensPanel', () => {
    // 环境支持 Web Audio 时入口可点击：点击后共享面板开关变为打开
    vi.stubGlobal('AudioContext', MinimalAudioContext as unknown as typeof AudioContext)
    const rp = renderBar()
    act(() => { rp.player.play([trackA], 0) })
    expect(rp.eq.panelOpen).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '均衡器' }))
    expect(rp.eq.panelOpen).toBe(true)
  })

  it('TestDesktopLyricsButtonTogglesWindow', () => {
    // Electron 壳内：底栏直接提供桌面歌词开关，无需先进全屏播放页
    const toggleLyricsWindow = vi.fn()
    window.mosDesktop = { isDesktop: true, updateLyrics: vi.fn(), toggleLyricsWindow }
    const rp = renderBar()
    act(() => { rp.player.play([trackA], 0) })
    fireEvent.click(screen.getByRole('button', { name: '桌面歌词' }))
    expect(toggleLyricsWindow).toHaveBeenCalledTimes(1)
  })

  it('TestDesktopLyricsButtonHighlightsWhenWindowOpen', async () => {
    // 初始查询返回已打开：按钮应高亮；订阅回调切到关闭后取消高亮
    const getLyricsWindowState = vi.fn(async () => true)
    let stateListener: ((visible: boolean) => void) | null = null
    window.mosDesktop = {
      isDesktop: true,
      updateLyrics: vi.fn(),
      toggleLyricsWindow: vi.fn(),
      getLyricsWindowState,
      onLyricsWindowState: (callback) => {
        stateListener = callback
        return () => { stateListener = null }
      },
    }
    const rp = renderBar()
    act(() => { rp.player.play([trackA], 0) })
    const button = screen.getByRole('button', { name: '桌面歌词' })

    // 查询回填：歌词窗已打开 → is-active
    await waitFor(() => expect(button.classList.contains('is-active')).toBe(true))
    // 显隐订阅：关闭后立即取消高亮
    act(() => { stateListener?.(false) })
    expect(button.classList.contains('is-active')).toBe(false)
  })

  it('TestStopButtonResetsToStart', () => {
    const rp = renderBar()
    act(() => { rp.player.play([trackA], 0) })
    const audio = document.querySelector('audio')!
    Object.defineProperty(audio, 'duration', { value: 180, configurable: true })
    // 模拟已播放到 60s
    act(() => {
      audio.currentTime = 60
      audio.dispatchEvent(new Event('timeupdate'))
    })
    // 播放中：按钮内渲染暂停 SVG 图标
    expect(screen.getByRole('button', { name: '暂停' }).querySelector('svg')).not.toBeNull()
    // 点击停止：进度归零并回到播放态，图标换成播放三角（不再显示暂停图标）
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    expect(screen.getByRole('button', { name: '播放' }).querySelector('svg')).not.toBeNull()
    expect(audio.currentTime).toBe(0)
    expect(document.querySelector('.player-time')).toHaveTextContent('00:00 / 03:00')
    // 停止保留当前曲目（清空队列是另一个动作）
    expect(rp.player.current).toBe(trackA)
  })

  it('TestModeButtonCyclesThroughFourModes', () => {
    // 模式按钮四态循环：顺序 → 列表循环 → 单曲循环 → 随机 → 顺序
    const rp = renderBar()
    // 播放条只在有当前曲目时渲染
    act(() => { rp.player.play([trackA], 0) })
    const modes = ['ordered', 'loop', 'single', 'shuffle', 'ordered'] as const
    const labels = {
      ordered: '顺序播放',
      loop: '列表循环',
      single: '单曲循环',
      shuffle: '随机播放',
    }
    for (let i = 0; i < modes.length; i += 1) {
      const button = screen.getByRole('button', { name: `播放模式：${labels[modes[i]]}` })
      // 每个模式都有对应 SVG 图标
      expect(button.querySelector('svg')).not.toBeNull()
      if (i < modes.length - 1) {
        fireEvent.click(button)
        // 点击后模式推进到下一态，下一轮按新 aria-label 继续查找
        expect(rp.player.mode).toBe(modes[i + 1])
      }
    }
  })

  it('TestLongPressOpensModeMenuAndSelects', () => {
    // 长按 500ms 打开菜单；松手后的 click 不应再触发循环切换
    vi.useFakeTimers()
    try {
      const rp = renderBar()
      act(() => { rp.player.play([trackA], 0) })
      const button = screen.getByRole('button', { name: '播放模式：顺序播放' })
      fireEvent.pointerDown(button, { pointerType: 'mouse', button: 0, clientX: 10, clientY: 10 })
      act(() => { vi.advanceTimersByTime(500) })
      expect(screen.getByRole('menu', { name: '播放模式' })).toBeInTheDocument()

      // 长按已触发：松手后的 click 被吞掉，模式保持顺序播放
      fireEvent.pointerUp(button, { pointerType: 'mouse', button: 0 })
      fireEvent.click(button)
      expect(rp.player.mode).toBe('ordered')

      // 菜单中直接选择单曲循环：立即生效并关闭菜单
      fireEvent.click(screen.getByRole('menuitemradio', { name: '单曲循环' }))
      expect(rp.player.mode).toBe('single')
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('TestModeMenuClosesOnEscapeAndOutsideClick', () => {
    // 右键打开菜单；Esc 与点击外部都能关闭
    const rp = renderBar()
    act(() => { rp.player.play([trackA], 0) })
    const button = screen.getByRole('button', { name: '播放模式：顺序播放' })

    fireEvent.contextMenu(button)
    expect(screen.getByRole('menu', { name: '播放模式' })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    fireEvent.contextMenu(button)
    expect(screen.getByRole('menu', { name: '播放模式' })).toBeInTheDocument()
    // 菜单展开时再次点击触发按钮：只收起菜单，不再循环模式
    fireEvent.click(button)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(rp.player.mode).toBe('ordered')

    fireEvent.contextMenu(button)
    expect(screen.getByRole('menu', { name: '播放模式' })).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})
