// 播放器上下文：维护播放队列、播放模式与进度状态，并渲染隐藏的 <audio> 播放载体；
// 播放失败时先用 HEAD 探测区分「文件已不存在」与「格式不支持」：
// 文件缺失只提示并暂停、保留队列（便于排查目录重构），格式问题沿用下载兜底，不吞错
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { MediaInfo } from '../api/files'
import { downloadUrl } from '../api/files'
import { probeMissingFile, streamUrl } from '../api/media'
import { ensureAuthorized } from '../api/client'

// 播放队列中的单曲：path 用于拼流/封面/下载地址，name 兜底展示，media 为后端解析的标签
export interface Track {
  path: string
  name: string
  media: MediaInfo | null
}

// 播放模式：顺序播放 / 列表循环 / 随机播放
export type PlayMode = 'ordered' | 'loop' | 'shuffle'

// 上下文值形状：队列/当前曲/播放态/模式/进度/时长/出错曲目 + 各操作
interface PlayerContextValue {
  queue: Track[]
  current: Track | null
  playing: boolean
  mode: PlayMode
  position: number
  duration: number
  playError: Track | null
  // 文件已不存在的曲目：仅暂停并提示，不从队列移除，便于用户排查/修复路径
  missingNotice: Track | null
  // 播放列表面板是否展开：仅内存状态，不持久化
  queueOpen: boolean
  // 打开/关闭播放列表面板（同一入口切换）
  toggleQueue(): void
  // 关闭播放列表面板（遮罩点击、关闭按钮、Esc 共用）
  closeQueue(): void
  play(tracks: Track[], start: number): void
  toggle(): void
  next(): void
  prev(): void
  setMode(m: PlayMode): void
  seek(sec: number): void
  setVolume(v: number): void
  dismissError(): void
  // 关闭「文件已不存在」提示（队列与当前曲目保持不变）
  dismissMissing(): void
  // 移除队列中指定下标的曲目（语义见实现处注释）
  removeAt(i: number): void
  // 文件改名/移动后让队列与提示中的路径跟随新位置（前缀规则与后端一致）
  relocatePaths(oldPath: string, newPath: string): void
  // 清空整个队列并停止播放
  clearQueue(): void
}

const PlayerContext = createContext<PlayerContextValue | null>(null)

// localStorage 持久化键：保存队列/下标/模式/进度，刷新后可恢复
const STORAGE_KEY = 'mos:player'

// 合法的播放模式集合：用于恢复时校验持久化内容
const PLAY_MODES: PlayMode[] = ['ordered', 'loop', 'shuffle']

// 持久化快照形状：严格只有 queue/index/mode/position 四个字段（duration 不入库）
interface PersistedState {
  queue: Track[]
  index: number
  mode: PlayMode
  position: number
}

// 空状态：解析失败、形状非法或下标越界时统一回退到该值
function emptyState(): PersistedState {
  return { queue: [], index: -1, mode: 'ordered', position: 0 }
}

// 校验标签对象形状：不合法时降级为 null，不影响队列项本身的恢复
// （持久化格式只强制要求 path/name 为字符串，media 属于可选附加信息）
function isMediaInfo(value: unknown): value is MediaInfo {
  if (typeof value !== 'object' || value === null) return false
  const media = value as Record<string, unknown>
  return typeof media.title === 'string'
    && typeof media.artist === 'string'
    && typeof media.album === 'string'
    && typeof media.hasCover === 'boolean'
}

