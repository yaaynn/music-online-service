// 播放器上下文：维护播放队列、播放模式与进度状态，并渲染隐藏的 <audio> 播放载体；
// 播放失败时先用 HEAD 探测区分「文件已不存在」与「格式不支持」：
// 文件缺失只提示并暂停、保留队列（便于排查目录重构），格式问题沿用下载兜底，不吞错。
// 跨端同步：本机快照始终写入 localStorage，同浏览器其他标签页经 storage 事件即时跟随；
// 服务端快照按 revision 判定新旧，启动与切回页面时拉取合并。
// 播放/暂停、音量、播放列表面板保持本机行为，采用远端队列时绝不自动播放
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { downloadUrl } from '../api/files'
import { probeMissingFile, streamUrl } from '../api/media'
import { ensureAuthorized } from '../api/client'
import { fetchPlayerState, putPlayerPosition, putPlayerState } from '../api/player'
import {
  PLAYER_STORAGE_KEY,
  parsePlayerState,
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
  playError: Track | null
  // 文件已不存在的曲目：仅暂停并提示，不从队列移除，便于用户排查/修复路径
  missingNotice: Track | null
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

// 播放中向服务端上报进度的周期：兼顾跨设备新鲜度与请求量
const POSITION_SYNC_INTERVAL_MS = 5000

// 切回页面时拉取服务端快照的节流窗口：避免频繁切窗导致请求风暴
const FOCUS_SYNC_THROTTLE_MS = 30000

// 结构签名：队列路径/名称 + 当前下标 + 模式。
// 用于区分「只有进度不同」与「队列/当前曲/模式不同」：前者不回推整份快照，避免两端反复覆盖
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
  const [position, setPosition] = useState(restored.position)
  const [duration, setDuration] = useState(0)
  const [playError, setPlayError] = useState<Track | null>(null)
  // 文件已不存在提示：与 playError 互斥，只暂停不改队列
  const [missingNotice, setMissingNotice] = useState<Track | null>(null)
  // 播放列表面板开关：只存在于内存，刷新后恢复为关闭（不属于持久化快照）
  const [queueOpen, setQueueOpen] = useState(false)

  // 当前曲目由队列与下标派生（下标越界时视为无播放内容）
  const current = index >= 0 && index < queue.length ? queue[index] : null

  // 当前已设置到 audio 的曲目路径：探测结果返回时用它判断用户是否已切歌
  const attemptedPathRef = useRef<string | null>(null)
  // 正在探测的路径：同一路径的错误事件只发起一次 HEAD，避免重复请求
  const probingPathRef = useRef<string | null>(null)
  // 随机播放历史栈：记录实际播放过的曲目路径（栈顶为上一首）。
  // 仅服务于随机模式的「上一曲」回退，不写盘、不参与跨设备同步；
  // 记录路径而不是下标，队列增删后仍能按路径找回对应曲目
  const historyRef = useRef<string[]>([])
  // play 的稳定依赖镜像：队列/模式/当前曲的最新值。
  // play 若直接依赖这些状态，引用会随每次切歌变化，
  // 导致以 play 为依赖的 effect（如播放页 Seeder）在切歌后重复执行并重置队列
  const queueRef = useRef(queue)
  queueRef.current = queue
  const modeRef = useRef(mode)
  modeRef.current = mode
  const currentRef = useRef(current)
  currentRef.current = current

  // audio 元素引用镜像：供不随渲染重建的回调（水合/跨端同步）读取，
  // 避免 audioEl 状态挂载导致这些 effect 重复执行
  const audioRef = useRef<HTMLAudioElement | null>(null)

  // 服务端快照版本号：成功写入后单调前进，用于判定两端快照的新旧
  const revisionRef = useRef(restored.revision)
  // 启动水合是否结束：结束前只恢复本地，不把本地状态回推服务端
  const hydratedRef = useRef(false)
  // 最近一次由远端采用的结构签名：结构变化 effect 命中时跳过回推，避免回声
  const remoteSignatureRef = useRef<string | null>(null)
  // 播放态/进度的最新值镜像：供异步回调与事件监听读取，避免闭包拿到旧值
  const playingRef = useRef(false)
  playingRef.current = playing
  const positionRef = useRef(position)
  positionRef.current = position
  // 恢复进度的令牌：每次换源/采用远端时递增，丢弃迟到的 loadedmetadata 回调
  const restoreTokenRef = useRef(0)
  // 上一轮的播放态：用于识别「播放 → 暂停」的瞬间并立即上报最终进度
  const wasPlayingRef = useRef(false)

  // 最新状态快照：供定时器与上报逻辑读取（渲染期同步，保证回调拿到最新值）
  const snapshotRef = useRef<PersistedState>({ ...restored })
  snapshotRef.current = { queue, index, mode, position, revision: revisionRef.current }

  // 本地进度写盘的节流定时器；播放中服务端进度上报的周期定时器
  const positionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const positionPushTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // 进度副作用首次执行（挂载）不启动定时器：初始状态已由结构变化 effect 落盘
  const skipFirstPositionRef = useRef(true)

  // 把进度写入音频元素：媒体元数据未就绪时延后到 loadedmetadata；
  // token 与 restoreTokenRef 比对，丢弃被后续换曲/采用远端覆盖的迟到回调
  const syncAudioPosition = useCallback((audio: HTMLAudioElement, sec: number, token: number) => {
    const apply = () => {
      if (token !== restoreTokenRef.current) return
      try {
        audio.currentTime = sec
      } catch {
        // 个别环境不支持 seek 时仅影响进度起点，不影响播放
      }
    }
    if (audio.readyState >= 1) {
      apply()
      return
    }
    audio.addEventListener('loadedmetadata', apply, { once: true })
  }, [])

  // 整份快照推送到服务端：成功后记录递增的 revision，并把它写回本地快照；
  // 失败静默（服务端不可用时本机播放与本地持久化不受影响）
  const pushFullState = useCallback(() => {
    const snap = snapshotRef.current
    void putPlayerState({
      queue: snap.queue,
      index: snap.index,
      mode: snap.mode,
      position: snap.position,
    }).then((res) => {
      if (res.revision > revisionRef.current) {
        revisionRef.current = res.revision
        // 同步镜像中的 revision，避免后续本地写入把它覆盖回旧值
        snapshotRef.current = { ...snapshotRef.current, revision: res.revision }
        writePersistedState(snapshotRef.current)
      }
    }).catch(() => {
      // 服务端不可用：保留本地状态，等下一次变更或切回页面时再推送
    })
  }, [])

  // 只上报进度（不递增 revision）：服务端按 index + path 守卫，当前曲已变化时自动忽略；
  // sec 缺省取音频元素的实时进度，便于暂停/跳转等场景传入精确值
  const pushPosition = useCallback((sec?: number) => {
    if (!hydratedRef.current) return
    const snap = snapshotRef.current
    if (snap.index < 0 || snap.index >= snap.queue.length) return
    const track = snap.queue[snap.index]
    let value = sec
    if (value === undefined) {
      const audio = audioRef.current
      value = audio !== null && Number.isFinite(audio.currentTime) && audio.currentTime >= 0
        ? audio.currentTime
        : positionRef.current
    }
    if (!Number.isFinite(value) || value < 0) return
    void putPlayerPosition({ index: snap.index, path: track.path, position: value }).catch(() => {
      // 进度上报失败不影响播放，等待下一次周期上报
    })
  }, [])

  // 采用一份远端快照（服务端 GET、其他标签页 storage 事件共用）：
  // 结构变化才重建队列；同一首歌只对齐进度，播放中不 seek；
  // 换曲一律暂停并换源，绝不自动播放。persist=false 用于 storage 事件（写入方已落盘）
  const adoptRemoteState = useCallback((remote: PersistedState, persist = true) => {
    // 版本号取双方较大值：避免采用较旧快照后把本地 revision 调低
    const nextRevision = Math.max(revisionRef.current, remote.revision)
    revisionRef.current = nextRevision
    snapshotRef.current = { ...snapshotRef.current, revision: nextRevision }

    const local = snapshotRef.current
    const remoteSig = structuralSignature(remote)

    // 结构一致（队列/下标/模式相同）：只同步进度，不重建队列状态，也不会触发整份回推
    if (structuralSignature(local) === remoteSig) {
      if (persist) writePersistedState({ ...local, revision: nextRevision })
      const sec = Math.max(0, remote.position)
      // 本页正在播放时不打断当前播放；暂停态才跟随远端进度
      if (!playingRef.current) {
        setPosition(sec)
        positionRef.current = sec
        if (audioRef.current !== null) {
          syncAudioPosition(audioRef.current, sec, restoreTokenRef.current)
        }
      }
      return
    }

    // 结构变化：登记该签名来自远端，紧随其后的结构变化 effect 据此跳过回推
    remoteSignatureRef.current = remoteSig
    setQueue(remote.queue)
    setIndex(remote.index)
    // 远端切到非随机模式时清空本地历史：旧历史不再适用于新的模式语义
    if (remote.mode !== 'shuffle') historyRef.current = []
    setMode(remote.mode)
    if (persist) writePersistedState({ ...remote, revision: nextRevision })

    // 远端已换曲：旧的错误/缺失提示不再适用
    setPlayError(null)
    setMissingNotice(null)

    const remoteCurrent = remote.index >= 0 && remote.index < remote.queue.length
      ? remote.queue[remote.index]
      : null
    const localCurrent = local.index >= 0 && local.index < local.queue.length
      ? local.queue[local.index]
      : null

    // 同一首歌：不换源、不打断播放；暂停态才把进度对齐到远端
    if (remoteCurrent !== null && localCurrent !== null && remoteCurrent.path === localCurrent.path) {
      if (!playingRef.current) {
        const sec = Math.max(0, remote.position)
        setPosition(sec)
        positionRef.current = sec
        if (audioRef.current !== null) {
          syncAudioPosition(audioRef.current, sec, restoreTokenRef.current)
        }
      }
      return
    }

    // 换曲（含远端为空队列）：暂停并换源，绝不自动发声；
    // 新令牌使启动恢复等尚未触发的 loadedmetadata 回调失效。
    // 同时复位播放态镜像，避免暂停副作用把上一首的进度误报到新曲上
    restoreTokenRef.current += 1
    const token = restoreTokenRef.current
    wasPlayingRef.current = false
    setPlaying(false)
    playingRef.current = false
    setDuration(0)
    const sec = Math.max(0, remote.position)
    setPosition(sec)
    positionRef.current = sec
    const audio = audioRef.current
    if (audio !== null) {
      audio.pause()
      if (remoteCurrent !== null) {
        attemptedPathRef.current = remoteCurrent.path
        audio.src = streamUrl(remoteCurrent.path)
        syncAudioPosition(audio, sec, token)
      } else {
        attemptedPathRef.current = null
      }
    } else {
      attemptedPathRef.current = remoteCurrent?.path ?? null
    }
  }, [syncAudioPosition])

  // 从指定队列与下标开始播放：换源（赋值 src 自动重载）并发起播放
  const startAt = useCallback((tracks: Track[], idx: number) => {
    // 换曲即使尚未触发的恢复进度回调失效（光标位置只属于上一首）
    restoreTokenRef.current += 1
    setQueue(tracks)
    setIndex(idx)
    setPlaying(true)
    setPlayError(null)
    // 换曲即清除上一次的缺失提示
    setMissingNotice(null)
    // 换曲时复位进度与时长：避免新曲 timeupdate 到来前进度条沿用上一曲的刻度
    setPosition(0)
    setDuration(0)
    positionRef.current = 0
    if (audioEl) {
      audioEl.src = streamUrl(tracks[idx].path)
      // 记录当前实际尝试播放的路径，供异步错误探测判断结果是否过期
      attemptedPathRef.current = tracks[idx].path
      // play() 可能因格式不支持而 reject（NotSupportedError）：必须 catch，
      // 否则 void 丢弃会变成未处理的 Promise 拒绝；失败细节由 error 事件统一兜底展示
      audioEl.play().catch(() => { /* 失败经 error 事件统一兜底展示 */ })
    }
  }, [audioEl])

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

  // 停止：暂停音频并把进度回到起点，保留当前曲目与队列（清空队列由 clearQueue 负责）；
  // 停止后按播放即可从 0:00 重新播放当前曲
  const stop = useCallback(() => {
    if (current === null) return
    if (audioEl !== null) {
      audioEl.pause()
      // 直接写回 0：停止需要立即生效；媒体未就绪时该赋值只设置默认起点，不会报错
      try {
        audioEl.currentTime = 0
      } catch {
        // 个别环境不支持 seek 时仅影响进度起点，不阻断停止
      }
    }
    setPlaying(false)
    setPosition(0)
    positionRef.current = 0
    // 立即上报 0 进度：其他设备无需等下一次周期上报即可看到起点
    pushPosition(0)
  }, [audioEl, current, pushPosition])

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
      audioEl?.pause()
      setPlaying(false)
    }
  }, [queue, index, mode, current, pushHistory, startAt, audioEl])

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
      audioEl?.pause()
      setQueue([])
      setIndex(-1)
      setPlaying(false)
      setPosition(0)
      setDuration(0)
      setPlayError(null)
      setMissingNotice(null)
      attemptedPathRef.current = null
      // 队列已清空：历史中的曲目都不再可播放
      historyRef.current = []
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
    // 随机历史同样清空：所有曲目已不在队列中
    historyRef.current = []
  }, [audioEl])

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

    // 当前已加载曲目被移动：换源到新路径并按原进度恢复；
    // 原本处于播放态则继续播放（换源失败的细节仍由 error 事件统一兜底）
    const loaded = attemptedPathRef.current
    if (loaded !== null && remap(loaded) !== loaded) {
      const nextPath = remap(loaded)
      attemptedPathRef.current = nextPath
      if (audioEl) {
        const resumeAt = position
        audioEl.src = streamUrl(nextPath)
        // 换源后旧回调全部作废，元数据就绪后把进度恢复到换源前的位置
        restoreTokenRef.current += 1
        syncAudioPosition(audioEl, resumeAt, restoreTokenRef.current)
        if (playing) {
          audioEl.play().catch(() => { /* 失败经 error 事件统一兜底展示 */ })
        }
      }
    }
  }, [queue, audioEl, position, playing, syncAudioPosition])

  // 进度跳转：写回 audio.currentTime 并同步 UI（jsdom/部分浏览器不立即派发 timeupdate）；
  // 同时立即上报服务端，避免等周期上报期间其他设备仍显示旧进度
  const seek = useCallback((sec: number) => {
    if (!audioEl) return
    audioEl.currentTime = sec
    setPosition(sec)
    positionRef.current = sec
    pushPosition(sec)
  }, [audioEl, pushPosition])

  // 音量设置：0~1，直接作用到 audio 元素（音量为本机偏好，不参与跨端同步）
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
  }, [audioEl, next, current, classifyPlaybackError, mode, queue, index, startAt])

  // 队列/下标/模式变化：立即写入本地快照，并取消尚未执行的进度节流写入；
  // 水合结束后同时把整份快照推送服务端；远端采用的回声由 remoteSignatureRef 抑制
  useEffect(() => {
    if (positionTimerRef.current !== null) {
      clearTimeout(positionTimerRef.current)
      positionTimerRef.current = null
    }
    const signature = structuralSignature({ queue, index, mode })
    if (remoteSignatureRef.current === signature) {
      // 本轮变化来自远端采用：本地与服务端都已落盘，跳过写入与回推
      remoteSignatureRef.current = null
      return
    }
    writePersistedState(snapshotRef.current)
    if (hydratedRef.current) pushFullState()
  }, [queue, index, mode, pushFullState])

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
      writePersistedState(snapshotRef.current)
    }, 1000)
  }, [position])

  // 播放中每 5 秒上报一次进度；暂停或无当前曲时停止上报
  useEffect(() => {
    if (!playing || current === null) return
    positionPushTimerRef.current = setInterval(() => { pushPosition() }, POSITION_SYNC_INTERVAL_MS)
    return () => {
      if (positionPushTimerRef.current !== null) {
        clearInterval(positionPushTimerRef.current)
        positionPushTimerRef.current = null
      }
    }
  }, [playing, current, pushPosition])

  // 从播放转为暂停/停止时立即上报最终进度（含出错自动停止），避免周期上报延迟
  useEffect(() => {
    if (wasPlayingRef.current && !playing) pushPosition()
    wasPlayingRef.current = playing
  }, [playing, pushPosition])

  // 卸载清理：丢弃待执行的本地写盘与服务端上报定时器（契约约定无需 flush）
  useEffect(() => () => {
    if (positionTimerRef.current !== null) {
      clearTimeout(positionTimerRef.current)
      positionTimerRef.current = null
    }
    if (positionPushTimerRef.current !== null) {
      clearInterval(positionPushTimerRef.current)
      positionPushTimerRef.current = null
    }
  }, [])

  // 启动同步：先按本地快照恢复（惰性初始化），再拉取服务端快照合并；
  // 服务端为空时以本机队列做种子；revision 更高则采用远端；更低则回推本机。
  // 令牌用于 StrictMode 二次执行时丢弃前一次的迟到响应
  const hydrateTokenRef = useRef(0)
  useEffect(() => {
    const token = ++hydrateTokenRef.current
    const hydrate = async () => {
      try {
        const remote = parsePlayerState(await fetchPlayerState())
        if (token !== hydrateTokenRef.current || remote === null) return
        if (remote.revision === 0) {
          // 服务端尚无快照：本地有队列则作为种子推送（不自动播放）
          if (snapshotRef.current.queue.length > 0) pushFullState()
          return
        }
        if (remote.revision > revisionRef.current) {
          adoptRemoteState(remote)
          return
        }
        if (remote.revision < revisionRef.current) {
          pushFullState()
          return
        }
        // revision 相同：结构一致则对齐进度，否则以本机为准回推
        if (structuralSignature(remote) === structuralSignature(snapshotRef.current)) {
          adoptRemoteState(remote)
        } else {
          pushFullState()
        }
      } catch {
        // 服务端不可用：保留本地恢复结果，播放不受影响
      } finally {
        if (token === hydrateTokenRef.current) hydratedRef.current = true
      }
    }
    void hydrate()
  }, [adoptRemoteState, pushFullState])

  // 切回页面：拉取服务端快照合并（30 秒节流）；本地 revision 更高或同版本结构不同则回推
  useEffect(() => {
    let lastPullAt = Date.now()
    const pull = () => {
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastPullAt < FOCUS_SYNC_THROTTLE_MS) return
      lastPullAt = now
      void fetchPlayerState()
        .then((raw) => {
          const remote = parsePlayerState(raw)
          if (remote === null) return
          if (remote.revision > revisionRef.current) {
            adoptRemoteState(remote)
          } else if (remote.revision < revisionRef.current) {
            pushFullState()
          } else if (structuralSignature(remote) === structuralSignature(snapshotRef.current)) {
            adoptRemoteState(remote)
          } else {
            // 同版本但结构不同：双方都有未同步改动，以本机为准回推
            pushFullState()
          }
        })
        .catch(() => { /* 服务端不可用：保留本机状态 */ })
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') pull()
    }
    window.addEventListener('focus', pull)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('focus', pull)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [adoptRemoteState, pushFullState])

  // 同浏览器其他标签页写入快照：经 storage 事件即时跟随（含队列、当前曲、模式与进度）；
  // 写入方已落盘，这里 persist=false 避免再次写入造成标签页间回声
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
      adoptRemoteState(remote, false)
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [adoptRemoteState])

  // 恢复持久化曲目：audio 元素挂载后换源，但不发起播放；
  // 进度需等媒体元数据就绪后再同步到 currentTime（readyState 0 时设置可能被忽略），
  // duration 保持 0，待 timeupdate 事件自然同步，进度条此时不可拖动；
  // 令牌确保远端水合换曲后，这里迟到的回调不会把新曲进度改回旧值
  useEffect(() => {
    if (!audioEl) return
    const saved = restored
    if (saved.index < 0 || saved.index >= saved.queue.length) return
    restoreTokenRef.current += 1
    const token = restoreTokenRef.current
    audioEl.src = streamUrl(saved.queue[saved.index].path)
    // 恢复的曲目即当前尝试源：若加载失败，错误探测需要据此判断结果是否仍有效
    attemptedPathRef.current = saved.queue[saved.index].path
    syncAudioPosition(audioEl, saved.position, token)
    return () => {
      // 令牌递增使尚未触发的 loadedmetadata 回调失效
      if (token === restoreTokenRef.current) restoreTokenRef.current += 1
    }
  }, [audioEl, restored, syncAudioPosition])

  // 上下文值随相关状态变化重建
  const value = useMemo<PlayerContextValue>(() => ({
    queue, current, playing, mode, position, duration, playError, missingNotice, queueOpen,
    audioElement: audioEl,
    play, toggle, stop, next, prev, setMode: changeMode, seek, setVolume, dismissError, dismissMissing,
    removeAt, removeMany, relocatePaths, clearQueue, toggleQueue, closeQueue,
  }), [queue, current, playing, mode, position, duration, playError, missingNotice, queueOpen,
    audioEl,
    play, toggle, stop, next, prev, changeMode, seek, setVolume, dismissError, dismissMissing,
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
