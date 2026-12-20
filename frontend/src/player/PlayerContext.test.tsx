// 播放器上下文测试：换源播放、队列推进（顺序/循环/随机）、播放暂停交替与错误兜底
// 音频元素的真实行为依赖 setup.ts 中的 HTMLMediaElement 桩（play/pause/load 空实现），
// 调用记录通过 vi.spyOn 包裹桩获得；属性赋值（src/currentTime）直接读元素属性断言
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { downloadUrl } from '../api/files'
import type { MediaInfo } from '../api/files'
import { streamUrl } from '../api/media'
import { PlayerProvider, usePlayer } from './PlayerContext'
import { FavoritesProvider } from '../collection/FavoritesContext'
import { PlayerBar } from './PlayerBar'
import type { Track } from './PlayerContext'
import { server } from '../test/msw-handlers'
import { ApeFetchError, decodeApeToWavUrl } from './apeDecode'
import { AUTO_SKIP_STORAGE_KEY } from './state'

// APE 解码在播放器测试中统一 mock：避免 jsdom 内实例化 WASM 解码器
vi.mock('./apeDecode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./apeDecode')>()
  return { ...actual, decodeApeToWavUrl: vi.fn() }
})
const decodeApeMock = vi.mocked(decodeApeToWavUrl)

// 构造标签信息（专辑/封面缺省为零值）
function mediaOf(title: string, artist: string): MediaInfo {
  return { title, artist, album: '', hasCover: false, duration: 0 }
}

// 两首测试曲目（对象同一性在断言中使用，保持模块级常量）
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A') }
const trackB: Track = { path: 'b.mp3', name: 'b.mp3', media: mediaOf('标题B', '歌手B') }
// 第三首曲目：用于验证移除中间/队尾曲目时的下标收敛行为
const trackC: Track = { path: 'c.mp3', name: 'c.mp3', media: mediaOf('标题C', '歌手C') }

// 读取播放器持久化内容（测试断言辅助；键名与实现契约保持一致）
function readSaved(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem('mos:player')!) as Record<string, unknown>
}

// 预置播放器持久化内容：模拟刷新前一刻的状态，字符串原样写入（用于损坏 JSON 场景）
function presetSaved(data: unknown): void {
  localStorage.setItem('mos:player', typeof data === 'string' ? data : JSON.stringify(data))
}

// 渲染 PlayerProvider + 探针：探针在每次渲染时把最新上下文值写入 latest，
// 测试经返回对象的 player getter 读取（注意：不可解构，否则 getter 只求值一次、读到旧闭包）；
// withBar 为 true 时额外挂载底部播放条，便于断播控按钮的无障碍文案；
// PlayerBar 内部使用 useNavigate，故统一包一层 MemoryRouter 提供路由上下文
function renderPlayer(withBar = false): { player: ReturnType<typeof usePlayer> } {
  let latest: ReturnType<typeof usePlayer> | null = null
  function Probe() {
    const player = usePlayer()
    latest = player
    return null
  }
  render(
    <MemoryRouter>
      <PlayerProvider>
        {/* 底部播放条包含收藏按钮，需要收藏上下文 */}
        <FavoritesProvider>
          <Probe />
          {withBar && <PlayerBar />}
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
  )
  return { get player() { return latest! } }
}