// 读取并校验持久化状态：任何异常或不合法都按空状态处理，绝不抛错
function readPersisted(): PersistedState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return emptyState()
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return emptyState()
    const { queue, index, mode, position } = parsed as Record<string, unknown>
    // 基础形状校验：任一项不合法则整体按空处理
    if (
      !Array.isArray(queue)
      || !Number.isInteger(index)
      || typeof mode !== 'string'
      || !PLAY_MODES.includes(mode as PlayMode)
      || typeof position !== 'number'
      || !Number.isFinite(position)
      || position < 0
    ) {
      return emptyState()
    }
    // 队列项校验：每项必须是对象且 path/name 为字符串
    const tracks: Track[] = []
    for (const item of queue) {
      if (typeof item !== 'object' || item === null) return emptyState()
      const track = item as Record<string, unknown>
      if (typeof track.path !== 'string' || typeof track.name !== 'string') return emptyState()
      tracks.push({
        path: track.path,
        name: track.name,
        media: isMediaInfo(track.media) ? track.media : null,
      })
    }
    // 下标合法范围 [-1, queue.length-1]；越界视为空队列（模式仍保留）
    // Number.isInteger 不是类型守卫，校验通过后显式收窄为 number
    const idx = index as number
    if (idx < -1 || idx >= tracks.length) {
      return { ...emptyState(), mode: mode as PlayMode }
    }
    return {
      queue: tracks,
      index: idx,
      mode: mode as PlayMode,
      position,
    }
  } catch {
    // JSON 损坏或存储不可用时同样按空处理，避免启动即崩溃
    return emptyState()
  }
}

// 写入持久化状态：存储不可用（无痕模式/配额不足）时静默忽略，不影响播放
function writePersisted(state: PersistedState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // 写盘失败不阻断播放逻辑
  }
}

