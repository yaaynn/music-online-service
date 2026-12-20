// 播放器上下文：维护播放队列、播放模式与进度状态，并渲染隐藏的 <audio> 播放载体；
// 播放失败时先用 HEAD 探测区分「文件已不存在」与「格式不支持」：
// 文件缺失只提示并暂停、保留队列（便于排查目录重构），格式问题沿用下载兜底，不吞错。
// 开启「无法播放时自动切换下一首」后，播放失败不再逐条弹错，而是自动跳过失败曲目，
// 并在全部曲目都失败时停止播放给出汇总提示，避免死循环与刷屏。
// APE 文件浏览器原生无法解码：由前端 WASM 解码为 WAV Blob 后再交给同一个 <audio> 播放。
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
  // 隐藏的 <audio> 播放载体：供均衡器等外部音频处理挂接 Web Audio 节点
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
  // 隐藏 <audio> 元素的引用：真正的播放载体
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
  // 音量偏好：初始化读取本地保存值，audio 挂载后应用到元素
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

  // 当前已设置到 audio 的曲目路径：探测结果返回时用它判断用户是否已切歌
  const attemptedPathRef = useRef<string | null>(null)
  // 当前实际尝试播放的曲目对象：错误归类时使用，避免闭包拿到旧曲目
  const attemptedTrackRef = useRef<Track | null>(null)
  // 加载尝试令牌：每次换源/取消解码递增，异步回调据此丢弃过期结果
  const attemptTokenRef = useRef(0)
  // 已处理过失败判定的尝试令牌：防止 error 事件与 play 拒绝重复触发跳过
  const handledFailureTokenRef = useRef(-1)
  // 本轮连续自动跳过中已失败的路径集合：每首只尝试一次，手动操作时清空
  const failedPathsRef = useRef<Set<string>>(new Set())
  // APE 解码取消控制器与已生成的 Blob URL
  const apeAbortRef = useRef<AbortController | null>(null)
  const apeUrlRef = useRef<string | null>(null)
  // 正在探测的路径：同一路径的错误事件只发起一次 HEAD，避免重复请求
  const probingPathRef = useRef<string | null>(null)
  // 随机播放历史栈：记录实际播放过的曲目路径（栈顶为上一首）。
  // 仅服务于随机模式的「上一曲」回退，不写盘、不参与跨设备同步；
  // 记录路径而不是下标，队列增删后仍能按路径找回对应曲目
  const historyRef = useRef<string[]>([])
  // play 的稳定依赖镜像：队列/模式/当前曲/下标的最新值。
  // play 若直接依赖这些状态，引用会随每次切歌变化，
  // 导致以 play 为依赖的 effect（如播放页 Seeder）在切歌后重复执行并重置队列
  const queueRef = useRef(queue)
  queueRef.current = queue
  const indexRef = useRef(index)
  indexRef.current = index
  const modeRef = useRef(mode)
  modeRef.current = mode
  const currentRef = useRef(current)
  currentRef.current = current

  // audio 元素引用镜像：供不随渲染重建的回调（恢复、外部快照采用）读取，
  // 避免 audioEl 状态挂载导致这些 effect 重复执行
  const audioRef = useRef<HTMLAudioElement | null>(null)

  // 最近一次落盘/采用的结构签名：避免重复写盘，以及标签页间来回回声
  const persistedSignatureRef = useRef<string>('')

  // 前向引用：失败处理与起播函数互相调用，经 ref 在渲染期绑定最新实现，避免循环依赖
  const handleFailureRef = useRef<(track: Track, knownMissing: boolean) => void>(() => {})
  const startAtRef = useRef<
    (tracks: Track[], idx: number, options?: { preserveFailures?: boolean }) => void
  >(() => {})

  // 取消进行中的 APE 解码并释放已生成的 Blob URL；同时递增令牌使旧异步回调失效
  const releaseApeLoad = useCallback(() => {
    attemptTokenRef.current += 1
    if (apeAbortRef.current !== null) {
      apeAbortRef.current.abort()
      apeAbortRef.current = null
    }
    if (apeUrlRef.current !== null) {
      revokeApeUrl(apeUrlRef.current)
      apeUrlRef.current = null
    }
    setDecoding(false)
  }, [])

  // 仅取消进行中的解码（保留已解码的 Blob URL 与当前曲目）
  const cancelPendingDecode = useCallback(() => {
    if (apeAbortRef.current !== null) {
      apeAbortRef.current.abort()
      apeAbortRef.current = null
      attemptTokenRef.current += 1
      setDecoding(false)
    }
  }, [])

  // 采用其他标签页写入的本地快照（storage 事件）：只同步播放列表/当前歌曲/模式，
  // 不恢复进度；换曲一律暂停并换源，绝不自动播放
  const adoptExternalState = useCallback((remote: PersistedState) => {
    // 记录该签名：紧随其后的持久化 effect 命中时跳过写盘，避免标签页间回声
    persistedSignatureRef.current = structuralSignature(remote)
    releaseApeLoad()
    setQueue(remote.queue)
    setIndex(remote.index)
    // 切到非随机模式时清空本地历史：旧历史不再适用于新的模式语义
    if (remote.mode !== 'shuffle') historyRef.current = []
    setMode(remote.mode)
    setPlayError(null)
    setMissingNotice(null)
    setSkipNotice(null)
    failedPathsRef.current.clear()
    setPlaying(false)
    setDuration(0)
    setPosition(0)
    const nextTrack = remote.index >= 0 && remote.index < remote.queue.length
      ? remote.queue[remote.index]
      : null
    attemptedPathRef.current = nextTrack?.path ?? null
    attemptedTrackRef.current = nextTrack
    const audio = audioRef.current
    if (audio !== null) {
      audio.pause()
      if (nextTrack !== null) {
        if (isApe(nextTrack.path)) {
          // APE 不自动解码：清空源，等用户点击播放时再加载
          audio.removeAttribute('src')
        } else {
          audio.src = streamUrl(nextTrack.path)
        }
      }
    }
  }, [releaseApeLoad])

  // 发起播放并处理被拒绝的 Promise：被拒绝时复位播放态；
  // 若媒体已进入错误态则直接走失败处理（错误态下再次 play 可能不再派发 error 事件）。
  // token 用于丢弃切歌后迟到的拒绝回调
  const playAudio = useCallback((audio: HTMLAudioElement, token: number) => {
    const result = audio.play()
    if (result !== undefined && typeof result.catch === 'function') {
      result.catch(() => {
        if (token !== attemptTokenRef.current) return
        setPlaying(false)
        if (audio.error !== null) {
          const failed = attemptedTrackRef.current
          if (failed !== null) handleFailureRef.current(failed, false)
        }
      })
    }
  }, [])

  // 加载指定曲目到 audio 元素：APE 走前端 WASM 解码为 Blob URL，其余直接使用流地址
  const loadTrack = useCallback((track: Track, autoplay: boolean) => {
    const audio = audioRef.current
    attemptTokenRef.current += 1
    const token = attemptTokenRef.current
    // 取消上一轮 APE 解码并释放旧 Blob URL
    if (apeAbortRef.current !== null) {
      apeAbortRef.current.abort()
      apeAbortRef.current = null
    }
    if (apeUrlRef.current !== null) {
      revokeApeUrl(apeUrlRef.current)
      apeUrlRef.current = null
    }
    setDecoding(false)
    attemptedPathRef.current = track.path
    attemptedTrackRef.current = track
    if (audio === null) return

    if (isApe(track.path)) {
      const controller = new AbortController()
      apeAbortRef.current = controller
      setDecoding(true)
      decodeApeToWavUrl(track.path, controller.signal)
        .then((url) => {
          // 解码期间已切歌/停止：释放本次生成的 URL，不覆盖当前播放
          if (token !== attemptTokenRef.current) {
            revokeApeUrl(url)
            return
          }
          apeAbortRef.current = null
          apeUrlRef.current = url
          setDecoding(false)
          audio.src = url
          if (autoplay) playAudio(audio, token)
        })
        .catch((error: unknown) => {
          if (token !== attemptTokenRef.current) return
          apeAbortRef.current = null
          setDecoding(false)
          if (isAbortError(error)) return
          // 拉取 404 视为文件缺失，其余（解码失败/网络错误）按格式错误兜底
          const missing = error instanceof ApeFetchError && error.status === 404
          handleFailureRef.current(track, missing)
        })
      return
    }

    audio.src = streamUrl(track.path)
    if (autoplay) playAudio(audio, token)
  }, [playAudio])

  // 从指定队列与下标开始播放：换源（APE 为异步解码）并发起播放；
  // preserveFailures 用于自动跳过链内部，避免清空本轮已失败曲目记录
  const startAt = useCallback((
    tracks: Track[],
    idx: number,
    options?: { preserveFailures?: boolean },
  ) => {
    setQueue(tracks)
    setIndex(idx)
    setPlaying(true)
    setPlayError(null)
    // 换曲即清除上一次的缺失提示与汇总提示
    setMissingNotice(null)
    setSkipNotice(null)
    // 换曲时复位进度与时长：避免新曲 timeupdate 到来前进度条沿用上一曲的刻度
    setPosition(0)
    setDuration(0)
    if (!options?.preserveFailures) failedPathsRef.current.clear()
    loadTrack(tracks[idx], true)
  }, [loadTrack])
  startAtRef.current = startAt

  // 压入随机播放历史：只记录曲目路径；连续相同的曲目不入栈，
  // 避免随机命中当前曲后「上一曲」原地不动
  const pushHistory = useCallback((path: string) => {
    const history = historyRef.current
    if (history.length > 0 && history[history.length - 1] === path) return
    history.push(path)
  }, [])

  // 以完整队列播放，start 为起始下标。
  // 随机模式下：
  //   - 同一队列内手动点歌：把当前曲记入历史，之后「上一曲」可回到刚才那首；
  //   - 换一个队列（如从文件库重新播放）：清空历史，旧曲目已不在当前队列中。
  // 依赖数组只保留稳定引用（镜像 ref），保证 play 不随切歌变化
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

  // 播放/暂停切换：交替调用元素桩对应的原生 play/pause
  const toggle = useCallback(() => {
    const audio = audioRef.current
    const cur = currentRef.current
    if (audio === null || cur === null) return
    if (playing) {
      audio.pause()
      setPlaying(false)
      return
    }
    // 手动恢复播放：清空本轮失败记录与提示，允许重新尝试
    failedPathsRef.current.clear()
    setSkipNotice(null)
    setPlayError(null)
    setMissingNotice(null)
    setPlaying(true)
    if (isApe(cur.path)) {
      // 已解码完成且源仍指向该 Blob：直接恢复；否则重新解码
      if (apeUrlRef.current !== null && audio.getAttribute('src') === apeUrlRef.current) {
        playAudio(audio, attemptTokenRef.current)
      } else {
        loadTrack(cur, true)
      }
      return
    }
    // 音频元素处于错误态时直接 play 会继续失败且可能不再派发 error 事件：重新设置源后再播放
    if (audio.error !== null) {
      loadTrack(cur, true)
      return
    }
    playAudio(audio, attemptTokenRef.current)
  }, [playing, loadTrack, playAudio])

  // 停止：暂停音频并把进度回到起点，保留当前曲目与队列（清空队列由 clearQueue 负责）；
  // 停止后按播放即可从 0:00 重新播放当前曲
  const stop = useCallback(() => {
    const cur = currentRef.current
    if (cur === null) return
    // 正在解码 APE 时停止：取消解码，保留当前曲目
    cancelPendingDecode()
    const audio = audioRef.current
    if (audio !== null) {
      audio.pause()
      // 直接写回 0：停止需要立即生效；媒体未就绪时该赋值只设置默认起点，不会报错
      try {
        audio.currentTime = 0
      } catch {
        // 个别环境不支持 seek 时仅影响进度起点，不阻断停止
      }
    }
    setPlaying(false)
    setPosition(0)
  }, [cancelPendingDecode])

  // 下一曲：随机模式记录当前曲后随机挑一首；循环/单曲循环模式队尾绕回队首；
  // 顺序模式队尾不再前进、就地停止（current 不变、playing=false）
  const next = useCallback(() => {
    if (queue.length === 0) return
    if (mode === 'shuffle') {
      // 随机向下的目标；命中仍是当前曲时跳过入栈，
      // 否则「上一曲」会先回到同一首、需要多按一次
      const target = Math.floor(Math.random() * queue.length)
      if (target !== index && current !== null) pushHistory(current.path)
      startAt(queue, target)
    } else if (mode === 'loop' || mode === 'single') {
      // 单曲循环下手动下一首仍切歌，避免模式按钮看起来失效；
      // 自动播完的重播逻辑在 ended 事件中单独处理
      startAt(queue, (index + 1) % queue.length)
    } else if (index < queue.length - 1) {
      startAt(queue, index + 1)
    } else {
      // 顺序模式队尾：就地停止。除 UI 状态外必须真正暂停 <audio>，
      // 否则媒体继续出声而底栏已显示"播放"（audioEl 可能尚未挂载，需判空）
      cancelPendingDecode()
      audioRef.current?.pause()
      setPlaying(false)
      setSkipNotice(null)
    }
  }, [queue, index, mode, current, pushHistory, startAt, cancelPendingDecode])

  // 上一曲：随机模式只按历史回退；循环/单曲循环模式首尾循环；顺序模式队首不再后退
  const prev = useCallback(() => {
    if (queue.length === 0) return
    if (mode === 'shuffle') {
      // 从历史栈顶逐项回退：曲目可能已被删除/移出队列，
      // 找不到就继续向前弹；历史为空时保持当前曲不动（不再随机）
      while (historyRef.current.length > 0) {
        const targetPath = historyRef.current.pop()
        if (targetPath === undefined) break
        const targetIndex = queue.findIndex((track) => track.path === targetPath)
        if (targetIndex >= 0 && targetIndex !== index) {
          startAt(queue, targetIndex)
          return
        }
      }
      return
    }
    if (mode === 'loop' || mode === 'single') {
      startAt(queue, (index - 1 + queue.length) % queue.length)
    } else if (index > 0) {
      startAt(queue, index - 1)
    }
  }, [queue, index, mode, startAt])

  // 切换播放模式：离开随机模式时清空历史，
  // 避免下次进入随机模式后「上一曲」退回到旧模式时期的曲目
  const changeMode = useCallback((nextMode: PlayMode) => {
    if (nextMode !== 'shuffle') historyRef.current = []
    setMode(nextMode)
  }, [])

  // 移除队列中指定下标的曲目（语义锁定）：
  // 下标非法 → 无操作；移除当前曲之前 → 下标前移、音频继续；移除当前曲之后 → 下标与播放不变；
  // 移除当前曲 → 自动播放"下一首"（新队列中同位置，若删的是队尾则回落到新队尾），
  // 移除后队列为空则停止并复位所有播放态
  const removeAt = useCallback((i: number) => {
    if (!Number.isInteger(i) || i < 0 || i >= queue.length) return
    const newQueue = queue.filter((_, idx) => idx !== i)
    // 移除当前曲之前的项：仅下标前移，不重新换源，保持原曲继续播放
    if (i < index) {
      setQueue(newQueue)
      setIndex(index - 1)
      return
    }
    // 移除当前曲之后的项：队列缩短，下标与播放状态均不变
    if (i > index) {
      setQueue(newQueue)
      return
    }
    // 移除的正是当前曲：剩余为空则彻底停止并复位
    if (newQueue.length === 0) {
      releaseApeLoad()
      audioRef.current?.pause()
      setQueue([])
      setIndex(-1)
      setPlaying(false)
      setPosition(0)
      setDuration(0)
      setPlayError(null)
      setMissingNotice(null)
      setSkipNotice(null)
      failedPathsRef.current.clear()
      attemptedPathRef.current = null
      attemptedTrackRef.current = null
      // 队列已清空：历史中的曲目都不再可播放
      historyRef.current = []
      return
    }
    // 剩余非空：从新队列的同位置起播（删队尾时回落到新队尾），自动播放下一首
    startAt(newQueue, Math.min(i, newQueue.length - 1))
  }, [queue, index, startAt, releaseApeLoad])

  // 清空队列：停止音频并复位进度/时长/错误提示，current 随之变为 null
  const clearQueue = useCallback(() => {
    releaseApeLoad()
    audioRef.current?.pause()
    setQueue([])
    setIndex(-1)
    setPlaying(false)
    setPosition(0)
    setDuration(0)
    setPlayError(null)
    setMissingNotice(null)
    setSkipNotice(null)
    failedPathsRef.current.clear()
    // 清空后不再有任何"当前尝试播放"的路径，未返回的错误探测结果全部作废
    attemptedPathRef.current = null
    attemptedTrackRef.current = null
    // 随机历史同样清空：所有曲目已不在队列中
    historyRef.current = []
  }, [releaseApeLoad])

  // 批量移除队列下标：先过滤非法下标，再一次性计算新队列。
  // 当前曲未被移除时只修正下标、不打断播放；当前曲被移除时自动续播后面的第一首。
  const removeMany = useCallback((indices: number[]) => {
    const removeSet = new Set(
      indices.filter((i) => Number.isInteger(i) && i >= 0 && i < queue.length),
    )
    if (removeSet.size === 0) return
    const newQueue = queue.filter((_, i) => !removeSet.has(i))
    // 全部移除等同清空
    if (newQueue.length === 0) {
      clearQueue()
      return
    }
    // 当前曲未被移除（或本来就没有当前曲）：只修正下标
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
    // 当前曲被移除：从原位置之后找第一首保留曲目，再换算到新队列下标
    let candidate = -1
    for (let i = index + 1; i < queue.length; i += 1) {
      if (!removeSet.has(i)) {
        candidate = i
        break
      }
    }
    // 后面没有保留曲目时回落到新队尾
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

  // 文件改名/移动后让队列跟随新路径：
  // 与后端 RelocatePaths 同口径——命中 oldPath 本身或以 oldPath + "/" 开头的项，
  // 把该前缀替换为 newPath；目录移动因此能一次改写目录下全部曲目。
  // 没有命中项时直接返回，不改状态、不触发无意义的持久化写入。
  const relocatePaths = useCallback((oldPath: string, newPath: string) => {
    // 空路径（目录根）与同路径无需迁移
    if (oldPath === '' || newPath === '' || oldPath === newPath) return
    const childPrefix = oldPath + '/'
    // 计算单条路径迁移后的值；不命中时原样返回，便于提前判断是否有改动
    const remap = (p: string): string => {
      if (p === oldPath) return newPath
      if (p.startsWith(childPrefix)) return newPath + p.slice(oldPath.length)
      return p
    }
    // 队列中没有任何项命中本次移动：保持原状态
    if (!queue.some((t) => remap(t.path) !== t.path)) return

    // 队列项只改写 path；name/标签属于加入时的展示快照，保持原样
    const nextQueue = queue.map((t) => ({ ...t, path: remap(t.path) }))
    setQueue(nextQueue)
    // 历史栈中的路径同样迁移，否则文件移动后「上一曲」会按旧路径找不到曲目
    historyRef.current = historyRef.current.map(remap)

    // 缺失/格式错误提示中的曲目同样跟随新路径，避免提示继续展示旧地址
    setMissingNotice((prev) => (prev === null ? null : { ...prev, path: remap(prev.path) }))
    setPlayError((prev) => (prev === null ? null : { ...prev, path: remap(prev.path) }))

    // 当前已加载曲目被移动：换源到新路径；
    // 原本处于播放态则继续播放（换源失败的细节仍由统一失败处理兜底）
    const loaded = attemptedPathRef.current
    if (loaded !== null && remap(loaded) !== loaded) {
      const nextPath = remap(loaded)
      const movedTrack = nextQueue.find((t) => t.path === nextPath) ?? null
      attemptedPathRef.current = nextPath
      if (movedTrack !== null) attemptedTrackRef.current = movedTrack
      if (isApe(nextPath)) {
        // APE 需要按新路径重新拉取解码（loadTrack 内部会取消旧解码并释放旧 Blob）
        if (movedTrack !== null) loadTrack(movedTrack, playing)
      } else {
        attemptTokenRef.current += 1
        const token = attemptTokenRef.current
        const audio = audioRef.current
        if (audio !== null) {
          audio.src = streamUrl(nextPath)
          if (playing) playAudio(audio, token)
        }
      }
    }
  }, [queue, playing, loadTrack, playAudio])

  // 进度跳转：写回 audio.currentTime 并同步 UI（jsdom/部分浏览器不立即派发 timeupdate）；
  // 进度不持久化也不上报服务端
  const seek = useCallback((sec: number) => {
    const audio = audioRef.current
    if (audio === null) return
    audio.currentTime = sec
    setPosition(sec)
  }, [])

  // 音量设置：0~1，作用到 audio 元素并写入本地偏好（跨启动保留）
  const setVolume = useCallback((v: number) => {
    const clamped = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1
    setVolumeState(clamped)
    setLocalItem(VOLUME_STORAGE_KEY, String(clamped))
    const audio = audioRef.current
    if (audio !== null) audio.volume = clamped
  }, [])

  // 关闭播放错误提示
  const dismissError = useCallback(() => {
    setPlayError(null)
  }, [])

  // 关闭「文件已不存在」提示：只隐藏提示，队列与当前曲目保持原样
  const dismissMissing = useCallback(() => {
    setMissingNotice(null)
  }, [])

  // 关闭自动跳过全部失败的汇总提示
  const dismissSkipNotice = useCallback(() => {
    setSkipNotice(null)
  }, [])

  // 播放错误归类：HEAD 探测流地址，404 → 文件已不存在提示；
  // 其他结果 → 沿用原有的格式错误 + 下载兜底。探测结果仅在用户未切歌时生效。
  const classifyPlaybackError = useCallback(async (failed: Track) => {
    // 同一路径只发起一次探测，避免 error/play 拒绝连续触发造成重复请求
    if (probingPathRef.current === failed.path) return
    probingPathRef.current = failed.path
    const token = attemptTokenRef.current
    const missing = await probeMissingFile(failed.path)
    if (probingPathRef.current === failed.path) {
      probingPathRef.current = null
    }
    // 探测期间用户已换曲/清空队列/重试：结果过期，直接丢弃
    if (token !== attemptTokenRef.current) return
    if (attemptedPathRef.current !== failed.path) return
    if (missing) {
      // 文件缺失：暂停等待用户处理（可能正在重构目录），不移除队列项
      setPlayError(null)
      setMissingNotice(failed)
    } else {
      setMissingNotice(null)
      setPlayError(failed)
    }
  }, [])

  // 统一播放失败处理：
  // - 自动跳过开启：记录失败曲目并切下一首，不逐条展示错误条；全部失败时停止并给出汇总提示；
  // - 自动跳过关闭：文件缺失只提示，其余经 HEAD 探测归类后展示对应提示。
  const handleFailure = useCallback((failed: Track, knownMissing: boolean) => {
    // 同一次加载尝试只处理一次失败，避免 error 事件与 play 拒绝重复触发
    if (handledFailureTokenRef.current === attemptTokenRef.current) return
    handledFailureTokenRef.current = attemptTokenRef.current
    setPlaying(false)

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
      // 队列中已没有可尝试的曲目：停止播放并给出一条汇总提示，避免无限循环
      audioRef.current?.pause()
      setSkipNotice('队列中的曲目均无法播放，已停止播放')
      return
    }

    if (knownMissing) {
      // 已知文件缺失（如 APE 拉取 404）：无需再 HEAD 探测
      setPlayError(null)
      setMissingNotice(failed)
      return
    }
    void classifyPlaybackError(failed)
  }, [classifyPlaybackError])
  handleFailureRef.current = handleFailure

  // 切换播放列表面板：底栏与全屏播放页共用同一开关
  const toggleQueue = useCallback(() => {
    setQueueOpen((open) => !open)
  }, [])

  // 关闭播放列表面板：供遮罩、关闭按钮与 Esc 复用（可重复调用，幂等）
  const closeQueue = useCallback(() => {
    setQueueOpen(false)
  }, [])

  // 绑定 audio 元素事件：timeupdate 同步进度；ended 自动切下一首（顺序队尾由 next 就地停止）；
  // error 先复位播放态并交给统一失败处理（自动跳过或错误提示）
  useEffect(() => {
    if (!audioEl) return
    const handleTimeUpdate = () => {
      setPosition(audioEl.currentTime)
      setDuration(Number.isFinite(audioEl.duration) ? audioEl.duration : 0)
    }
    const handleEnded = () => {
      // 单曲循环：自然播完重播当前曲；其余模式沿用 next 的推进规则
      if (mode === 'single' && queue.length > 0 && index >= 0) {
        startAt(queue, index)
      } else {
        next()
      }
    }
    const handleError = () => {
      // 先校验会话：媒体流 401 也会触发 error，若会话失效应走全局登录重定向，
      // 而不是误报"该格式无法在线播放"（ensureAuthorized 静默处理失败）
      void ensureAuthorized()
      // 播放失败后音频已经停止：同步复位播放态，避免底栏仍显示"暂停"可续播的假象
      setPlaying(false)
      // 使用实际尝试播放的曲目，避免切歌后闭包仍指向旧曲
      const failed = attemptedTrackRef.current ?? currentRef.current
      if (failed !== null) handleFailureRef.current(failed, false)
    }
    audioEl.addEventListener('timeupdate', handleTimeUpdate)
    audioEl.addEventListener('ended', handleEnded)
    audioEl.addEventListener('error', handleError)
    return () => {
      audioEl.removeEventListener('timeupdate', handleTimeUpdate)
      audioEl.removeEventListener('ended', handleEnded)
      audioEl.removeEventListener('error', handleError)
    }
  }, [audioEl, next, mode, queue, index, startAt])

  // 队列/下标/模式变化：立即写入本地快照（只含播放列表/当前歌曲/模式，不含进度）；
  // 签名相同（例如由其他标签页采用）时跳过，避免重复写盘与回声
  useEffect(() => {
    const signature = structuralSignature({ queue, index, mode })
    if (persistedSignatureRef.current === signature) return
    persistedSignatureRef.current = signature
    writePersistedState({ queue, index, mode })
  }, [queue, index, mode])

  // 音量偏好变化：同步到音频元素（audio 挂载后也会触发一次，恢复上次音量）
  useEffect(() => {
    if (audioEl) audioEl.volume = volume
  }, [audioEl, volume])

  // 同浏览器其他标签页写入快照：经 storage 事件同步播放列表/当前歌曲/模式（不含进度）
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

  // 恢复持久化曲目：audio 元素挂载后换源，但不发起播放，也不恢复进度（从 0 开始）；
  // duration 保持 0，待 timeupdate 事件自然同步；APE 曲目延迟到用户点击播放时再解码
  useEffect(() => {
    if (!audioEl) return
    const saved = restored
    if (saved.index < 0 || saved.index >= saved.queue.length) return
    const track = saved.queue[saved.index]
    // 恢复的曲目即当前尝试源：若加载失败，错误探测需要据此判断结果是否仍有效
    attemptedPathRef.current = track.path
    attemptedTrackRef.current = track
    if (isApe(track.path)) {
      audioEl.removeAttribute('src')
      return
    }
    audioEl.src = streamUrl(track.path)
  }, [audioEl, restored])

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

  // 挂载 audio 元素：同时写入状态（驱动依赖它的 effect）与引用（供稳定回调读取）
  const attachAudio = useCallback((el: HTMLAudioElement | null) => {
    audioRef.current = el
    setAudioEl(el)
  }, [])

  return (
    <PlayerContext.Provider value={value}>
      {children}
      {/* 隐藏的音频播放载体：src 由 play/next/prev 动态设置，经回调 ref 暴露给状态逻辑 */}
      <audio ref={attachAudio} preload="auto" style={{ display: 'none' }} />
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
