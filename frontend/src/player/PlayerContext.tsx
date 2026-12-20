// 播放器上下文：维护播放队列、播放模式与进度状态，并为每首歌创建独立的 <audio> 播放对象；
// 切换歌曲时旧对象先停止并立即释放网络/解码资源，进入 GC 队列等待回收；
// 切换带 200ms 防抖，快速连续切歌只真正创建最后一首的播放对象，避免请求风暴与事件串扰。
// 播放失败时先用 HEAD 探测区分「文件已不存在」与「格式不支持」：
// 文件缺失只提示并暂停、保留队列（便于排查目录重构），格式问题沿用下载兜底，不吞错。
// 开启「无法播放时自动切换下一首」后，播放失败不再逐条弹错，而是自动跳过失败曲目，
// 并在全部曲目都失败时停止播放给出汇总提示，避免死循环与刷屏。
// APE 文件浏览器原生无法解码：由前端 WASM 解码为 WAV Blob 后再交给该曲目的 <audio> 播放。
// 持久化仅在本机：播放列表、当前歌曲与模式经 localStore 写入本地状态文件（桌面端）或 localStorage（浏览器），
// 不保存歌曲进度，也不与服务端同步；恢复时不自动播放。
// 音量属于播放器偏好，同样本地保存
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { downloadUrl } from '../api/files'
import { isApe, probeMissingFile, streamUrl } from '../api/media'
import { ensureAuthorized } from '../api/client'
import { getLocalItem, setLocalItem } from '../shared/localStore'
import { ApeFetchError, decodeApeToWavUrl, isAbortError } from './apeDecode'
import {
  PLAYER_STORAGE_KEY,
  parsePlayerState,
  readAutoSkipUnplayable,
  readPersistedState,
  writePersistedState,
} from './state'
import type { PersistedState, PlayMode, Track } from './state'

// 队列项与播放模式类型统一从 state 模块导出，保持调用方既有的导入路径不变
export type { PlayMode, Track } from './state'

// 上下文值形状：队列/当前曲/播放态/模式/进度/时长/出错曲目 + 各操作
interface PlayerContextValue {
  queue: Track[]
  current: Track | null
  playing: boolean
  mode: PlayMode
  position: number
  duration: number
  // 当前音量（0~1）：本地持久化的播放器偏好
  volume: number
  playError: Track | null
  // 文件已不存在的曲目：仅暂停并提示，不从队列移除，便于用户排查/修复路径
  missingNotice: Track | null
  // 正在解码 APE 音频：界面展示加载提示
  decoding: boolean
  // 自动跳过全部失败后的汇总提示（null 表示无提示）
  skipNotice: string | null
  // 播放列表面板是否展开：仅内存状态，不持久化
  queueOpen: boolean
  // 当前活跃的 <audio> 播放对象：供均衡器等外部音频处理挂接 Web Audio 节点
  audioElement: HTMLAudioElement | null
  // 打开/关闭播放列表面板（同一入口切换）
  toggleQueue(): void
  // 关闭播放列表面板（遮罩点击、关闭按钮、Esc 共用）
  closeQueue(): void
  play(tracks: Track[], start: number): void
  toggle(): void
  // 停止播放：暂停音频并回到 0:00，保留当前曲目与队列（与 clearQueue 区分）
  stop(): void
  next(): void
  prev(): void
  setMode(m: PlayMode): void
  seek(sec: number): void
  setVolume(v: number): void
  dismissError(): void
  // 关闭「文件已不存在」提示（队列与当前曲目保持不变）
  dismissMissing(): void
  // 关闭自动跳过全部失败后的汇总提示
  dismissSkipNotice(): void
  // 移除队列中指定下标的曲目（语义见实现处注释）
  removeAt(i: number): void
  // 批量移除队列中指定下标的曲目（当前曲被移除时自动续播）
  removeMany(indices: number[]): void
  // 文件改名/移动后让队列与提示中的路径跟随新位置（前缀规则与后端一致）
  relocatePaths(oldPath: string, newPath: string): void
  // 清空整个队列并停止播放
  clearQueue(): void
}

const PlayerContext = createContext<PlayerContextValue | null>(null)

// 音量本地存储键：属于播放器偏好，随本地状态跨启动保留
const VOLUME_STORAGE_KEY = 'music-online-volume'
// 切换歌曲防抖时间：快速连续点歌只真正加载最后一首
const SWITCH_DEBOUNCE_MS = 200
// 新音频开始播放后，旧播放对象引用保留 1 秒再出 GC 队列
const GC_DELAY_AFTER_PLAYING_MS = 1000
// 兜底清理时间：新音频一直未进入 playing（失败/暂停/全部跳过）时也能释放旧引用
const GC_FALLBACK_MS = 3000

// 当前活跃播放对象：每首歌独享一个 <audio> 与事件监听
interface ActiveAudio {
  element: HTMLAudioElement
  track: Track
  // 本次加载令牌：事件与异步回调据此判断是否仍属于当前活跃对象
  token: number
  // APE 解码产生的 Blob URL（普通音频为 null）
  apeUrl: string | null
  // APE 解码取消控制器（解码完成后置空）
  decodeController: AbortController | null
  // 移除绑定在元素上的全部监听
  cleanupListeners: () => void
}