// 推进切歌防抖：等待 200ms 到期并让新播放对象完成创建
async function advanceSwitch(ms = 220): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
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

  it('TestRelocatePathsFollowsRenameAndDirectoryMove', () => {
    const rp = renderPlayer()
    // 队列构成：被改名文件、位于被移动目录内的文件、以及前缀相似但不属于该目录的文件
    const nested: Track = { path: '专辑/1.mp3', name: '1.mp3', media: null }
    const sibling: Track = { path: '专辑2/2.mp3', name: '2.mp3', media: null }
    act(() => { rp.player.play([trackA, nested, sibling], 0) })

    // 单文件重命名：仅命中项改写，当前曲目与音频源同步到新路径
    act(() => { rp.player.relocatePaths('a.mp3', 'a-改名.mp3') })
    expect(rp.player.queue.map((t) => t.path))
      .toEqual(['a-改名.mp3', '专辑/1.mp3', '专辑2/2.mp3'])
    expect(rp.player.current?.path).toBe('a-改名.mp3')
    expect(document.querySelector('audio')!.getAttribute('src')).toBe(streamUrl('a-改名.mp3'))

    // 目录移动：目录前缀下的项全部跟随；"专辑2" 前缀相似但不受影响
    act(() => { rp.player.relocatePaths('专辑', '新目录') })
    expect(rp.player.queue.map((t) => t.path))
      .toEqual(['a-改名.mp3', '新目录/1.mp3', '专辑2/2.mp3'])

    // 未命中的移动不改变队列
    act(() => { rp.player.relocatePaths('无关目录', '其他目录') })
    expect(rp.player.queue.map((t) => t.path))
      .toEqual(['a-改名.mp3', '新目录/1.mp3', '专辑2/2.mp3'])

    // 持久化快照同步更新，刷新后仍指向新路径
    expect((readSaved().queue as Array<{ path: string }>).map((t) => t.path))
      .toEqual(['a-改名.mp3', '新目录/1.mp3', '专辑2/2.mp3'])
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

  it('TestNextOrderedTailPausesAudio', async () => {
    const rp = renderPlayer(true)
    act(() => { rp.player.play([trackA, trackB], 0) })
    // 前进到队尾：切歌走 200ms 防抖，等新音频对象创建完成
    act(() => { rp.player.next() })
    await advanceSwitch()
    const audio = document.querySelector('audio')!
    // 用实例级桩模拟真实播放状态（setup 中的原型桩不会维护 paused）：
    // play 置为播放中，pause 置为已暂停
    let paused = false
    Object.defineProperty(audio, 'paused', { configurable: true, get: () => paused })
    audio.play = () => { paused = false; return Promise.resolve() }
    audio.pause = () => { paused = true }
    // 播放中：底栏按钮文案为"暂停"
    expect(screen.getByRole('button', { name: '暂停' })).toBeInTheDocument()
    // 队尾再次 next：顺序模式就地停止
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

  it('TestSingleLoopManualNextPrev', () => {
    // 单曲循环下手动切歌仍正常前进/后退，并在首尾循环
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.setMode('single') })
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackB)
    act(() => { rp.player.next() }) // 队尾 → 队首
    expect(rp.player.current).toBe(trackA)
    act(() => { rp.player.prev() }) // 队首 → 队尾
    expect(rp.player.current).toBe(trackB)
  })

  it('TestSingleLoopReplaysOnEnded', () => {
    // 自然播完：单曲循环重播当前曲，而不是切到下一首
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.setMode('single') })
    const audio = document.querySelector('audio')!
    const callsBefore = playSpy.mock.calls.length

    act(() => { audio.dispatchEvent(new Event('ended')) })
    expect(rp.player.current).toBe(trackA)
    // 重新走了一次播放流程，证明确实重播而不是停在结束态
    expect(playSpy.mock.calls.length).toBe(callsBefore + 1)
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

  it('TestShufflePrevUsesHistory', () => {
    // 随机 next 记录当前曲；prev 只按历史回退，不再随机
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    act(() => { rp.player.setMode('shuffle') })
    // 0.99 * 3 → 下标 2，即从 A 随机到 C
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackC)

    randomSpy.mockClear()
    act(() => { rp.player.prev() })
    // 回到随机前正在播放的 A，且全程没有再次调用随机数
    expect(rp.player.current).toBe(trackA)
    expect(randomSpy).not.toHaveBeenCalled()

    // 历史已空：再按上一曲保持当前曲，不退化为随机
    act(() => { rp.player.prev() })
    expect(rp.player.current).toBe(trackA)
    expect(randomSpy).not.toHaveBeenCalled()
    randomSpy.mockRestore()
  })

  it('TestShufflePrevWalksBackInOrder', () => {
    // 连续随机两次后，prev 应按相反顺序逐首回退
    const randomSpy = vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0.99) // 第 1 次：A → C
      .mockReturnValueOnce(0.34) // 第 2 次：C → B
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    act(() => { rp.player.setMode('shuffle') })
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackC)
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackB)

    act(() => { rp.player.prev() })
    expect(rp.player.current).toBe(trackC)
    act(() => { rp.player.prev() })
    expect(rp.player.current).toBe(trackA)
    randomSpy.mockRestore()
  })

  it('TestShufflePrevWithEmptyHistoryKeepsCurrent', () => {
    // 从未随机切过歌：历史为空，上一曲不动作
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    act(() => { rp.player.setMode('shuffle') })
    act(() => { rp.player.prev() })
    expect(rp.player.current).toBe(trackA)
    expect(randomSpy).not.toHaveBeenCalled()
    randomSpy.mockRestore()
  })

  it('TestShuffleHistoryClearedOnModeChange', () => {
    // 切出随机模式后历史清空，再切回随机也不会退回旧曲目
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    act(() => { rp.player.setMode('shuffle') })
    act(() => { rp.player.next() })
    expect(rp.player.current).toBe(trackC)

    act(() => { rp.player.setMode('loop') })
    act(() => { rp.player.setMode('shuffle') })
    act(() => { rp.player.prev() })
    expect(rp.player.current).toBe(trackC)
    randomSpy.mockRestore()
  })

  it('TestShuffleHistorySkipsRemovedTracks', () => {
    // 历史中的曲目被移出队列后，上一曲跳过它而不是换到错误位置
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    act(() => { rp.player.setMode('shuffle') })
    act(() => { rp.player.next() }) // A → C，历史记录 A
    expect(rp.player.current).toBe(trackC)

    act(() => { rp.player.removeAt(0) }) // 移出 A
    act(() => { rp.player.prev() })
    // 历史中的 A 已不在队列：保持当前曲 C
    expect(rp.player.current).toBe(trackC)
    randomSpy.mockRestore()
  })

  it('TestShuffleManualPickAddsHistory', () => {
    // 同一队列内手动点歌也记入历史，上一曲可回到手动点歌前的那首
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    act(() => { rp.player.setMode('shuffle') })
    act(() => { rp.player.play(rp.player.queue, 1) })
    expect(rp.player.current).toBe(trackB)
    act(() => { rp.player.prev() })
    expect(rp.player.current).toBe(trackA)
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

  it('TestStopResetsPositionAndKeepsTrack', () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    const audio = document.querySelector('audio')!
    // 模拟已播到 42s：写回 currentTime 并派发 timeupdate 让上下文同步进度
    act(() => {
      audio.currentTime = 42
      audio.dispatchEvent(new Event('timeupdate'))
    })
    expect(rp.player.position).toBe(42)
    act(() => { rp.player.stop() })
    // 停止 = 暂停 + 进度归零：音频真正暂停，当前曲目与整个队列保持不变
    expect(pauseSpy).toHaveBeenCalledTimes(1)
    expect(audio.currentTime).toBe(0)
    expect(rp.player.position).toBe(0)
    expect(rp.player.playing).toBe(false)
    expect(rp.player.current).toBe(trackA)
    expect(rp.player.queue).toEqual([trackA, trackB])
  })

  it('TestPlayErrorHint', async () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA], 0) })
    const audio = document.querySelector('audio')!
    // 模拟媒体加载/解码失败：对 audio 元素派发原生 error 事件
    act(() => { audio.dispatchEvent(new Event('error')) })
    // 错误类型经 HEAD 探测后确定：默认探测为 200，走格式错误兜底
    await waitFor(() => { expect(rp.player.playError).toBe(trackA) })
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
    await waitFor(() => { expect(rp.player.playError).toBe(trackA) })
    expect(rp.player.playing).toBe(false)
  })

  it('TestMissingFileKeepsQueueAndShowsNotice', async () => {
    // HEAD 探测返回 404：模拟文件被删除或移动（例如重构了目录结构）
    server.use(http.head('*/api/media/stream', () => new HttpResponse(null, { status: 404 })))
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    const audio = document.querySelector('audio')!
    act(() => { audio.dispatchEvent(new Event('error')) })

    await waitFor(() => { expect(rp.player.missingNotice).toBe(trackA) })
    // 按用户选择只提示不移除：队列、当前曲目与持久化内容均保持原样
    expect(rp.player.queue).toEqual([trackA, trackB])
    expect(rp.player.current).toBe(trackA)
    expect(rp.player.playing).toBe(false)
    expect(rp.player.playError).toBeNull()
    expect(readSaved().index).toBe(0)
    expect((readSaved().queue as Track[]).map((t) => t.path)).toEqual(['a.mp3', 'b.mp3'])

    // 提示包含文件名与完整路径，便于定位文件被移动到了哪里
    expect(screen.getByText(/文件已不存在/)).toBeInTheDocument()
    expect(screen.getByText(/a\.mp3/)).toBeInTheDocument()
    // 不再误报为格式问题
    expect(screen.queryByText(/该格式无法在线播放/)).not.toBeInTheDocument()

    // 关闭提示只清提示，队列仍保持原样
    act(() => { rp.player.dismissMissing() })
    expect(rp.player.missingNotice).toBeNull()
    expect(rp.player.queue).toEqual([trackA, trackB])
  })
})

