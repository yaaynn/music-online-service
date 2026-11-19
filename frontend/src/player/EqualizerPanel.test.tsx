// 均衡器面板测试：用最小 AudioContext 桩验证启用建图、预设/拖动、旁路、
// 预增益、持久化、重置与 Esc 关闭
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { PlayerProvider } from './PlayerContext'
import { EqualizerProvider, useEqualizer } from './EqualizerContext'
import { EqualizerPanel } from './EqualizerPanel'
import { EQ_STORAGE_KEY, presetGains } from './equalizer'

// —— Web Audio 最小桩：只实现被调用到的接口，记录创建次数与节点参数 ——

// 峰值滤波器桩：记录增益供断言
class FakeFilter {
  type = ''
  frequency = { value: 0 }
  Q = { value: 0 }
  gain = { value: 0 }
  connect() { return this }
  disconnect() { /* 未使用 */ }
}

// 增益节点桩（预增益）
class FakeGain {
  gain = { value: 1 }
  connect() { return this }
  disconnect() { /* 未使用 */ }
}

// 媒体源节点桩
class FakeSource {
  connect() { return this }
  disconnect() { /* 未使用 */ }
}

// 记录所有创建的上下文，便于断言"只建一次图"
let contexts: FakeAudioContext[] = []

// AudioContext 桩：默认挂起，resume 后变为 running
class FakeAudioContext {
  state: AudioContextState = 'suspended'
  destination = {}
  filters: FakeFilter[] = []
  gains: FakeGain[] = []
  // createMediaElementSource 的调用次数：用于确认没有被重复建源
  sourceCount = 0

  constructor() {
    contexts.push(this)
  }

  createMediaElementSource() {
    this.sourceCount += 1
    return new FakeSource()
  }

  createBiquadFilter() {
    const filter = new FakeFilter()
    this.filters.push(filter)
    return filter
  }

  createGain() {
    const gain = new FakeGain()
    this.gains.push(gain)
    return gain
  }

  resume() {
    this.state = 'running'
    return Promise.resolve()
  }

  close() {
    this.state = 'closed'
    return Promise.resolve()
  }
}

// 安装 AudioContext 桩（每个用例前重置记录）
function stubAudioContext() {
  vi.stubGlobal('AudioContext', FakeAudioContext as unknown as typeof AudioContext)
}

// 渲染播放器 + 均衡器 Provider + 面板，并用探针暴露上下文操作
function renderEq() {
  let latest: ReturnType<typeof useEqualizer> | null = null
  function Probe() {
    latest = useEqualizer()
    return null
  }
  render(
    <PlayerProvider>
      <EqualizerProvider>
        <Probe />
        <EqualizerPanel />
      </EqualizerProvider>
    </PlayerProvider>,
  )
  return { get eq() { return latest! } }
}

// 打开面板并启用均衡器（建图发生在启用手势内）
function openAndEnable(rp: ReturnType<typeof renderEq>) {
  act(() => { rp.eq.openPanel() })
  fireEvent.click(screen.getByLabelText('启用均衡器'))
}

