// 歌词设置页测试：验证读取回填、单项修改提交与无桌面桥时的提示。
// 通过伪造 window.lyricsDesktop 模拟预加载桥，不依赖真实 Electron 环境。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DesktopLyricsSettingsPage } from './DesktopLyricsSettingsPage'
import type { LyricsConfig } from './lyricsBridge'

// 基准配置：与主进程默认值一致，用例按需覆盖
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

// 构造设置窗桥接桩：getSettings 立即返回初始配置，updateSettings 返回合并后的配置
function installBridge(initial: LyricsConfig = baseConfig) {
  const getSettings = vi.fn(async () => initial)
  const updateSettings = vi.fn(async (patch: Partial<LyricsConfig>) => ({ ...initial, ...patch }))
  window.lyricsDesktop = {
    onRender: () => () => {},
    toggleClickThrough: vi.fn(),
    sendCommand: vi.fn(),
    openSettings: vi.fn(),
    setMousePassthrough: vi.fn(),
    startWindowDrag: vi.fn(),
    moveWindowDrag: vi.fn(),
    endWindowDrag: vi.fn(),
    getSettings,
    updateSettings,
    openSearch: vi.fn(),
    refreshLyrics: vi.fn(),
    closeWindow: vi.fn(),
  }
  return { getSettings, updateSettings }
}

// 每个用例后清空桥接桩，避免用例间串扰
afterEach(() => {
  delete window.lyricsDesktop
  vi.restoreAllMocks()
})

describe('歌词设置页', () => {
  it('TestLoadsSettingsIntoForm', async () => {
    // 读取成功后表单回填当前字号与透明度
    installBridge({ ...baseConfig, fontSize: 32, opacity: 0.8 })
    render(<DesktopLyricsSettingsPage />)

    const fontSize = await screen.findByLabelText('字号')
    expect((fontSize as HTMLInputElement).value).toBe('32')
    // 输入框草稿在配置回填后的副作用里同步，等待其与生效字号一致
    await waitFor(() => {
      expect((screen.getByLabelText('字号数值') as HTMLInputElement).value).toBe('32')
    })
    expect((screen.getByLabelText('不透明度') as HTMLInputElement).value).toBe('80')
  })

  it('TestUpdatesFontSize', async () => {
    // 拖动字号滑杆立即提交新字号
    const { updateSettings } = installBridge()
    render(<DesktopLyricsSettingsPage />)
    const fontSize = await screen.findByLabelText('字号')
    fireEvent.change(fontSize, { target: { value: '36' } })
    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith({ fontSize: 36 }))
  })

  it('TestUpdatesFontSizeByManualInput', async () => {
    // 手动输入字号：失焦后提交，支持超过滑杆原上限 48 的值
    const { updateSettings } = installBridge()
    render(<DesktopLyricsSettingsPage />)
    const numberInput = await screen.findByLabelText('字号数值')
    fireEvent.change(numberInput, { target: { value: '120' } })
    fireEvent.blur(numberInput)
    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith({ fontSize: 120 }))
  })

  it('TestClampsManualFontSize', async () => {
    // 越界输入收敛到 12~200：999 取 200，非法空串回退当前值且不提交
    const { updateSettings } = installBridge()
    render(<DesktopLyricsSettingsPage />)
    const numberInput = await screen.findByLabelText('字号数值')

    fireEvent.change(numberInput, { target: { value: '999' } })
    fireEvent.blur(numberInput)
    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith({ fontSize: 200 }))

    fireEvent.change(numberInput, { target: { value: '' } })
    fireEvent.blur(numberInput)
    expect((numberInput as HTMLInputElement).value).toBe('200')
    expect(updateSettings).toHaveBeenCalledTimes(1)
  })

  it('TestUpdatesColorAndLayout', async () => {
    // 颜色色块与布局分段按钮分别提交对应字段
    const { updateSettings } = installBridge()
    render(<DesktopLyricsSettingsPage />)
    await screen.findByLabelText('字号')

    fireEvent.click(screen.getByRole('button', { name: '颜色：浅黄' }))
    expect(updateSettings).toHaveBeenCalledWith({ color: 'yellow' })

    fireEvent.click(screen.getByRole('button', { name: '垂直' }))
    expect(updateSettings).toHaveBeenCalledWith({ orientation: 'vertical' })
  })

  it('TestShowsHintWithoutDesktopBridge', async () => {
    // Web 环境没有歌词桥：页面给出明确提示，而不是空白
    render(<DesktopLyricsSettingsPage />)
    expect(await screen.findByText('请在桌面应用中打开此页面')).toBeInTheDocument()
  })
})