// 读取上次保存的音量：缺失或非法时回退为满音量 1，并收敛到 0~1
function readStoredVolume(): number {
  const raw = getLocalItem(VOLUME_STORAGE_KEY)
  if (raw === null) return 1
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 1
  return Math.min(1, Math.max(0, parsed))
}

// 释放 Blob URL：测试环境可能没有 revokeObjectURL，缺失时静默忽略
function revokeApeUrl(url: string): void {
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
}

// 自动跳过时选择下一首未失败曲目的下标；返回 -1 表示队列中已无可用候选。
// 顺序模式只向后找（到队尾即停）；列表循环/单曲循环循环一圈；随机模式在未失败曲目中随机。
function findAutoSkipIndex(
  queue: Track[],
  currentIndex: number,
  mode: PlayMode,
  failed: Set<string>,
): number {
  if (queue.length === 0) return -1
  if (mode === 'ordered') {
    for (let i = currentIndex + 1; i < queue.length; i += 1) {
      if (!failed.has(queue[i].path)) return i
    }
    return -1
  }
  if (mode === 'shuffle') {
    const candidates: number[] = []
    for (let i = 0; i < queue.length; i += 1) {
      if (i !== currentIndex && !failed.has(queue[i].path)) candidates.push(i)
    }
    if (candidates.length === 0) return -1
    return candidates[Math.floor(Math.random() * candidates.length)]
  }
  // loop / single：从下一首开始循环查找，跳过已失败曲目（单曲循环遇到坏文件同样跳过）
  for (let step = 1; step <= queue.length; step += 1) {
    const candidate = (currentIndex + step) % queue.length
    if (!failed.has(queue[candidate].path)) return candidate
  }
  return -1
}

// 结构签名：队列路径/名称 + 当前下标 + 模式。
// 用于判断快照内容是否变化，避免重复写盘与标签页间回声
function structuralSignature(state: Pick<PersistedState, 'queue' | 'index' | 'mode'>): string {
  return JSON.stringify({
    paths: state.queue.map((t) => [t.path, t.name]),
    index: state.index,
    mode: state.mode,
  })
}

