// 视频均衡器测试：启用时给 <video> 挂独立音频链并应用设置、切换预设同步、
// 停用只做增益旁路（不销毁链）、关闭模态后释放上下文、未启用时不建链
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { PlayerProvider } from './PlayerContext'
import type { Track } from './PlayerContext'
import { EqualizerProvider, useEqualizer } from './EqualizerContext'
import { VideoModal } from './VideoModal'
import { EQ_STORAGE_KEY, presetGains } from './equalizer'

// 测试视频：与现有视频模态测试保持同一路径形态（含中文与空格）
const videoTrack: Track = { path: 'movies/片段 1.mp4', name: '片段 1.mp4', media: null }

// —— Web Audio 最小桩：记录上下文、滤波器与实际接入的媒体元素 ——

class FakeFilter {
  type = ''
  frequency = { value: 0 }
  Q = { value: 0 }
  gain = { value: 0 }
  connect() { return this }
  disconnect() { /* 未使用 */ }
}

class FakeGain {
  gain = { value: 1 }
  connect() { return this }
  disconnect() { /* 未使用 */ }
}

class FakeSource {
  connect() { return this }
  disconnect() { /* 未使用 */ }
}

// 记录所有创建的上下文，用于区分音乐链与视频链
let contexts: FakeAudioContext[] = []

class FakeAudioContext {
  state: AudioContextState = 'suspended'
  destination = {}
  filters: FakeFilter[] = []
  gains: FakeGain[] = []
  // 接入的媒体元素标签名（audio/video）：用于定位视频专属上下文
  mediaTags: string[] = []

  constructor() {
    contexts.push(this)
  }

  createMediaElementSource(el: HTMLMediaElement) {
    this.mediaTags.push(el.tagName.toLowerCase())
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

// 找到视频元素对应的上下文（音乐 <audio> 会另建一个）
function videoContext(): FakeAudioContext | undefined {
  return contexts.find((c) => c.mediaTags.includes('video'))
}

// 预置本机设置为「已启用 + 摇滚」：模拟用户上次开启过均衡器
function enableStoredEq() {
  localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify({
    enabled: true,
    preset: 'rock',
    gains: presetGains('rock'),
    preamp: 0,
  }))
}

// 渲染播放器 + 均衡器 Provider + 探针 + 视频模态
function renderVideo() {
  let eq: ReturnType<typeof useEqualizer> | null = null
  function Probe() {
    eq = useEqualizer()
    return null
  }
  const view = render(
    <PlayerProvider>
      <EqualizerProvider>
        <Probe />
        <VideoModal track={videoTrack} onClose={() => {}} />
      </EqualizerProvider>
    </PlayerProvider>,
  )
  return {
    view,
    get eq() { return eq! },
  }
}

beforeEach(() => {
  contexts = []
  vi.stubGlobal('AudioContext', FakeAudioContext as unknown as typeof AudioContext)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('视频均衡器', () => {
  it('TestVideoGetsOwnChainWhenEnabled', () => {
    // 均衡器已启用：打开视频即为该 <video> 建独立链，并按当前预设写入增益
    enableStoredEq()
    renderVideo()
    const ctx = videoContext()
    expect(ctx).toBeDefined()
    expect(ctx!.filters).toHaveLength(10)
    expect(ctx!.filters.map((f) => f.gain.value)).toEqual(presetGains('rock'))
    // 建链后立即恢复上下文，避免自动播放被策略挂起导致无声
    expect(ctx!.state).toBe('running')
  })

  it('TestPresetChangeSyncsToVideo', () => {
    // 关闭状态下打开视频：不建链（原生播放）
    const rp = renderVideo()
    expect(videoContext()).toBeUndefined()

    // 视频播放中启用均衡器：为当前视频补建链
    act(() => { rp.eq.setEnabled(true) })
    expect(videoContext()).toBeDefined()

    // 切换预设：视频链同步更新
    act(() => { rp.eq.selectPreset('jazz') })
    expect(videoContext()!.filters.map((f) => f.gain.value)).toEqual(presetGains('jazz'))
  })

  it('TestDisableBypassesKeepsVideoContext', () => {
    // 停用均衡器：增益归零旁路，但链必须保留（销毁会让 <video> 永久静音）
    enableStoredEq()
    const rp = renderVideo()
    const ctx = videoContext()!
    act(() => { rp.eq.setEnabled(false) })
    expect(ctx.filters.every((f) => f.gain.value === 0)).toBe(true)
    expect(ctx.state).not.toBe('closed')
  })

  it('TestUnmountClosesVideoContext', () => {
    // 关闭模态（组件卸载）：视频元素已移除，此时才关闭其上下文释放资源
    enableStoredEq()
    const rp = renderVideo()
    const ctx = videoContext()!
    rp.view.unmount()
    expect(ctx.state).toBe('closed')
  })

  it('TestDisabledAttachesNothing', () => {
    // 均衡器未启用：视频与音乐都不建链，播放完全走原生路径
    renderVideo()
    expect(contexts).toHaveLength(0)
  })
})