// 播放器 Provider：包住需要播放能力的子树（文件页与底部播放条共享同一实例）
export function PlayerProvider({ children }: { children: ReactNode }) {
  // 隐藏 <audio> 元素的引用：真正的播放载体
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null)
  // 挂载时读取一次持久化状态（惰性初始化，仅首次渲染求值）；恢复不自动播放
  const [restored] = useState(readPersisted)
  const [queue, setQueue] = useState<Track[]>(restored.queue)
  const [index, setIndex] = useState(restored.index)
  const [playing, setPlaying] = useState(false)
  const [mode, setMode] = useState<PlayMode>(restored.mode)
  const [position, setPosition] = useState(restored.position)
  const [duration, setDuration] = useState(0)
  const [playError, setPlayError] = useState<Track | null>(null)
  // 文件已不存在提示：与 playError 互斥，只暂停不改队列
  const [missingNotice, setMissingNotice] = useState<Track | null>(null)
  // 播放列表面板开关：只存在于内存，刷新后恢复为关闭（不属于持久化快照）
  const [queueOpen, setQueueOpen] = useState(false)

  // 当前已设置到 audio 的曲目路径：探测结果返回时用它判断用户是否已切歌
  const attemptedPathRef = useRef<string | null>(null)
  // 正在探测的路径：同一路径的错误事件只发起一次 HEAD，避免重复请求
  const probingPathRef = useRef<string | null>(null)

  // 最新状态快照：供 1s 节流的定时器回调读取（渲染期同步，保证回调拿到最新值）
  const snapshotRef = useRef<PersistedState>(restored)
  snapshotRef.current = { queue, index, mode, position }
  // 进度写盘的节流定时器句柄；null 表示当前没有待执行的写入
  const positionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 进度副作用首次执行（挂载）不启动定时器：初始状态已由下面的立即写入落盘
  const skipFirstPositionRef = useRef(true)

  // 当前曲目由队列与下标派生（下标越界时视为无播放内容）
  const current = index >= 0 && index < queue.length ? queue[index] : null

  // 从指定队列与下标开始播放：换源（赋值 src 自动重载）并发起播放
  const startAt = useCallback((tracks: Track[], idx: number) => {
    setQueue(tracks)
    setIndex(idx)
    setPlaying(true)
    setPlayError(null)
    // 换曲即清除上一次的缺失提示
    setMissingNotice(null)
    // 换曲时复位进度与时长：避免新曲 timeupdate 到来前进度条沿用上一曲的刻度
    setPosition(0)
    setDuration(0)
    if (audioEl) {
      audioEl.src = streamUrl(tracks[idx].path)
      // 记录当前实际尝试播放的路径，供异步错误探测判断结果是否过期
      attemptedPathRef.current = tracks[idx].path
      // play() 可能因格式不支持而 reject（NotSupportedError）：必须 catch，
      // 否则 void 丢弃会变成未处理的 Promise 拒绝；失败细节由 error 事件统一兜底展示
      audioEl.play().catch(() => { /* 失败经 error 事件统一兜底展示 */ })
    }
  }, [audioEl])

  // 以完整队列播放，start 为起始下标
  const play = useCallback((tracks: Track[], start: number) => {
    startAt(tracks, start)
  }, [startAt])

  // 播放/暂停切换：交替调用元素桩对应的原生 play/pause
  const toggle = useCallback(() => {
    if (!audioEl || current === null) return
    if (playing) {
      audioEl.pause()
      setPlaying(false)
    } else {
      // 恢复播放：play() 同样可能 reject（格式不支持等），catch 避免未处理拒绝；
      // 失败细节由 error 事件统一兜底展示
      audioEl.play().catch(() => { /* 失败经 error 事件统一兜底展示 */ })
      setPlaying(true)
    }
  }, [audioEl, current, playing])

  // 下一曲：随机模式任意位置随机挑一首；循环模式队尾绕回队首；
  // 顺序模式队尾不再前进、就地停止（current 不变、playing=false）
  const next = useCallback(() => {
    if (queue.length === 0) return
    if (mode === 'shuffle') {
      startAt(queue, Math.floor(Math.random() * queue.length))
    } else if (mode === 'loop') {
      startAt(queue, (index + 1) % queue.length)
    } else if (index < queue.length - 1) {
      startAt(queue, index + 1)
    } else {
      // 顺序模式队尾：就地停止。除 UI 状态外必须真正暂停 <audio>，
      // 否则媒体继续出声而底栏已显示"播放"（audioEl 可能尚未挂载，需判空）
      audioEl?.pause()
      setPlaying(false)
    }
  }, [queue, index, mode, startAt, audioEl])

  // 上一曲：与 next 对称；顺序模式队首不再后退
  const prev = useCallback(() => {
    if (queue.length === 0) return
    if (mode === 'shuffle') {
      startAt(queue, Math.floor(Math.random() * queue.length))
    } else if (mode === 'loop') {
      startAt(queue, (index - 1 + queue.length) % queue.length)
    } else if (index > 0) {
      startAt(queue, index - 1)
    }
  }, [queue, index, mode, startAt])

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
      audioEl?.pause()
      setQueue([])
      setIndex(-1)
      setPlaying(false)
      setPosition(0)
      setDuration(0)
      setPlayError(null)
      setMissingNotice(null)
      attemptedPathRef.current = null
      return
    }
    // 剩余非空：从新队列的同位置起播（删队尾时回落到新队尾），自动播放下一首
    startAt(newQueue, Math.min(i, newQueue.length - 1))
  }, [queue, index, audioEl, startAt])

  // 清空队列：停止音频并复位进度/时长/错误提示，current 随之变为 null
  const clearQueue = useCallback(() => {
    audioEl?.pause()
    setQueue([])
    setIndex(-1)
    setPlaying(false)
    setPosition(0)
    setDuration(0)
    setPlayError(null)
    setMissingNotice(null)
    // 清空后不再有任何"当前尝试播放"的路径，未返回的错误探测结果全部作废
    attemptedPathRef.current = null
  }, [audioEl])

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

    // 缺失/格式错误提示中的曲目同样跟随新路径，避免提示继续展示旧地址
    setMissingNotice((prev) => (prev === null ? null : { ...prev, path: remap(prev.path) }))
    setPlayError((prev) => (prev === null ? null : { ...prev, path: remap(prev.path) }))

    // 当前已加载曲目被移动：换源到新路径并按原进度恢复；
    // 原本处于播放态则继续播放（换源失败的细节仍由 error 事件统一兜底）
    const loaded = attemptedPathRef.current
    if (loaded !== null && remap(loaded) !== loaded) {
      const nextPath = remap(loaded)
      attemptedPathRef.current = nextPath
      if (audioEl) {
        const resumeAt = position
        audioEl.src = streamUrl(nextPath)
        // 元数据就绪后再写入 currentTime：过早赋值在真实浏览器中会被忽略
        const restorePosition = () => {
          try {
            audioEl.currentTime = resumeAt
          } catch {
            // 个别环境不支持 seek 时仅影响进度起点，不影响播放
          }
        }
        if (audioEl.readyState >= 1) {
          restorePosition()
        } else {
          audioEl.addEventListener('loadedmetadata', restorePosition, { once: true })
        }
        if (playing) {
          audioEl.play().catch(() => { /* 失败经 error 事件统一兜底展示 */ })
        }
      }
    }
  }, [queue, audioEl, position, playing])

  // 进度跳转：写回 audio.currentTime 并同步 UI（jsdom/部分浏览器不立即派发 timeupdate）
  const seek = useCallback((sec: number) => {
    if (!audioEl) return
    audioEl.currentTime = sec
    setPosition(sec)
  }, [audioEl])

  // 音量设置：0~1，直接作用到 audio 元素
  const setVolume = useCallback((v: number) => {
    if (audioEl) audioEl.volume = v
  }, [audioEl])

  // 关闭播放错误提示
  const dismissError = useCallback(() => {
    setPlayError(null)
  }, [])

  // 关闭「文件已不存在」提示：只隐藏提示，队列与当前曲目保持原样
  const dismissMissing = useCallback(() => {
    setMissingNotice(null)
  }, [])

  // 播放错误归类：HEAD 探测流地址，404 → 文件已不存在提示；
  // 其他结果 → 沿用原有的格式错误 + 下载兜底。探测结果仅在用户未切歌时生效。
  const classifyPlaybackError = useCallback(async (failed: Track) => {
    // 同一路径只发起一次探测，避免 error/play 拒绝连续触发造成重复请求
    if (probingPathRef.current === failed.path) return
    probingPathRef.current = failed.path
    const missing = await probeMissingFile(failed.path)
    if (probingPathRef.current === failed.path) {
      probingPathRef.current = null
    }
    // 探测期间用户已换曲/清空队列：结果过期，直接丢弃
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

  // 切换播放列表面板：底栏与全屏播放页共用同一开关
  const toggleQueue = useCallback(() => {
    setQueueOpen((open) => !open)
  }, [])

  // 关闭播放列表面板：供遮罩、关闭按钮与 Esc 复用（可重复调用，幂等）
  const closeQueue = useCallback(() => {
    setQueueOpen(false)
  }, [])

  // 绑定 audio 元素事件：timeupdate 同步进度；ended 自动切下一首（顺序队尾由 next 就地停止）；
  // error 先复位播放态并异步归类（文件缺失只提示，其余走格式错误兜底）
  useEffect(() => {
    if (!audioEl) return
    const handleTimeUpdate = () => {
      setPosition(audioEl.currentTime)
      setDuration(Number.isFinite(audioEl.duration) ? audioEl.duration : 0)
    }
    const handleEnded = () => { next() }
    const handleError = () => {
      // 先校验会话：媒体流 401 也会触发 error，若会话失效应走全局登录重定向，
      // 而不是误报"该格式无法在线播放"（ensureAuthorized 静默处理失败）
      void ensureAuthorized()
      // 播放失败后音频已经停止：同步复位播放态，避免底栏仍显示"暂停"可续播的假象
      setPlaying(false)
      if (current !== null) {
        // 异步判定错误类型：404 提示文件不存在，其他展示格式错误兜底
        void classifyPlaybackError(current)
      }
    }
    audioEl.addEventListener('timeupdate', handleTimeUpdate)
    audioEl.addEventListener('ended', handleEnded)
    audioEl.addEventListener('error', handleError)
    return () => {
      audioEl.removeEventListener('timeupdate', handleTimeUpdate)
      audioEl.removeEventListener('ended', handleEnded)
      audioEl.removeEventListener('error', handleError)
    }
  }, [audioEl, next, current, classifyPlaybackError])

  // 队列/下标/模式变化：立即落盘，并取消尚未执行的进度节流写入（本次写入已含最新进度）
  useEffect(() => {
    if (positionTimerRef.current !== null) {
      clearTimeout(positionTimerRef.current)
      positionTimerRef.current = null
    }
    writePersisted(snapshotRef.current)
  }, [queue, index, mode])

  // 进度变化：1s 节流写盘（timeupdate 高频触发，窗口内多次变化只在尾部写入最新值）；
  // 首次执行（挂载）跳过，卸载时仅清理定时器、不做 flush
  useEffect(() => {
    if (skipFirstPositionRef.current) {
      skipFirstPositionRef.current = false
      return
    }
    if (positionTimerRef.current !== null) return
    positionTimerRef.current = setTimeout(() => {
      positionTimerRef.current = null
      writePersisted(snapshotRef.current)
    }, 1000)
  }, [position])

  // 卸载清理：丢弃待执行的进度写入（契约约定无需 flush）
  useEffect(() => () => {
    if (positionTimerRef.current !== null) {
      clearTimeout(positionTimerRef.current)
      positionTimerRef.current = null
    }
  }, [])

  // 恢复持久化曲目：audio 元素挂载后换源，但不发起播放；
  // 进度需等媒体元数据就绪后再同步到 currentTime（readyState 0 时设置可能被忽略），
  // duration 保持 0，待 timeupdate 事件自然同步，进度条此时不可拖动
  useEffect(() => {
    if (!audioEl) return
    const saved = restored
    if (saved.index < 0 || saved.index >= saved.queue.length) return
    audioEl.src = streamUrl(saved.queue[saved.index].path)
    // 恢复的曲目即当前尝试源：若加载失败，错误探测需要据此判断结果是否仍有效
    attemptedPathRef.current = saved.queue[saved.index].path
    // 把恢复的进度同步到音频元素；真实浏览器在元数据加载前可能忽略赋值，故延后到 loadedmetadata
    const syncPosition = () => {
      try {
        audioEl.currentTime = saved.position
      } catch {
        // 个别环境不支持 seek 时忽略，仅影响进度起点，不影响播放
      }
    }
    if (audioEl.readyState >= 1) {
      syncPosition()
      return
    }
    audioEl.addEventListener('loadedmetadata', syncPosition, { once: true })
    return () => {
      audioEl.removeEventListener('loadedmetadata', syncPosition)
    }
  }, [audioEl, restored])

  // 上下文值随相关状态变化重建
  const value = useMemo<PlayerContextValue>(() => ({
    queue, current, playing, mode, position, duration, playError, missingNotice, queueOpen,
    play, toggle, next, prev, setMode, seek, setVolume, dismissError, dismissMissing,
    removeAt, relocatePaths, clearQueue, toggleQueue, closeQueue,
  }), [queue, current, playing, mode, position, duration, playError, missingNotice, queueOpen,
    play, toggle, next, prev, setMode, seek, setVolume, dismissError, dismissMissing,
    removeAt, relocatePaths, clearQueue, toggleQueue, closeQueue])

  return (
    <PlayerContext.Provider value={value}>
      {children}
      {/* 隐藏的音频播放载体：src 由 play/next/prev 动态设置，经回调 ref 暴露给状态逻辑 */}
      <audio ref={setAudioEl} preload="auto" style={{ display: 'none' }} />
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