beforeEach(() => {
  contexts = []
  stubAudioContext()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('均衡器面板', () => {
  it('TestEnableCreatesGraphOnceAndResumes', () => {
    const rp = renderEq()
    // 未打开时不渲染对话框
    expect(screen.queryByRole('dialog', { name: '均衡器' })).not.toBeInTheDocument()

    openAndEnable(rp)
    expect(screen.getByRole('dialog', { name: '均衡器' })).toBeInTheDocument()
    // 启用时创建一次上下文与媒体源，并恢复上下文（避免被自动播放策略挂起无声）
    expect(contexts).toHaveLength(1)
    expect(contexts[0].sourceCount).toBe(1)
    expect(contexts[0].filters).toHaveLength(10)
    expect(contexts[0].state).toBe('running')

    // 停用再启用：复用同一音频图，不重复创建源
    fireEvent.click(screen.getByLabelText('启用均衡器'))
    fireEvent.click(screen.getByLabelText('启用均衡器'))
    expect(contexts).toHaveLength(1)
    expect(contexts[0].sourceCount).toBe(1)
  })

  it('TestPresetAppliesToSlidersAndFilters', () => {
    const rp = renderEq()
    openAndEnable(rp)
    fireEvent.change(screen.getByLabelText('均衡器预设'), { target: { value: 'rock' } })
    const rock = presetGains('rock')
    // 滑块显示预设值，滤波器节点同步写入
    expect((screen.getByRole('slider', { name: '31 Hz' }) as HTMLInputElement).value)
      .toBe(String(rock[0]))
    expect(contexts[0].filters.map((f) => f.gain.value)).toEqual(rock)
  })

  it('TestBandChangeMarksCustom', () => {
    const rp = renderEq()
    openAndEnable(rp)
    fireEvent.change(screen.getByRole('slider', { name: '1k Hz' }), { target: { value: '5' } })
    // 手动调整后预设变为「自定义」，节点增益同步
    expect(screen.getByLabelText('均衡器预设')).toHaveValue('custom')
    expect((screen.getByRole('slider', { name: '1k Hz' }) as HTMLInputElement).value).toBe('5')
    expect(contexts[0].filters[5].gain.value).toBe(5)
  })

  it('TestDisableBypassesWithoutRecreatingGraph', () => {
    const rp = renderEq()
    openAndEnable(rp)
    fireEvent.change(screen.getByLabelText('均衡器预设'), { target: { value: 'bass' } })
    // 关闭：增益归零做旁路，预增益恢复 1，图仍复用
    fireEvent.click(screen.getByLabelText('启用均衡器'))
    expect(contexts[0].filters.every((f) => f.gain.value === 0)).toBe(true)
    expect(contexts[0].gains[0].gain.value).toBe(1)
    expect(contexts[0].sourceCount).toBe(1)
    // 未启用时频段与预设控件禁用
    expect(screen.getByRole('slider', { name: '31 Hz' })).toBeDisabled()
    expect(screen.getByLabelText('均衡器预设')).toBeDisabled()
  })

  it('TestPreampAppliesGain', () => {
    const rp = renderEq()
    openAndEnable(rp)
    fireEvent.change(screen.getByRole('slider', { name: '预增益' }), { target: { value: '-6' } })
    // -6dB 约等于 0.501 线性增益
    expect(contexts[0].gains[0].gain.value).toBeCloseTo(0.501, 2)
  })

  it('TestPreampAllowsBoost', () => {
    const rp = renderEq()
    openAndEnable(rp)
    const slider = screen.getByRole('slider', { name: '预增益' }) as HTMLInputElement
    // 滑块范围为 ±12：正值可整体提升
    expect(slider.max).toBe('12')
    expect(slider.min).toBe('-12')
    fireEvent.change(slider, { target: { value: '6' } })
    // +6dB 约等于 2.0 线性增益
    expect(contexts[0].gains[0].gain.value).toBeCloseTo(2, 1)
  })

  it('TestAddedPresetsAvailable', () => {
    // 扩展预设全部出现在下拉列表中
    const rp = renderEq()
    act(() => { rp.eq.openPanel() })
    for (const label of ['电子', '嘻哈', '民谣', '重金属', '夜间']) {
      expect(screen.getByRole('option', { name: label })).toBeInTheDocument()
    }
  })

  it('TestWheelAdjustsBand', () => {
    // 滚轮在滑块上微调：上滚 +1dB、下滚 -1dB，并转为自定义预设
    const rp = renderEq()
    openAndEnable(rp)
    const slider = screen.getByRole('slider', { name: '31 Hz' }) as HTMLInputElement
    fireEvent.wheel(slider, { deltaY: -120 })
    expect(slider.value).toBe('1')
    fireEvent.wheel(slider, { deltaY: 120 })
    expect(slider.value).toBe('0')
    expect(screen.getByLabelText('均衡器预设')).toHaveValue('custom')
  })

  it('TestTickClickSetsValue', () => {
    // 点击右侧刻度直接设置：最大值、负值都精确生效并同步到滤波器
    const rp = renderEq()
    openAndEnable(rp)
    const slider = screen.getByRole('slider', { name: '31 Hz' }) as HTMLInputElement
    fireEvent.click(screen.getByRole('button', { name: '31 Hz 设为 +10 dB' }))
    expect(slider.value).toBe('10')
    expect(contexts[0].filters[0].gain.value).toBe(10)
    fireEvent.click(screen.getByRole('button', { name: '31 Hz 设为 -12 dB' }))
    expect(slider.value).toBe('-12')
    expect(contexts[0].filters[0].gain.value).toBe(-12)
  })

  it('TestPreampTickClick', () => {
    // 预增益刻度同样可点击：+5dB → 约 1.78 倍线性增益
    const rp = renderEq()
    openAndEnable(rp)
    fireEvent.click(screen.getByRole('button', { name: '预增益设为 +5 dB' }))
    expect((screen.getByRole('slider', { name: '预增益' }) as HTMLInputElement).value).toBe('5')
    expect(contexts[0].gains[0].gain.value).toBeCloseTo(1.778, 2)
  })

  it('TestTicksDisabledWhenOff', () => {
    // 未启用时频段与预增益刻度不可点击
    const rp = renderEq()
    act(() => { rp.eq.openPanel() })
    expect(screen.getByRole('button', { name: '31 Hz 设为 0 dB' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '预增益设为 0 dB' })).toBeDisabled()
  })

  it('TestPersistsSettingsLocally', () => {
    const rp = renderEq()
    openAndEnable(rp)
    fireEvent.change(screen.getByLabelText('均衡器预设'), { target: { value: 'jazz' } })
    // 设置写入本地存储，且带启用态与预设标识
    const saved = JSON.parse(localStorage.getItem(EQ_STORAGE_KEY)!) as {
      enabled: boolean; preset: string; gains: number[]
    }
    expect(saved.enabled).toBe(true)
    expect(saved.preset).toBe('jazz')
    expect(saved.gains).toEqual(presetGains('jazz'))
  })

  it('TestResetRestoresFlat', () => {
    const rp = renderEq()
    openAndEnable(rp)
    fireEvent.change(screen.getByRole('slider', { name: '62 Hz' }), { target: { value: '7' } })
    fireEvent.change(screen.getByRole('slider', { name: '预增益' }), { target: { value: '-9' } })
    fireEvent.click(screen.getByRole('button', { name: '重置' }))
    // 重置后平直、预增益 0，但启用态不变
    expect(screen.getByLabelText('均衡器预设')).toHaveValue('flat')
    expect((screen.getByRole('slider', { name: '62 Hz' }) as HTMLInputElement).value).toBe('0')
    expect((screen.getByRole('slider', { name: '预增益' }) as HTMLInputElement).value).toBe('0')
    expect(rp.eq.settings.enabled).toBe(true)
  })

  it('TestEscapeClosesPanel', () => {
    const rp = renderEq()
    act(() => { rp.eq.openPanel() })
    expect(screen.getByRole('dialog', { name: '均衡器' })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '均衡器' })).not.toBeInTheDocument()
  })
})
