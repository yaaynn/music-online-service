// 播放器上下文测试：换源播放、队列推进（顺序/循环/随机）、播放暂停交替与错误兜底
// 音频元素的真实行为依赖 setup.ts 中的 HTMLMediaElement 桩（play/pause/load 空实现），
// 调用记录通过 vi.spyOn 包裹桩获得；属性赋值（src/currentTime）直接读元素属性断言
import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadUrl } from '../api/files'
import type { MediaInfo } from '../api/files'
import { streamUrl } from '../api/media'
import { PlayerProvider, usePlayer } from './PlayerContext'
import { PlayerBar } from './PlayerBar'
import type { Track } from './PlayerContext'

// 构造标签信息（专辑/封面缺省为零值）
function mediaOf(title: string, artist: string): MediaInfo {
  return { title, artist, album: '', hasCover: false }
}

// 两首测试曲目（对象同一性在断言中使用，保持模块级常量）
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A') }
const trackB: Track = { path: 'b.mp3', name: 'b.mp3', media: mediaOf('标题B', '歌手B') }

// 渲染 PlayerProvider + 探针：探针在每次渲染时把最新上下文值写入 latest，
// 测试经返回对象的 player getter 读取（注意：不可解构，否则 getter 只求值一次、读到旧闭包）；
// withBar 为 true 时额外挂载底部播放条，便于断播控按钮的无障碍文案
function renderPlayer(withBar = false): { player: ReturnType<typeof usePlayer> } {
  let latest: ReturnType<typeof usePlayer> | null = null
  function Probe() {
    const player = usePlayer()
    latest = player
    return null
  }
  render(
    <PlayerProvider>
      <Probe />
      {withBar && <PlayerBar />}
    </PlayerProvider>,
  )
  return { get player() { return latest! } }
}

describe('播放器上下文', () => {
  afterEach(() => {
    // 恢复被 spyOn 的原型方法（play/pause/Math.random），避免用例间串扰
    vi.restoreAllMocks()
  })

  it('TestPlaySetsSource', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    // 隐藏 audio 元素的源被设置为第一曲的流地址（原始相对路径形态）
    const audio = document.querySelector('audio')
    expect(audio).not.toBeNull()
    expect(audio!.getAttribute('src')).toBe(streamUrl(trackA.path))
    // 播放被真正发起
    expect(playSpy).toHaveBeenCalled()
    // 当前曲目为起始曲（对象同一性）
    expect(rp.player.current).toBe(trackA)
  })

  it('TestNextOrdered', () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    // 顺序模式：前进到下一曲
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackB)
    // 队尾再 next：current 不变且停止播放（ordered 不绕回）
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackB)
    expect(rp.player.playing).toBe(false)
  })

  it('TestNextOrderedTailPausesAudio', () => {
    const rp = renderPlayer(true)
    act(() => { rp.player.play([trackA, trackB], 0) })
    const audio = document.querySelector('audio')!
    // 用实例级桩模拟真实播放状态（setup 中的原型桩不会维护 paused）：
    // play 置为播放中，pause 置为已暂停
    let paused = false
    Object.defineProperty(audio, 'paused', { configurable: true, get: () => paused })
    audio.play = () => { paused = false; return Promise.resolve() }
    audio.pause = () => { paused = true }
    // 播放中：底栏按钮文案为"暂停"
    expect(screen.getByRole('button', { name: '暂停' })).toBeInTheDocument()
    // 前进到队尾后再次 next：顺序模式就地停止
    act(() => { rp.player.next() })
    act(() => { rp.player.next() })
    // 音频元素必须真正暂停，而不只是 UI 状态复位
    expect(document.querySelector('audio')!.paused).toBe(true)
    // 底栏按钮文案回到"播放"
    expect(screen.getByRole('button', { name: '播放' })).toBeInTheDocument()
  })

  it('TestNextLoop', () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.next() }) // → B（队尾）
    act(() => { rp.player.setMode('loop') })
    // 循环模式：队尾绕回队首
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackA)
  })

  it('TestNextShuffle', () => {
    // 固定随机数：random()=0 → 随机下标 floor(0*2)=0，即队列第 0 首
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0)
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.next() }) // 顺序模式先走到队尾 B
    act(() => { rp.player.setMode('shuffle') })
    // 随机模式：队尾 next → 命中 queue[0]
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackA)
    randomSpy.mockRestore()
  })

  it('TestToggle', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    const rp = renderPlayer()
    // play() 启播：play 第 1 次调用
    act(() => { rp.player.play([trackA], 0) })
    expect(playSpy).toHaveBeenCalledTimes(1)
    // toggle → 暂停
    act(() => { rp.player.toggle() })
    expect(pauseSpy).toHaveBeenCalledTimes(1)
    // 再 toggle → 恢复播放
    act(() => { rp.player.toggle() })
    expect(playSpy).toHaveBeenCalledTimes(2)
  })

  it('TestPlayErrorHint', () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA], 0) })
    const audio = document.querySelector('audio')!
    // 模拟媒体加载/解码失败：对 audio 元素派发原生 error 事件
    act(() => { audio.dispatchEvent(new Event('error')) })
    // 上下文记录出错曲目
    expect(rp.player.playError).toBe(trackA)
    // UI 提示包含固定文案，且出现指向下载接口的链接兜底（不吞错）
    expect(screen.getByText(/该格式无法在线播放/)).toBeInTheDocument()
    const link = screen.getByRole('link', { name: '下载该文件' })
    expect(link).toHaveAttribute('href', downloadUrl(trackA.path))
  })

  it('TestPlayRejectionSilent', async () => {
    // 覆盖 setup 桩的返回值：让 play() 返回被拒绝的 Promise，
    // 模拟真实浏览器对不支持格式抛 NotSupportedError 的行为
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(new Error('NotSupportedError'))
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA], 0) })
    // 等待微任务队列清空：若 play() 的拒绝未被 catch（旧实现 void 丢弃），
    // 这里会以未处理拒绝的形式被 vitest 捕获并导致本用例失败
    await Promise.resolve()
    const audio = document.querySelector('audio')!
    // 真实浏览器中 play() reject 时元素同时派发 error 事件，此处模拟触发兜底路径
    act(() => { audio.dispatchEvent(new Event('error')) })
    // 兜底生效：出错曲目被记录、播放态复位（不会停留在"暂停可续播"假象）
    expect(rp.player.playError).toBe(trackA)
    expect(rp.player.playing).toBe(false)
  })
})
