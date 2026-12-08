// 桌面歌词页测试：验证载荷消费、逐字染色、翻译行、空状态、工具栏命令、
// 竖排布局与外观配置生效。通过伪造 window.lyricsDesktop 模拟预加载桥，不依赖真实 Electron 环境。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { DesktopLyricsPage } from './DesktopLyricsPage'
import type { LyricsConfig, LyricsRenderPayload } from './lyricsBridge'

// 基准外观配置：与主进程默认值一致，用例按需覆盖单项
const baseConfig: LyricsConfig = {
  fontSize: 24,
  fontFamily: 'system',
  fontWeight: 'bold',
  color: 'white',
  align: 'center',
  opacity: 1,
  showTitle: true,
  showTranslation: true,
  showNext: true,
  showTime: true,
  alwaysOnTop: true,
  orientation: 'horizontal',
}

// 构造歌词窗桥接桩：保存 onRender 回调，返回推送入口与断言用的 spy
function installBridge() {
  let listener: ((payload: LyricsRenderPayload) => void) | null = null
  const unsubscribe = vi.fn()
  const toggleClickThrough = vi.fn()
  const sendCommand = vi.fn()
  const openSettings = vi.fn()
  const setMousePassthrough = vi.fn()
  const startWindowDrag = vi.fn()
  const moveWindowDrag = vi.fn()
  const endWindowDrag = vi.fn()
  const getSettings = vi.fn(async () => baseConfig)
  const updateSettings = vi.fn(async (patch: Partial<LyricsConfig>) => ({ ...baseConfig, ...patch }))
  const openSearch = vi.fn()
  const refreshLyrics = vi.fn()
  const closeWindow = vi.fn()
  window.lyricsDesktop = {
    onRender: (callback) => {
      listener = callback
      return unsubscribe
    },
    toggleClickThrough,
    sendCommand,
    openSettings,
    setMousePassthrough,
    startWindowDrag,
    moveWindowDrag,
    endWindowDrag,
    getSettings,
    updateSettings,
    openSearch,
    refreshLyrics,
    closeWindow,
  }
  // 推送载荷需要在 act 内触发，确保 React 完成更新
  const push = (payload: LyricsRenderPayload) => {
    act(() => { listener?.(payload) })
  }
  return {
    push,
    unsubscribe,
    toggleClickThrough,
    sendCommand,
    openSettings,
    setMousePassthrough,
    startWindowDrag,
    moveWindowDrag,
    endWindowDrag,
    updateSettings,
    openSearch,
    refreshLyrics,
    closeWindow,
  }
}

// 基准载荷：当前行 4 字、翻译 2 字，进度 50% 时应有 2 个已唱字符
function basePayload(overrides: Partial<LyricsRenderPayload> = {}): LyricsRenderPayload {
  return {
    path: 'a/1.mp3',
    title: '夜曲',
    artist: '周杰伦',
    album: '',
    position: 65,
    duration: 227,
    playing: true,
    currentLyric: '你好世界',
    nextLyric: '下一句歌词',
    currentTranslation: 'Hello 世界',
    lineProgress: 0.5,
    ...overrides,
  }
}

// 每个用例后清空桥接桩，避免用例间串扰
afterEach(() => {
  delete window.lyricsDesktop
  vi.restoreAllMocks()
})