// 队列持久化与移除操作的测试：验证 localStorage 写入/恢复、节流以及 removeAt/clearQueue 语义
describe('播放器队列持久化与移除', () => {
  afterEach(() => {
    // 恢复 spyOn 的原型方法并关闭假定时器，避免用例间串扰（localStorage 由全局 setup 清理）
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('TestPersistQueueImmediately', () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    // 队列/下标/模式变化立即落盘，内容恰好为三个字段（进度不入库）
    const saved = readSaved()
    expect(Object.keys(saved).sort()).toEqual(['index', 'mode', 'queue'])
    expect(saved.index).toBe(0)
    expect(saved.mode).toBe('ordered')
    expect((saved.queue as Track[]).map((t) => t.path)).toEqual(['a.mp3', 'b.mp3'])
    // 模式变化立即写入
    act(() => { rp.player.setMode('loop') })
    expect(readSaved().mode).toBe('loop')
    // 下标变化（切换下一曲）立即写入
    act(() => { rp.player.next() })
    expect(readSaved().index).toBe(1)
  })

  it('TestRestoreFromStorageWithoutAutoplay', () => {
    // 预置刷新前的状态：当前曲为 B、模式 loop（旧快照里的 position 字段被忽略）
    presetSaved({ queue: [trackA, trackB], index: 1, mode: 'loop', position: 42 })
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    // 队列/当前曲/模式恢复，但不自动播放，进度也不恢复（从 0 开始）
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3', 'b.mp3'])
    expect(rp.player.current?.path).toBe('b.mp3')
    expect(rp.player.mode).toBe('loop')
    expect(rp.player.position).toBe(0)
    expect(rp.player.playing).toBe(false)
    expect(playSpy).not.toHaveBeenCalled()
    const audio = document.querySelector('audio')!
    // 仅设置 src 指向恢复曲目的流地址，不发起 play()，也不设置进度
    expect(audio.getAttribute('src')).toBe(streamUrl('b.mp3'))
    act(() => { audio.dispatchEvent(new Event('loadedmetadata')) })
    expect(audio.currentTime).toBe(0)
    expect(playSpy).not.toHaveBeenCalled()
  })

  it('TestRestoreInvalidJsonFallsBackToEmpty', () => {
    // 损坏的 JSON：整体按空状态处理，不得抛错
    presetSaved('{not-json')
    const rp = renderPlayer()
    expect(rp.player.queue).toEqual([])
    expect(rp.player.current).toBeNull()
    expect(rp.player.mode).toBe('ordered')
  })

  it('TestRestoreInvalidShapeFallsBackToEmpty', () => {
    // 队列项缺少必需的 name 字段：整体按空状态处理
    presetSaved({ queue: [{ path: 'a.mp3' }], index: 0, mode: 'ordered', position: 0 })
    const rp = renderPlayer()
    expect(rp.player.queue).toEqual([])
    expect(rp.player.current).toBeNull()
  })

  it('TestRestoreOutOfRangeIndexFallsBackToEmpty', () => {
    // 下标越界（队列仅 1 首却指向 5）：视为空队列，current 为 null
    presetSaved({ queue: [trackA], index: 5, mode: 'loop', position: 10 })
    const rp = renderPlayer()
    expect(rp.player.queue).toEqual([])
    expect(rp.player.current).toBeNull()
    expect(document.querySelector('audio')!.getAttribute('src')).toBeNull()
  })

  it('TestRemoveCurrentPlaysNext', async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 1) })
    // 移除当前曲 B：新队列同位置回落到 C 并自动播放下一首
    act(() => { rp.player.removeAt(1) })
    await advanceSwitch()
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3', 'c.mp3'])
    expect(rp.player.current?.path).toBe('c.mp3')
    expect(rp.player.playing).toBe(true)
    expect(playSpy).toHaveBeenCalledTimes(2)
    expect(document.querySelector('audio')!.getAttribute('src')).toBe(streamUrl('c.mp3'))
    // 持久化同步反映新队列与新下标
    expect(readSaved().index).toBe(1)
    expect((readSaved().queue as Track[]).map((t) => t.path)).toEqual(['a.mp3', 'c.mp3'])
  })

  it('TestRemoveCurrentTailFallsBackToNewTail', () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 2) })
    // 移除当前队尾 C：回落到新队列队尾 B，不越界
    act(() => { rp.player.removeAt(2) })
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3', 'b.mp3'])
    expect(rp.player.current?.path).toBe('b.mp3')
    expect(rp.player.playing).toBe(true)
    expect(readSaved().index).toBe(1)
  })

  it('TestRemoveBeforeCurrentKeepsPlaying', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 2) })
    expect(playSpy).toHaveBeenCalledTimes(1)
    // 移除当前曲之前的 A：下标前移，音频不重新换源、继续播放
    act(() => { rp.player.removeAt(0) })
    expect(rp.player.queue.map((t) => t.path)).toEqual(['b.mp3', 'c.mp3'])
    expect(rp.player.current?.path).toBe('c.mp3')
    expect(rp.player.playing).toBe(true)
    expect(playSpy).toHaveBeenCalledTimes(1)
    expect(document.querySelector('audio')!.getAttribute('src')).toBe(streamUrl('c.mp3'))
    expect(readSaved().index).toBe(1)
  })

  it('TestRemoveAfterCurrentKeepsIndex', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    // 移除当前曲之后的 C：下标与播放均不变
    act(() => { rp.player.removeAt(2) })
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3', 'b.mp3'])
    expect(rp.player.current?.path).toBe('a.mp3')
    expect(rp.player.playing).toBe(true)
    expect(playSpy).toHaveBeenCalledTimes(1)
    expect(readSaved().index).toBe(0)
  })

  it('TestRemoveInvalidIndexIsNoop', () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    // 非整数/负数/越界下标均为无操作
    act(() => { rp.player.removeAt(-1) })
    act(() => { rp.player.removeAt(1.5) })
    act(() => { rp.player.removeAt(2) })
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3', 'b.mp3'])
    expect(rp.player.current?.path).toBe('a.mp3')
  })

  it('TestRemoveOnlyCurrentStopsAndClears', () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA], 0) })
    // 移除唯一且当前的曲目：队列清空、播放停止、进度与时长复位
    act(() => { rp.player.removeAt(0) })
    expect(rp.player.queue).toEqual([])
    expect(rp.player.current).toBeNull()
    expect(rp.player.playing).toBe(false)
    expect(rp.player.position).toBe(0)
    expect(rp.player.duration).toBe(0)
    expect(rp.player.playError).toBeNull()
    expect(pauseSpy).toHaveBeenCalled()
    // 快照只保留播放列表/下标/模式
    expect(readSaved()).toMatchObject({ queue: [], index: -1, mode: 'ordered' })
  })

  it('TestClearQueueResetsAllState', async () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    // 先制造一个错误提示，验证清空队列同时清除错误
    act(() => {
      document.querySelector('audio')!.dispatchEvent(new Event('error'))
    })
    // 错误类型需等 HEAD 探测完成（默认 200 → 格式错误）后才写入，必须异步等待
    await waitFor(() => { expect(rp.player.playError).toBe(trackA) })
    act(() => { rp.player.clearQueue() })
    expect(rp.player.queue).toEqual([])
    expect(rp.player.current).toBeNull()
    expect(rp.player.playing).toBe(false)
    expect(rp.player.position).toBe(0)
    expect(rp.player.duration).toBe(0)
    expect(rp.player.playError).toBeNull()
    expect(pauseSpy).toHaveBeenCalled()
    // 快照只保留播放列表/下标/模式
    expect(readSaved()).toMatchObject({ queue: [], index: -1, mode: 'ordered' })
  })

  it('TestProgressNotPersisted', () => {
    // 播放进度不保存：timeupdate 只更新界面状态，不写入本地快照
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA], 0) })
    const audio = document.querySelector('audio')!
    act(() => {
      audio.currentTime = 12
      audio.dispatchEvent(new Event('timeupdate'))
    })
    expect(rp.player.position).toBe(12)
    const saved = readSaved()
    expect(saved.position).toBeUndefined()
    expect(Object.keys(saved).sort()).toEqual(['index', 'mode', 'queue'])
  })
})