// 播放器 Provider：包住需要播放能力的子树（文件页与底部播放条共享同一实例）
export function PlayerProvider({ children }: { children: ReactNode }) {
  // 隐藏容器：承载当前活跃的 <audio>（旧对象出 DOM 后仍由 GC 队列短暂持有引用）
  const audioContainerRef = useRef<HTMLDivElement | null>(null)
  // 当前活跃的 <audio> 元素：随切歌变化，供均衡器与外部读取
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null)
  // 挂载时读取一次本机快照（惰性初始化，仅首次渲染求值）；恢复不自动播放
  const [restored] = useState(readPersistedState)
  const [queue, setQueue] = useState<Track[]>(restored.queue)
  const [index, setIndex] = useState(restored.index)
  const [playing, setPlaying] = useState(false)
  const [mode, setMode] = useState<PlayMode>(restored.mode)
  // 进度不持久化：每次启动都从 0 开始
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(0)
  // 音量偏好：初始化读取本地保存值，每个新建 audio 都会应用
  const [volume, setVolumeState] = useState<number>(readStoredVolume)
  const [playError, setPlayError] = useState<Track | null>(null)
  // 文件已不存在提示：与 playError 互斥，只暂停不改队列
  const [missingNotice, setMissingNotice] = useState<Track | null>(null)
  // APE 解码中状态与全部失败后的汇总提示
  const [decoding, setDecoding] = useState(false)
  const [skipNotice, setSkipNotice] = useState<string | null>(null)
  // 播放列表面板开关：只存在于内存，刷新后恢复为关闭（不属于持久化快照）
  const [queueOpen, setQueueOpen] = useState(false)

  // 当前曲目由队列与下标派生（下标越界时视为无播放内容）
  const current = index >= 0 && index < queue.length ? queue[index] : null

  // 当前活跃播放对象
  const activeRef = useRef<ActiveAudio | null>(null)
  // 当前 DOM 中的 audio 元素（初始空闲元素或活跃元素）
  const audioRef = useRef<HTMLAudioElement | null>(null)
  // 当前已请求播放的曲目路径：异步探测返回时用它判断是否已切歌
  const attemptedPathRef = useRef<string | null>(null)
  // 当前请求播放的曲目对象：错误归类使用
  const attemptedTrackRef = useRef<Track | null>(null)
  // 加载尝试令牌：每次创建播放对象递增
  const attemptTokenRef = useRef(0)
  // 已处理过失败判定的尝试令牌：防止 error 事件与 play 拒绝重复触发跳过
  const handledFailureTokenRef = useRef(-1)
  // 本轮连续自动跳过中已失败的路径集合：每首只尝试一次，手动操作时清空
  const failedPathsRef = useRef<Set<string>>(new Set())
  // 正在探测的路径：同一路径的错误事件只发起一次 HEAD，避免重复请求
  const probingPathRef = useRef<string | null>(null)
  // 随机播放历史栈：记录实际播放过的曲目路径（栈顶为上一首）。
  // 仅服务于随机模式的「上一曲」回退，不写盘、不参与跨设备同步；
  // 记录路径而不是下标，队列增删后仍能按路径找回对应曲目
  const historyRef = useRef<string[]>([])
  // play 的稳定依赖镜像：队列/模式/当前曲/下标/播放态/音量的最新值
  const queueRef = useRef(queue)
  queueRef.current = queue
  const indexRef = useRef(index)
  indexRef.current = index
  const modeRef = useRef(mode)
  modeRef.current = mode
  const currentRef = useRef(current)
  currentRef.current = current
  const playingRef = useRef(playing)
  playingRef.current = playing
  const volumeRef = useRef(volume)
  volumeRef.current = volume

  // 最近一次落盘/采用的结构签名：避免重复写盘，以及标签页间来回回声
  const persistedSignatureRef = useRef<string>('')
  // 初始 audio 元素已创建、恢复状态已应用
  const restoredAppliedRef = useRef(false)
  // 是否已经真正开始过播放：首次播放无需防抖，之后切歌走 200ms 防抖
  const everStartedRef = useRef(false)
  // 切歌防抖定时器与序号（序号用于丢弃已取消的定时器回调）
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const switchSeqRef = useRef(0)
  // 旧播放对象 GC 队列与清理定时器
  const gcQueueRef = useRef<HTMLAudioElement[]>([])
  const gcTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gcFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 前向引用：失败处理、起播、下一首互相调用，经 ref 在渲染期绑定最新实现，避免循环依赖
  const handleFailureRef = useRef<(track: Track, knownMissing: boolean) => void>(() => {})
  const startAtRef = useRef<
    (tracks: Track[], idx: number, options?: { preserveFailures?: boolean }) => void
  >(() => {})
  const nextRef = useRef<() => void>(() => {})

  // 清空旧对象引用队列与两个清理定时器
  const clearGcQueue = useCallback(() => {
    if (gcTimerRef.current !== null) {
      clearTimeout(gcTimerRef.current)
      gcTimerRef.current = null
    }
    if (gcFallbackTimerRef.current !== null) {
      clearTimeout(gcFallbackTimerRef.current)
      gcFallbackTimerRef.current = null
    }
    gcQueueRef.current = []
  }, [])

  // 新音频进入 playing 后 1 秒：删除 GC 队列中的旧对象引用
  const scheduleGcFlushAfterPlaying = useCallback(() => {
    if (gcTimerRef.current !== null) clearTimeout(gcTimerRef.current)
    gcTimerRef.current = setTimeout(() => {
      gcTimerRef.current = null
      gcQueueRef.current = []
      if (gcFallbackTimerRef.current !== null) {
        clearTimeout(gcFallbackTimerRef.current)
        gcFallbackTimerRef.current = null
      }
    }, GC_DELAY_AFTER_PLAYING_MS)
  }, [])

  // 兜底：新音频迟迟未进入 playing 时，按固定时间清空旧引用队列
  const scheduleGcFallback = useCallback(() => {
    if (gcFallbackTimerRef.current !== null) return
    gcFallbackTimerRef.current = setTimeout(() => {
      gcFallbackTimerRef.current = null
      gcQueueRef.current = []
    }, GC_FALLBACK_MS)
  }, [])

  // 取消待执行的切歌防抖并递增序号，使已排队的旧回调失效
  const cancelPendingSwitch = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    switchSeqRef.current += 1
  }, [])

  // 停止并释放当前播放对象：
  // 移除监听 → 暂停 → 中止 APE 解码 → 撤销 Blob URL → 清空 src 并 load 断开网络 → 移出 DOM → 入 GC 队列
  const retireActiveAudio = useCallback((enqueue: boolean) => {
    const active = activeRef.current
    if (active === null) return
    activeRef.current = null
    active.cleanupListeners()
    active.element.pause()
    if (active.decodeController !== null) {
      active.decodeController.abort()
      active.decodeController = null
    }
    if (active.apeUrl !== null) {
      revokeApeUrl(active.apeUrl)
      active.apeUrl = null
    }
    // 仅 pause 不会释放网络与解码器：清空 src 后 load 才是真正断开
    active.element.removeAttribute('src')
    try {
      active.element.load()
    } catch {
      // 测试环境未实现 load 时忽略，不影响状态清理
    }
    active.element.remove()
    if (audioRef.current === active.element) {
      audioRef.current = null
      setAudioEl(null)
    }
    setDecoding(false)
    if (enqueue) {
      gcQueueRef.current.push(active.element)
      scheduleGcFallback()
    }
  }, [scheduleGcFallback])

  // 发起播放并处理被拒绝的 Promise：被拒绝时复位播放态；
  // 若媒体已进入错误态则直接走失败处理。token 用于丢弃已退休对象的迟到拒绝
  const playAudio = useCallback((element: HTMLAudioElement, token: number) => {
    const result = element.play()
    if (result !== undefined && typeof result.catch === 'function') {
      result.catch(() => {
        const active = activeRef.current
        if (active === null || active.token !== token) return
        setPlaying(false)
        if (element.error !== null) {
          handleFailureRef.current(active.track, false)
        }
      })
    }
  }, [])

  // 为指定曲目激活一个 audio 元素：绑定该元素专属监听、设置音量、加载源并播放。
  // deferApe 用于恢复/外部快照：APE 不自动解码，等用户点击播放时再处理
  const activateElement = useCallback((
    element: HTMLAudioElement,
    track: Track,
    autoplay: boolean,
    deferApe = false,
  ) => {
    attemptTokenRef.current += 1
    const token = attemptTokenRef.current
    attemptedPathRef.current = track.path
    attemptedTrackRef.current = track
    element.preload = 'auto'
    element.volume = volumeRef.current

    // 所有事件都先校验 token 是否仍是当前活跃对象，旧对象迟到的回调一律忽略
    const handleTimeUpdate = () => {
      const active = activeRef.current
      if (active === null || active.token !== token) return
      setPosition(element.currentTime)
      setDuration(Number.isFinite(element.duration) ? element.duration : 0)
    }
    const handleEnded = () => {
      const active = activeRef.current
      if (active === null || active.token !== token) return
      // 单曲循环：同一对象原地重播，不重新创建音频也不走防抖
      if (modeRef.current === 'single' && queueRef.current.length > 0 && indexRef.current >= 0) {
        try {
          element.currentTime = 0
        } catch {
          // 不支持 seek 时仍尝试继续播放
        }
        playAudio(element, token)
        return
      }
      nextRef.current()
    }
    const handleError = () => {
      const active = activeRef.current
      if (active === null || active.token !== token) return
      void ensureAuthorized()
      setPlaying(false)
      handleFailureRef.current(track, false)
    }
    const handlePlaying = () => {
      const active = activeRef.current
      if (active === null || active.token !== token) return
      // 新曲真正开始播放后，启动旧对象引用的 1 秒清理计时
      scheduleGcFlushAfterPlaying()
    }
    element.addEventListener('timeupdate', handleTimeUpdate)
    element.addEventListener('ended', handleEnded)
    element.addEventListener('error', handleError)
    element.addEventListener('playing', handlePlaying)
    const cleanupListeners = () => {
      element.removeEventListener('timeupdate', handleTimeUpdate)
      element.removeEventListener('ended', handleEnded)
      element.removeEventListener('error', handleError)
      element.removeEventListener('playing', handlePlaying)
    }

    const active: ActiveAudio = {
      element,
      track,
      token,
      apeUrl: null,
      decodeController: null,
      cleanupListeners,
    }
    activeRef.current = active
    audioRef.current = element
    setAudioEl(element)
    everStartedRef.current = true

    if (isApe(track.path)) {
      if (deferApe) return
      const controller = new AbortController()
      active.decodeController = controller
      setDecoding(true)
      decodeApeToWavUrl(track.path, controller.signal)
        .then((url) => {
          // 解码期间已切歌/停止：释放本次生成的 URL，不覆盖当前播放
          if (activeRef.current === null || activeRef.current.token !== token) {
            revokeApeUrl(url)
            return
          }
          active.decodeController = null
          active.apeUrl = url
          setDecoding(false)
          element.src = url
          if (autoplay) playAudio(element, token)
        })
        .catch((error: unknown) => {
          if (activeRef.current === null || activeRef.current.token !== token) return
          active.decodeController = null
          setDecoding(false)
          if (isAbortError(error)) return
          const missing = error instanceof ApeFetchError && error.status === 404
          handleFailureRef.current(track, missing)
        })
      return
    }

    element.src = streamUrl(track.path)
    if (autoplay) playAudio(element, token)
  }, [playAudio, scheduleGcFlushAfterPlaying])

  // 创建（或复用初始空闲的）audio 元素并激活指定曲目
  const createAndStartTrack = useCallback((track: Track, autoplay: boolean) => {
    let element = audioRef.current
    if (element === null) {
      element = document.createElement('audio')
      element.style.display = 'none'
      const container = audioContainerRef.current
      if (container !== null) container.appendChild(element)
      else document.body.appendChild(element)
    }
    activateElement(element, track, autoplay)
  }, [activateElement])

  // 从指定队列与下标开始播放：先退休旧对象，再按 200ms 防抖创建新对象；
  // 首次播放（此前没有任何播放对象）立即开始，避免启动延迟
  const startAt = useCallback((
    tracks: Track[],
    idx: number,
    options?: { preserveFailures?: boolean },
  ) => {
    const shouldDebounce = everStartedRef.current
      || activeRef.current !== null
      || pendingTimerRef.current !== null
    // 同步更新镜像，保证防抖回调与快速连续操作拿到最新目标
    queueRef.current = tracks
    indexRef.current = idx
    currentRef.current = tracks[idx] ?? null
    setQueue(tracks)
    setIndex(idx)
    setPlaying(true)
    playingRef.current = true
    setPlayError(null)
    // 换曲即清除上一次的缺失提示与汇总提示
    setMissingNotice(null)
    setSkipNotice(null)
    // 换曲时复位进度与时长：避免新曲 timeupdate 到来前进度条沿用上一曲的刻度
    setPosition(0)
    setDuration(0)
    if (!options?.preserveFailures) failedPathsRef.current.clear()
    // 记录目标曲目：若加载失败，错误探测需要据此判断结果是否仍有效
    const track = tracks[idx]
    attemptedPathRef.current = track?.path ?? null
    attemptedTrackRef.current = track ?? null

    // 旧播放对象先停止并释放网络/解码资源
    retireActiveAudio(true)
    cancelPendingSwitch()
    if (track === undefined) return

    if (!shouldDebounce) {
      createAndStartTrack(track, true)
      return
    }
    const seq = switchSeqRef.current
    pendingTimerRef.current = setTimeout(() => {
      pendingTimerRef.current = null
      if (seq !== switchSeqRef.current) return
      // 使用触发时最新的队列/下标，兼容防抖期间的文件移动等队列更新
      const latestTrack = queueRef.current[indexRef.current]
      if (latestTrack !== undefined) createAndStartTrack(latestTrack, true)
    }, SWITCH_DEBOUNCE_MS)
  }, [retireActiveAudio, cancelPendingSwitch, createAndStartTrack])
  startAtRef.current = startAt

  // 压入随机播放历史：只记录曲目路径；连续相同的曲目不入栈
  const pushHistory = useCallback((path: string) => {
    const history = historyRef.current
    if (history.length > 0 && history[history.length - 1] === path) return
    history.push(path)
  }, [])

  // 以完整队列播放，start 为起始下标
  const play = useCallback((tracks: Track[], start: number) => {
    const currentQueue = queueRef.current
    const currentMode = modeRef.current
    const currentTrack = currentRef.current
    if (tracks === currentQueue) {
      if (currentMode === 'shuffle' && currentTrack !== null && tracks[start]?.path !== currentTrack.path) {
        pushHistory(currentTrack.path)
      }
    } else {
      historyRef.current = []
    }
    startAt(tracks, start)
  }, [pushHistory, startAt])

  // 播放/暂停切换：同一播放对象暂停与恢复；出错/未解码时重建对象
  const toggle = useCallback(() => {
    const cur = currentRef.current
    if (cur === null) return
    const active = activeRef.current
    if (playing) {
      // 暂停会取消尚未执行的防抖切歌
      cancelPendingSwitch()
      if (active !== null && active.decodeController !== null) {
        // APE 解码中暂停：直接退休当前对象
        retireActiveAudio(true)
      } else {
        active?.element.pause()
      }
      setPlaying(false)
      playingRef.current = false
      return
    }
    // 手动恢复播放：清空本轮失败记录与提示，允许重新尝试
    failedPathsRef.current.clear()
    setSkipNotice(null)
    setPlayError(null)
    setMissingNotice(null)
    setPlaying(true)
    playingRef.current = true
    if (active !== null && active.track.path === cur.path) {
      if (isApe(cur.path)) {
        if (active.apeUrl !== null && active.element.getAttribute('src') === active.apeUrl) {
          playAudio(active.element, active.token)
          return
        }
        // 未解码/解码失败：重建对象并重新解码
        retireActiveAudio(true)
        createAndStartTrack(cur, true)
        return
      }
      if (active.element.error !== null) {
        // 错误态下直接 play 可能不再派发 error：重建对象重新加载
        retireActiveAudio(true)
        createAndStartTrack(cur, true)
        return
      }
      playAudio(active.element, active.token)
      return
    }
    // 没有匹配的活跃对象（如暂停在防抖期间、或全部失败后）：重建
    if (active !== null) retireActiveAudio(true)
    createAndStartTrack(cur, true)
  }, [playing, cancelPendingSwitch, retireActiveAudio, createAndStartTrack, playAudio])

  // 停止：暂停当前音频并回到起点，保留当前曲目与队列；不释放对象以便直接继续播放
  const stop = useCallback(() => {
    const cur = currentRef.current
    if (cur === null) return
    cancelPendingSwitch()
    const active = activeRef.current
    if (active !== null) {
      if (active.decodeController !== null) {
        retireActiveAudio(true)
      } else {
        active.element.pause()
        try {
          active.element.currentTime = 0
        } catch {
          // 个别环境不支持 seek 时仅影响进度起点，不阻断停止
        }
      }
    }
    setPlaying(false)
    playingRef.current = false
    setPosition(0)
  }, [cancelPendingSwitch, retireActiveAudio])

  // 下一曲：使用最新镜像状态，兼容防抖期间的连续点击
  const next = useCallback(() => {
    const q = queueRef.current
    const idx = indexRef.current
    const m = modeRef.current
    const cur = currentRef.current
    if (q.length === 0) return
    if (m === 'shuffle') {
      const target = Math.floor(Math.random() * q.length)
      if (target !== idx && cur !== null) pushHistory(cur.path)
      startAt(q, target)
    } else if (m === 'loop' || m === 'single') {
      startAt(q, (idx + 1) % q.length)
    } else if (idx < q.length - 1) {
      startAt(q, idx + 1)
    } else {
      // 顺序模式队尾：就地停止（暂停当前对象，保留以便继续播放）
      cancelPendingSwitch()
      activeRef.current?.element.pause()
      setPlaying(false)
      playingRef.current = false
      setSkipNotice(null)
    }
  }, [pushHistory, startAt, cancelPendingSwitch])
  nextRef.current = next

  // 上一曲：随机模式只按历史回退；循环/单曲循环模式首尾循环；顺序模式队首不再后退
  const prev = useCallback(() => {
    const q = queueRef.current
    const idx = indexRef.current
    const m = modeRef.current
    if (q.length === 0) return
    if (m === 'shuffle') {
      while (historyRef.current.length > 0) {
        const targetPath = historyRef.current.pop()
        if (targetPath === undefined) break
        const targetIndex = q.findIndex((track) => track.path === targetPath)
        if (targetIndex >= 0 && targetIndex !== idx) {
          startAt(q, targetIndex)
          return
        }
      }
      return
    }
    if (m === 'loop' || m === 'single') {
      startAt(q, (idx - 1 + q.length) % q.length)
    } else if (idx > 0) {
      startAt(q, idx - 1)
    }
  }, [startAt])

  // 切换播放模式：离开随机模式时清空历史
  const changeMode = useCallback((nextMode: PlayMode) => {
    if (nextMode !== 'shuffle') historyRef.current = []
    setMode(nextMode)
  }, [])

  // 清空队列：停止并释放当前对象、立即清空 GC 队列、复位所有状态
  const clearQueue = useCallback(() => {
    cancelPendingSwitch()
    retireActiveAudio(false)
    clearGcQueue()
    queueRef.current = []
    indexRef.current = -1
    currentRef.current = null
    attemptedPathRef.current = null
    attemptedTrackRef.current = null
    historyRef.current = []
    failedPathsRef.current.clear()
    setQueue([])
    setIndex(-1)
    setPlaying(false)
    playingRef.current = false
    setPosition(0)
    setDuration(0)
    setPlayError(null)
    setMissingNotice(null)
    setSkipNotice(null)
  }, [cancelPendingSwitch, retireActiveAudio, clearGcQueue])

  // 移除队列中指定下标的曲目
  const removeAt = useCallback((i: number) => {
    if (!Number.isInteger(i) || i < 0 || i >= queue.length) return
    const newQueue = queue.filter((_, idx) => idx !== i)
    if (i < index) {
      setQueue(newQueue)
      setIndex(index - 1)
      return
    }
    if (i > index) {
      setQueue(newQueue)
      return
    }
    if (newQueue.length === 0) {
      clearQueue()
      return
    }
    startAt(newQueue, Math.min(i, newQueue.length - 1))
  }, [queue, index, startAt, clearQueue])

  // 批量移除队列下标
  const removeMany = useCallback((indices: number[]) => {
    const removeSet = new Set(
      indices.filter((i) => Number.isInteger(i) && i >= 0 && i < queue.length),
    )
    if (removeSet.size === 0) return
    const newQueue = queue.filter((_, i) => !removeSet.has(i))
    if (newQueue.length === 0) {
      clearQueue()
      return
    }
    if (index < 0 || !removeSet.has(index)) {
      let removedBefore = 0
      if (index >= 0) {
        for (const i of removeSet) {
          if (i < index) removedBefore += 1
        }
      }
      setQueue(newQueue)
      setIndex(index < 0 ? -1 : index - removedBefore)
      return
    }
    let candidate = -1
    for (let i = index + 1; i < queue.length; i += 1) {
      if (!removeSet.has(i)) {
        candidate = i
        break
      }
    }
    if (candidate < 0) {
      startAt(newQueue, newQueue.length - 1)
      return
    }
    let removedBefore = 0
    for (const i of removeSet) {
      if (i < candidate) removedBefore += 1
    }
    startAt(newQueue, candidate - removedBefore)
  }, [queue, index, clearQueue, startAt])

  // 文件改名/移动后让队列与提示中的路径跟随新位置
  const relocatePaths = useCallback((oldPath: string, newPath: string) => {
    if (oldPath === '' || newPath === '' || oldPath === newPath) return
    const childPrefix = oldPath + '/'
    const remap = (p: string): string => {
      if (p === oldPath) return newPath
      if (p.startsWith(childPrefix)) return newPath + p.slice(oldPath.length)
      return p
    }
    if (!queue.some((t) => remap(t.path) !== t.path)) return

    const nextQueue = queue.map((t) => ({ ...t, path: remap(t.path) }))
    queueRef.current = nextQueue
    setQueue(nextQueue)
    historyRef.current = historyRef.current.map(remap)
    setMissingNotice((prev) => (prev === null ? null : { ...prev, path: remap(prev.path) }))
    setPlayError((prev) => (prev === null ? null : { ...prev, path: remap(prev.path) }))

    // 当前活跃对象被移动：退休旧对象并立即按新路径重建（不等待防抖）
    const active = activeRef.current
    if (active !== null && remap(active.track.path) !== active.track.path) {
      const nextPath = remap(active.track.path)
      const movedTrack = nextQueue.find((t) => t.path === nextPath) ?? null
      attemptedPathRef.current = nextPath
      attemptedTrackRef.current = movedTrack
      if (movedTrack !== null) {
        const shouldPlay = playingRef.current
        retireActiveAudio(true)
        createAndStartTrack(movedTrack, shouldPlay)
      }
      return
    }
    // 尚未创建活跃对象（处于防抖等待中）：更新目标记录，防抖回调会读取最新队列
    if (attemptedPathRef.current !== null) {
      const nextPath = remap(attemptedPathRef.current)
      if (nextPath !== attemptedPathRef.current) {
        attemptedPathRef.current = nextPath
        const movedTrack = nextQueue.find((t) => t.path === nextPath) ?? null
        attemptedTrackRef.current = movedTrack
      }
    }
  }, [queue, retireActiveAudio, createAndStartTrack])

  // 进度跳转：写回当前活跃 audio 的 currentTime 并同步 UI
  const seek = useCallback((sec: number) => {
    const active = activeRef.current
    if (active === null) return
    active.element.currentTime = sec
    setPosition(sec)
  }, [])

  // 音量设置：0~1，作用到当前活跃 audio 并写入本地偏好
  const setVolume = useCallback((v: number) => {
    const clamped = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1
    setVolumeState(clamped)
    volumeRef.current = clamped
    setLocalItem(VOLUME_STORAGE_KEY, String(clamped))
    // 同时应用到活跃元素与空闲初始元素（尚未开始播放时设置音量也能生效）
    const element = activeRef.current?.element ?? audioRef.current
    if (element !== null) element.volume = clamped
  }, [])

  const dismissError = useCallback(() => {
    setPlayError(null)
  }, [])

  const dismissMissing = useCallback(() => {
    setMissingNotice(null)
  }, [])

  const dismissSkipNotice = useCallback(() => {
    setSkipNotice(null)
  }, [])

  // 播放错误归类：HEAD 探测流地址，404 → 文件已不存在提示；其他 → 格式错误
  const classifyPlaybackError = useCallback(async (failed: Track) => {
    const token = activeRef.current?.token
    if (token === undefined) return
    if (probingPathRef.current === failed.path) return
    probingPathRef.current = failed.path
    const missing = await probeMissingFile(failed.path)
    if (probingPathRef.current === failed.path) {
      probingPathRef.current = null
    }
    // 探测期间用户已换曲/清空队列/重试：结果过期，直接丢弃
    if (activeRef.current?.token !== token) return
    if (attemptedPathRef.current !== failed.path) return
    if (missing) {
      setPlayError(null)
      setMissingNotice(failed)
    } else {
      setMissingNotice(null)
      setPlayError(failed)
    }
  }, [])

  // 统一播放失败处理：自动跳过开启时记录失败并切下一首，否则显示对应提示
  const handleFailure = useCallback((failed: Track, knownMissing: boolean) => {
    const active = activeRef.current
    if (active === null || active.track.path !== failed.path) return
    const token = active.token
    if (handledFailureTokenRef.current === token) return
    handledFailureTokenRef.current = token
    setPlaying(false)
    playingRef.current = false

    if (readAutoSkipUnplayable()) {
      failedPathsRef.current.add(failed.path)
      setPlayError(null)
      setMissingNotice(null)
      const tracks = queueRef.current
      const target = findAutoSkipIndex(
        tracks,
        indexRef.current,
        modeRef.current,
        failedPathsRef.current,
      )
      if (target >= 0) {
        startAtRef.current(tracks, target, { preserveFailures: true })
        return
      }
      // 队列中已没有可尝试的曲目：停止播放并给出一条汇总提示
      active.element.pause()
      retireActiveAudio(true)
      setSkipNotice('队列中的曲目均无法播放，已停止播放')
      return
    }

    if (knownMissing) {
      setPlayError(null)
      setMissingNotice(failed)
      return
    }
    void classifyPlaybackError(failed)
  }, [classifyPlaybackError, retireActiveAudio])
  handleFailureRef.current = handleFailure

  // 切换播放列表面板
  const toggleQueue = useCallback(() => {
    setQueueOpen((open) => !open)
  }, [])

  const closeQueue = useCallback(() => {
    setQueueOpen(false)
  }, [])

  // 采用其他标签页写入的本地快照：只同步播放列表/当前歌曲/模式，不自动播放
  const adoptExternalState = useCallback((remote: PersistedState) => {
    persistedSignatureRef.current = structuralSignature(remote)
    cancelPendingSwitch()
    retireActiveAudio(true)
    failedPathsRef.current.clear()
    queueRef.current = remote.queue
    indexRef.current = remote.index
    const nextTrack = remote.index >= 0 && remote.index < remote.queue.length
      ? remote.queue[remote.index]
      : null
    currentRef.current = nextTrack
    setQueue(remote.queue)
    setIndex(remote.index)
    if (remote.mode !== 'shuffle') historyRef.current = []
    setMode(remote.mode)
    setPlayError(null)
    setMissingNotice(null)
    setSkipNotice(null)
    setPlaying(false)
    playingRef.current = false
    setDuration(0)
    setPosition(0)
    attemptedPathRef.current = nextTrack?.path ?? null
    attemptedTrackRef.current = nextTrack
    if (nextTrack === null) return
    // 复用初始/空闲元素（若旧对象已退休则新建）但不自动播放；APE 延迟到点击播放时解码
    let element = audioRef.current
    if (element === null) {
      element = document.createElement('audio')
      element.style.display = 'none'
      const container = audioContainerRef.current
      if (container !== null) container.appendChild(element)
      else document.body.appendChild(element)
    }
    activateElement(element, nextTrack, false, true)
  }, [cancelPendingSwitch, retireActiveAudio, activateElement])

  // 挂载初始 audio 元素（供均衡器与恢复曲目使用）；卸载时清理全部定时器与对象
  useEffect(() => {
    const container = audioContainerRef.current
    if (container === null) return
    const element = document.createElement('audio')
    element.preload = 'auto'
    element.style.display = 'none'
    container.appendChild(element)
    audioRef.current = element
    setAudioEl(element)
    return () => {
      cancelPendingSwitch()
      retireActiveAudio(false)
      clearGcQueue()
      audioRef.current = null
      setAudioEl(null)
    }
  }, [cancelPendingSwitch, retireActiveAudio, clearGcQueue])

  // 恢复持久化曲目：初始元素作为暂停态播放对象，不自动播放，也不恢复进度；
  // APE 延迟到用户点击播放时再解码
  useEffect(() => {
    if (audioEl === null || restoredAppliedRef.current) return
    restoredAppliedRef.current = true
    const saved = restored
    if (saved.index < 0 || saved.index >= saved.queue.length) return
    const track = saved.queue[saved.index]
    activateElement(audioEl, track, false, true)
  }, [audioEl, restored, activateElement])

  // 队列/下标/模式变化：立即写入本地快照（只含播放列表/当前歌曲/模式，不含进度）
  useEffect(() => {
    const signature = structuralSignature({ queue, index, mode })
    if (persistedSignatureRef.current === signature) return
    persistedSignatureRef.current = signature
    writePersistedState({ queue, index, mode })
  }, [queue, index, mode])

  // 音量偏好变化：同步到当前活跃音频元素（未开始播放时同步到初始空闲元素）
  useEffect(() => {
    const element = activeRef.current?.element ?? audioRef.current
    if (element !== null) element.volume = volume
  }, [volume])

  // 同浏览器其他标签页写入快照：经 storage 事件同步（不含进度）
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== PLAYER_STORAGE_KEY || event.newValue === null) return
      let remote: PersistedState | null = null
      try {
        remote = parsePlayerState(JSON.parse(event.newValue) as unknown)
      } catch {
        remote = null
      }
      if (remote === null) return
      adoptExternalState(remote)
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [adoptExternalState])

  // 上下文值随相关状态变化重建
  const value = useMemo<PlayerContextValue>(() => ({
    queue, current, playing, mode, position, duration, volume, playError, missingNotice,
    decoding, skipNotice, queueOpen,
    audioElement: audioEl,
    play, toggle, stop, next, prev, setMode: changeMode, seek, setVolume, dismissError, dismissMissing,
    dismissSkipNotice,
    removeAt, removeMany, relocatePaths, clearQueue, toggleQueue, closeQueue,
  }), [queue, current, playing, mode, position, duration, volume, playError, missingNotice,
    decoding, skipNotice, queueOpen,
    audioEl,
    play, toggle, stop, next, prev, changeMode, seek, setVolume, dismissError, dismissMissing,
    dismissSkipNotice,
    removeAt, removeMany, relocatePaths, clearQueue, toggleQueue, closeQueue])

  return (
    <PlayerContext.Provider value={value}>
      {children}
      {/* 隐藏的音频容器：当前活跃的 <audio> 由播放逻辑创建并挂载于此 */}
      <div ref={audioContainerRef} style={{ display: 'none' }} />
      {/* APE 解码提示：整首解码期间展示，避免用户误以为卡住 */}
      {decoding && (
        <div className="player-notice" role="status">
          正在解码 APE 音频…
        </div>
      )}
      {/* 文件已不存在提示：只提示与暂停，队列保留，便于用户排查目录重构 */}
      {missingNotice !== null && (
        <div className="player-error" role="status">
          <span>
            「{missingNotice.name}」文件已不存在：{missingNotice.path}
            （可能已被移动或删除，队列保持不变）
          </span>
          <button type="button" className="player-error-dismiss" onClick={dismissMissing}>
            关闭
          </button>
        </div>
      )}
      {/* 播放失败提示条：含固定中文文案与下载兜底链接 */}
      {playError !== null && (
        <div className="player-error" role="alert">
          <span>「{playError.name}」该格式无法在线播放</span>
          <a className="player-error-download" href={downloadUrl(playError.path)} download>
            下载该文件
          </a>
          <button type="button" className="player-error-dismiss" onClick={dismissError}>
            关闭
          </button>
        </div>
      )}
      {/* 自动跳过全部失败后的汇总提示 */}
      {skipNotice !== null && (
        <div className="player-error" role="status">
          <span>{skipNotice}</span>
          <button type="button" className="player-error-dismiss" onClick={dismissSkipNotice}>
            关闭
          </button>
        </div>
      )}
    </PlayerContext.Provider>
  )
}

// 读取播放器上下文；必须在 PlayerProvider 内使用
export function usePlayer(): PlayerContextValue {
  const ctx = useContext(PlayerContext)
  if (!ctx) {
    throw new Error('usePlayer 必须在 PlayerProvider 内使用')
  }
  return ctx
}