describe('桌面歌词页', () => {
  it('TestRendersKaraokeAndTranslation', () => {
    // 标题/歌手、当前行逐字染色、翻译行同步染色、下一行与时间都应正确展示
    const { push } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload())

    expect(screen.getByText('夜曲 · 周杰伦')).toBeInTheDocument()
    // 当前行 4 字、进度 50% → 2 个已唱字符
    const currentLine = container.querySelector('.desktop-lyrics-current')!
    expect(currentLine.querySelectorAll('.desktop-lyrics-char')).toHaveLength(4)
    expect(currentLine.querySelectorAll('.desktop-lyrics-char-sung')).toHaveLength(2)
    // 翻译行 8 字（含空格与英文），进度 50% → 4 个已唱字符
    const translationLine = container.querySelector('.desktop-lyrics-translation')!
    expect(translationLine.querySelectorAll('.desktop-lyrics-char-sung')).toHaveLength(4)
    expect(screen.getByText('下一句歌词')).toBeInTheDocument()
    expect(screen.getByText('01:05 / 03:47')).toBeInTheDocument()
  })

  it('TestHidesTranslationWhenEmpty', () => {
    // 无翻译时不渲染翻译行，避免空白占位
    const { push } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload({ currentTranslation: '' }))
    expect(container.querySelector('.desktop-lyrics-translation')).toBeNull()
  })

  it('TestShowsEmptyStateBeforeTrack', () => {
    // 尚未收到曲目载荷时展示空状态
    installBridge()
    render(<DesktopLyricsPage />)
    expect(screen.getByText('暂无播放内容')).toBeInTheDocument()
    expect(screen.getByText('桌面歌词')).toBeInTheDocument()
  })

  it('TestClickLyricsEnablesClickThrough', () => {
    // 非穿透模式下短按歌词（未超过拖动阈值）即开启穿透；已穿透时不重复发送
    const { push, toggleClickThrough } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload())
    const card = container.querySelector('.desktop-lyrics-card')!
    fireEvent.mouseDown(card, { clientX: 50, clientY: 50 })
    fireEvent.mouseUp(window, { clientX: 50, clientY: 50 })
    expect(toggleClickThrough).toHaveBeenCalledTimes(1)

    push(basePayload({ clickThrough: true }))
    fireEvent.mouseDown(card, { clientX: 50, clientY: 50 })
    fireEvent.mouseUp(window, { clientX: 50, clientY: 50 })
    expect(toggleClickThrough).toHaveBeenCalledTimes(1)
  })

  it('TestCardDragMovesWindowWithoutEnablingClickThrough', () => {
    // 按住歌词移动超过阈值：只移动窗口，不触发单击穿透
    const { push, moveWindowDrag, toggleClickThrough } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload())
    const card = container.querySelector('.desktop-lyrics-card')!

    fireEvent.mouseDown(card, { button: 0, clientX: 50, clientY: 50, screenX: 200, screenY: 200 })
    fireEvent.mouseMove(window, { clientX: 60, clientY: 52, screenX: 210, screenY: 202 })
    expect(moveWindowDrag).toHaveBeenLastCalledWith(210, 202)

    fireEvent.mouseUp(window, { clientX: 60, clientY: 52 })
    expect(toggleClickThrough).not.toHaveBeenCalled()
  })

  it('TestAnchorDragsWindow', () => {
    // 锚点按下进入拖动态并变蓝；移动/松开分别转发给主进程
    const { push, startWindowDrag, moveWindowDrag, endWindowDrag } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload())
    const anchor = container.querySelector('.desktop-lyrics-anchor') as HTMLElement

    fireEvent.mouseDown(anchor, { button: 0, clientX: 10, clientY: 10, screenX: 100, screenY: 100 })
    expect(startWindowDrag).toHaveBeenCalledWith(100, 100)
    expect(anchor.classList.contains('is-dragging')).toBe(true)

    fireEvent.mouseMove(window, { clientX: 60, clientY: 50, screenX: 150, screenY: 140 })
    expect(moveWindowDrag).toHaveBeenLastCalledWith(150, 140)

    fireEvent.mouseUp(window, { clientX: 60, clientY: 50 })
    expect(endWindowDrag).toHaveBeenCalledTimes(1)
    expect(anchor.classList.contains('is-dragging')).toBe(false)
  })

  it('TestUnsubscribesOnUnmount', () => {
    // 页面卸载时调用取消订阅，避免窗口重建后重复监听
    const { push, unsubscribe } = installBridge()
    const { unmount } = render(<DesktopLyricsPage />)
    push(basePayload())
    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('TestToolbarSendsPlaybackCommands', () => {
    // 工具栏三个播放按钮分别发送 prev/toggle/next；播放态决定中间按钮是暂停还是播放；
    // 工具栏左侧必须有拖动锚，用户不用猜哪里能拖窗
    const { push, sendCommand } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload())
    expect(container.querySelector('.desktop-lyrics-grip')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '上一首' }))
    fireEvent.click(screen.getByRole('button', { name: '暂停' }))
    fireEvent.click(screen.getByRole('button', { name: '下一首' }))
    expect(sendCommand.mock.calls).toEqual([['prev'], ['toggle'], ['next']])

    // 暂停态显示「播放」入口
    push(basePayload({ playing: false }))
    expect(screen.getByRole('button', { name: '播放' })).toBeInTheDocument()
  })

  it('TestShowsClickThroughState', () => {
    // 穿透开启：页面带穿透类名，工具栏保留且按钮变为「取消穿透」；
    // 已不再显示独立的「已穿透」徽标
    const { push, toggleClickThrough } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload({ clickThrough: true }))

    expect(screen.queryByRole('status')).toBeNull()
    expect(container.querySelector('.desktop-lyrics-page--click-through')).not.toBeNull()
    expect(container.querySelector('.desktop-lyrics-toolbar')).not.toBeNull()
    const cancel = screen.getByRole('button', { name: '取消穿透' })
    fireEvent.click(cancel)
    expect(toggleClickThrough).toHaveBeenCalledTimes(1)

    push(basePayload({ clickThrough: false }))
    expect(screen.getByRole('button', { name: '点击穿透' })).toBeInTheDocument()
  })

  it('TestTemporarilyCapturesMouseOverToolbar', () => {
    // 穿透模式下指针进入工具栏：临时暂停穿透让按钮可点；移出后恢复穿透
    const { push, setMousePassthrough } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload({ clickThrough: true }))
    const toolbar = container.querySelector('.desktop-lyrics-toolbar') as HTMLElement
    // jsdom 不做布局，手动给出工具栏矩形区域
    toolbar.getBoundingClientRect = () => ({
      left: 100,
      top: 10,
      right: 300,
      bottom: 40,
      width: 200,
      height: 30,
      x: 100,
      y: 10,
      toJSON: () => ({}),
    }) as DOMRect

    fireEvent.mouseMove(window, { clientX: 150, clientY: 20 })
    expect(setMousePassthrough).toHaveBeenLastCalledWith(false)
    fireEvent.mouseMove(window, { clientX: 20, clientY: 200 })
    expect(setMousePassthrough).toHaveBeenLastCalledWith(true)
  })

  it('TestVerticalLayoutAndConfig', () => {
    // 竖排：页面加竖排类名，歌词不再旋转容器，而是交给 CSS 竖排书写；
    // 隐藏项与字号/颜色变量都应生效
    const { push } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload({
      orientation: 'vertical',
      config: {
        ...baseConfig,
        fontSize: 32,
        color: 'yellow',
        showTranslation: false,
        showNext: false,
        showTime: false,
      },
    }))

    const page = container.querySelector('.desktop-lyrics-page')!
    expect(page.classList.contains('desktop-lyrics-page--vertical')).toBe(true)
    // 旋转容器已移除，竖排由 writing-mode 实现
    expect(container.querySelector('.desktop-lyrics-rotator')).toBeNull()
    expect(container.querySelector('.desktop-lyrics-card')).not.toBeNull()
    // 关闭的显示项不渲染
    expect(container.querySelector('.desktop-lyrics-translation')).toBeNull()
    expect(screen.queryByText('下一句歌词')).toBeNull()
    expect(screen.queryByText('01:05 / 03:47')).toBeNull()
    // 字号写入 CSS 变量，供样式计算使用
    expect((page as HTMLElement).style.getPropertyValue('--desktop-lyrics-font-size')).toBe('32px')
  })

  it('TestVerticalLayoutShowsThreeColumns', () => {
    // 竖排三列：歌名（不含歌手）、主歌词、翻译；下一行不渲染
    const { push } = installBridge()
    const { container } = render(<DesktopLyricsPage />)
    push(basePayload({ orientation: 'vertical' }))

    const title = container.querySelector('.desktop-lyrics-title')!
    expect(title).toHaveTextContent('夜曲')
    expect(title).not.toHaveTextContent('周杰伦')
    expect(container.querySelector('.desktop-lyrics-current')).not.toBeNull()
    expect(container.querySelector('.desktop-lyrics-translation')).not.toBeNull()
    expect(container.querySelector('.desktop-lyrics-next')).toBeNull()
  })

  it('TestSearchButtonOpensSearchWindow', () => {
    // 有当前曲目时，搜索按钮调用 preload 打开独立搜索窗
    const bridge = installBridge()
    render(<DesktopLyricsPage />)
    bridge.push(basePayload())
    fireEvent.click(screen.getByRole('button', { name: '搜索歌词' }))
    expect(bridge.openSearch).toHaveBeenCalledTimes(1)
  })

  it('TestSearchButtonDisabledWithoutTrack', () => {
    // 无曲目时禁用，避免打开空搜索窗
    const bridge = installBridge()
    render(<DesktopLyricsPage />)
    bridge.push(basePayload({
      path: '',
      title: '',
      artist: '',
      currentLyric: '',
      nextLyric: '',
      currentTranslation: '',
    }))
    expect(screen.getByRole('button', { name: '搜索歌词' })).toBeDisabled()
  })

  it('TestLayoutButtonSwitchesOrientation', () => {
    // 布局按钮写入设置：水平状态下点击切换为竖排
    const { push, updateSettings } = installBridge()
    render(<DesktopLyricsPage />)
    push(basePayload())
    fireEvent.click(screen.getByRole('button', { name: '切换为竖排' }))
    expect(updateSettings).toHaveBeenCalledWith({ orientation: 'vertical' })
  })

  it('TestOpensSettingsWindow', () => {
    // 设置按钮请求主进程打开独立设置窗
    const { push, openSettings } = installBridge()
    render(<DesktopLyricsPage />)
    push(basePayload())
    fireEvent.click(screen.getByRole('button', { name: '歌词设置' }))
    expect(openSettings).toHaveBeenCalledTimes(1)
  })
})