// 队列批量移除：removeMany 保持当前曲与音频源，
// 当前曲被移除时自动续播原位置之后的保留曲目，否则回落新队尾
describe('播放器队列批量移除', () => {
  afterEach(() => {
    // 恢复原型方法 spy，避免用例间串扰
    vi.restoreAllMocks()
  })

  it('TestRemoveManyBeforeCurrentKeepsPlaying', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 2) })

    // 移除当前曲之前的 A、B：只修正下标，不重新换源
    act(() => { rp.player.removeMany([0, 1]) })
    expect(rp.player.queue.map((t) => t.path)).toEqual(['c.mp3'])
    expect(rp.player.current).toBe(trackC)
    expect(rp.player.playing).toBe(true)
    expect(playSpy).toHaveBeenCalledTimes(1)
    expect(readSaved().index).toBe(0)
  })

  it('TestRemoveManyCurrentFallsBackToNextKept', async () => {
    const trackD: Track = { path: 'd.mp3', name: 'd.mp3', media: mediaOf('标题D', '歌手D') }
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC, trackD], 1) })

    // 当前曲 B 与紧随其后的 C 一起移除：续播之后第一首保留曲目 D
    act(() => { rp.player.removeMany([1, 2]) })
    await advanceSwitch()
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3', 'd.mp3'])
    expect(rp.player.current?.path).toBe('d.mp3')
    expect(rp.player.playing).toBe(true)
    expect(document.querySelector('audio')!.getAttribute('src')).toBe(streamUrl('d.mp3'))
    expect(readSaved().index).toBe(1)
  })

  it('TestRemoveManyCurrentTailFallsBackToNewTail', () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 2) })

    // 当前曲 C 与前一曲 B 一起移除：后面没有保留曲目，回落到新队尾 A
    act(() => { rp.player.removeMany([1, 2]) })
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3'])
    expect(rp.player.current?.path).toBe('a.mp3')
    expect(rp.player.playing).toBe(true)
    expect(readSaved().index).toBe(0)
  })

  it('TestRemoveManyAllClearsQueue', () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })

    // 全部移除等同清空：当前曲、播放态与持久化内容一并复位
    act(() => { rp.player.removeMany([0, 1]) })
    expect(rp.player.queue).toEqual([])
    expect(rp.player.current).toBeNull()
    expect(rp.player.playing).toBe(false)
    expect(pauseSpy).toHaveBeenCalled()
    expect(readSaved()).toMatchObject({ queue: [], index: -1, mode: 'ordered' })
  })

  it('TestRemoveManyIgnoresInvalidIndices', () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })

    // 非整数、负数、越界下标均被过滤；全部非法时队列完全不变
    act(() => { rp.player.removeMany([-1, 1.5, 9]) })
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3', 'b.mp3'])
    expect(rp.player.current).toBe(trackA)
    expect(rp.player.playing).toBe(true)
  })
})

// 本地状态持久化：其他标签页快照跟随与音量偏好跨启动保留；
// 不保存进度，也不与服务端同步播放状态
describe('本地状态持久化', () => {
  afterEach(() => {
    // 恢复 Date.now / HTMLMediaElement 原型等 spy，避免用例间串扰
    vi.restoreAllMocks()
  })

  it('TestStorageEventAdoptsOtherTabSnapshot', () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA], 0) })
    // 本机 play 的调用不计入断言：只关注后续采用是否触发播放
    playSpy.mockClear()

    // 模拟另一个标签页写入同一快照后派发的 storage 事件
    const remote = { queue: [trackB, trackC], index: 1, mode: 'shuffle' }
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'mos:player',
        newValue: JSON.stringify(remote),
      }))
    })

    expect(rp.player.queue.map((t) => t.path)).toEqual(['b.mp3', 'c.mp3'])
    expect(rp.player.current?.path).toBe('c.mp3')
    expect(rp.player.mode).toBe('shuffle')
    // 进度不恢复，采用其他标签页的队列同样不得自动播放
    expect(rp.player.position).toBe(0)
    expect(rp.player.playing).toBe(false)
    expect(document.querySelector('audio')!.getAttribute('src')).toBe(streamUrl('c.mp3'))
    expect(playSpy).not.toHaveBeenCalled()
  })

  it('TestVolumePersistedAndRestored', () => {
    const rp = renderPlayer()
    act(() => { rp.player.setVolume(0.35) })
    expect(rp.player.volume).toBe(0.35)
    expect(localStorage.getItem('music-online-volume')).toBe('0.35')
    expect(document.querySelector('audio')!.volume).toBe(0.35)

    // 重新挂载：音量偏好从本地存储恢复并应用到音频元素
    cleanup()
    const rp2 = renderPlayer()
    expect(rp2.player.volume).toBe(0.35)
    expect(document.querySelector('audio')!.volume).toBe(0.35)
  })
})

// 播放失败恢复与自动跳过：开关默认关闭；开启后坏文件自动跳过并防止全部失败时死循环
describe('播放失败恢复与自动跳过', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    decodeApeMock.mockReset()
    Reflect.deleteProperty(URL, 'createObjectURL')
    Reflect.deleteProperty(URL, 'revokeObjectURL')
  })

  it('TestAutoSkipDisabledByDefaultShowsError', async () => {
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    const audio = document.querySelector('audio')!
    act(() => { audio.dispatchEvent(new Event('error')) })
    // 默认关闭：展示格式错误提示，不自动切歌
    await waitFor(() => { expect(rp.player.playError).toBe(trackA) })
    expect(rp.player.current).toBe(trackA)
    expect(rp.player.playing).toBe(false)
  })

  it('TestAutoSkipEnabledSkipsFailedTrack', async () => {
    localStorage.setItem(AUTO_SKIP_STORAGE_KEY, '1')
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    const audio = document.querySelector('audio')!
    act(() => { audio.dispatchEvent(new Event('error')) })
    // 开启后跳到下一首并继续播放，不弹出单曲错误提示；切歌有 200ms 防抖
    await advanceSwitch()
    expect(rp.player.current).toBe(trackB)
    expect(rp.player.playing).toBe(true)
    expect(rp.player.playError).toBeNull()
    const nextAudio = document.querySelector('audio')!
    expect(nextAudio.getAttribute('src')).toBe(streamUrl(trackB.path))
    expect(playSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('TestAutoSkipAllFailedStopsWithSummary', async () => {
    localStorage.setItem(AUTO_SKIP_STORAGE_KEY, '1')
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    const audio = document.querySelector('audio')!
    act(() => { audio.dispatchEvent(new Event('error')) })
    expect(rp.player.current).toBe(trackB)
    await advanceSwitch()
    // 第二首也失败：队列已无候选，停止播放并只给出一条汇总提示
    const nextAudio = document.querySelector('audio')!
    act(() => { nextAudio.dispatchEvent(new Event('error')) })
    expect(rp.player.playing).toBe(false)
    expect(rp.player.skipNotice).toBe('队列中的曲目均无法播放，已停止播放')
    expect(rp.player.playError).toBeNull()
    expect(pauseSpy).toHaveBeenCalled()
    expect(screen.getByText('队列中的曲目均无法播放，已停止播放')).toBeInTheDocument()
  })

  it('TestAutoSkipInSingleLoopMode', async () => {
    localStorage.setItem(AUTO_SKIP_STORAGE_KEY, '1')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.setMode('single') })
    const audio = document.querySelector('audio')!
    act(() => { audio.dispatchEvent(new Event('error')) })
    // 单曲循环遇到坏文件同样跳过当前曲，避免原地死循环
    expect(rp.player.current).toBe(trackB)
    expect(rp.player.playing).toBe(true)
  })

  it('TestToggleReloadsSourceAfterError', async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA], 0) })
    const audio = document.querySelector('audio')!
    act(() => { audio.dispatchEvent(new Event('error')) })
    await waitFor(() => { expect(rp.player.playError).toBe(trackA) })
    const callsBefore = playSpy.mock.calls.length
    // 模拟音频元素停留在错误态：再次播放必须重新设置源，而不是直接 play
    Object.defineProperty(audio, 'error', { configurable: true, value: { code: 4 } })
    act(() => { rp.player.toggle() })
    expect(rp.player.playError).toBeNull()
    expect(rp.player.playing).toBe(true)
    // 错误态重试会重建播放对象：新元素重新设置源并播放
    const retryAudio = document.querySelector('audio')!
    expect(retryAudio.getAttribute('src')).toBe(streamUrl(trackA.path))
    expect(playSpy.mock.calls.length).toBe(callsBefore + 1)
  })

  it('TestPlayRejectionResetsPlaying', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(new Error('NotSupportedError'))
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA], 0) })
    // play() 被拒绝时不能停留在播放态
    await waitFor(() => { expect(rp.player.playing).toBe(false) })
  })

  it('TestApeDecodeSuccessPlaysBlobUrl', async () => {
    const apeTrack: Track = { path: 'a.ape', name: 'a.ape', media: null }
    let resolveDecode: (url: string) => void = () => {}
    decodeApeMock.mockReturnValue(new Promise<string>((resolve) => { resolveDecode = resolve }))
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const rp = renderPlayer()
    act(() => { rp.player.play([apeTrack], 0) })
    // 解码期间展示加载提示且尚未设置音频源
    expect(rp.player.decoding).toBe(true)
    expect(screen.getByText(/正在解码 APE/)).toBeInTheDocument()
    expect(document.querySelector('audio')!.getAttribute('src')).toBeNull()
    await act(async () => {
      resolveDecode('blob:ape-url')
      await Promise.resolve()
    })
    await waitFor(() => { expect(rp.player.decoding).toBe(false) })
    expect(document.querySelector('audio')!.getAttribute('src')).toBe('blob:ape-url')
    expect(playSpy).toHaveBeenCalled()
  })

  it('TestApeDecodeFailureShowsFormatError', async () => {
    const apeTrack: Track = { path: 'bad.ape', name: 'bad.ape', media: null }
    decodeApeMock.mockRejectedValue(new Error('decode failed'))
    const rp = renderPlayer()
    act(() => { rp.player.play([apeTrack], 0) })
    await waitFor(() => { expect(rp.player.playError).toBe(apeTrack) })
    expect(rp.player.playing).toBe(false)
  })

  it('TestApeSwitchCancelsPreviousDecode', async () => {
    const apeTrack: Track = { path: 'a.ape', name: 'a.ape', media: null }
    let resolveDecode: (url: string) => void = () => {}
    decodeApeMock.mockReturnValue(new Promise<string>((resolve) => { resolveDecode = resolve }))
    const revokeSpy = vi.fn()
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeSpy,
    })
    const rp = renderPlayer()
    act(() => { rp.player.play([apeTrack, trackB], 0) })
    const signal = decodeApeMock.mock.calls[0][1] as AbortSignal
    act(() => { rp.player.play([apeTrack, trackB], 1) })
    expect(signal.aborted).toBe(true)
    // 迟到的解码结果必须释放，且不得覆盖当前曲目
    await act(async () => {
      resolveDecode('blob:late')
      await Promise.resolve()
    })
    expect(revokeSpy).toHaveBeenCalledWith('blob:late')
    // 切歌防抖到期后创建新播放对象
    await advanceSwitch()
    expect(document.querySelector('audio')!.getAttribute('src')).toBe(streamUrl(trackB.path))
  })

  it('TestSwitchRetiresOldAudioAndDebouncesRapidSwitches', async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause')
    const rp = renderPlayer()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    const oldAudio = document.querySelector('audio')!
    expect(oldAudio.getAttribute('src')).toBe(streamUrl(trackA.path))

    // 200ms 内连续切到 B、C：中间曲目 B 不应被创建或播放
    act(() => { rp.player.play([trackA, trackB, trackC], 1) })
    act(() => { rp.player.play([trackA, trackB, trackC], 2) })
    // 旧播放对象立即暂停、断开源并移出 DOM
    expect(pauseSpy).toHaveBeenCalled()
    expect(oldAudio.getAttribute('src')).toBeNull()
    expect(document.querySelector('audio')).toBeNull()

    await advanceSwitch()
    const newAudio = document.querySelector('audio')!
    expect(newAudio).not.toBe(oldAudio)
    expect(newAudio.getAttribute('src')).toBe(streamUrl(trackC.path))
    // 仅创建了初始曲目与最终曲目的播放对象，B 从未真正播放
    expect(playSpy).toHaveBeenCalledTimes(2)

    // 旧对象迟到的事件不再影响当前播放
    act(() => { oldAudio.dispatchEvent(new Event('error')) })
    expect(rp.player.current).toBe(trackC)
    expect(rp.player.playing).toBe(true)
    expect(rp.player.playError).toBeNull()
  })

  it('TestApeOldBlobRevokedOnSwitch', async () => {
    const apeTrack: Track = { path: 'old.ape', name: 'old.ape', media: null }
    decodeApeMock.mockResolvedValue('blob:old-ape')
    const revokeSpy = vi.fn()
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeSpy,
    })
    const rp = renderPlayer()
    act(() => { rp.player.play([apeTrack, trackB], 0) })
    await waitFor(() => {
      expect(document.querySelector('audio')!.getAttribute('src')).toBe('blob:old-ape')
    })
    // 切歌时旧 APE 的 Blob URL 立即回收
    act(() => { rp.player.play([apeTrack, trackB], 1) })
    expect(revokeSpy).toHaveBeenCalledWith('blob:old-ape')
    await advanceSwitch()
    expect(document.querySelector('audio')!.getAttribute('src')).toBe(streamUrl(trackB.path))
  })

  it('TestApeFetch404AutoSkipsWhenEnabled', async () => {
    localStorage.setItem(AUTO_SKIP_STORAGE_KEY, '1')
    const apeTrack: Track = { path: 'missing.ape', name: 'missing.ape', media: null }
    decodeApeMock.mockRejectedValue(new ApeFetchError(404))
    const rp = renderPlayer()
    act(() => { rp.player.play([apeTrack, trackB], 0) })
    await waitFor(() => { expect(rp.player.current).toBe(trackB) })
    expect(rp.player.missingNotice).toBeNull()
    expect(rp.player.playing).toBe(true)
  })
})
