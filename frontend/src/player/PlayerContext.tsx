// 播放器上下文：维护播放队列、播放模式与进度状态，并渲染隐藏的 <audio> 播放载体；
// 播放失败（浏览器无法解码等）时记录出错曲目并渲染中文提示 + 下载兜底链接，不吞错
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { MediaInfo } from '../api/files'
import { downloadUrl } from '../api/files'
import { streamUrl } from '../api/media'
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
  play(tracks: Track[], start: number): void
  toggle(): void
  next(): void
  prev(): void
  setMode(m: PlayMode): void
  seek(sec: number): void
  setVolume(v: number): void
  dismissError(): void
}

const PlayerContext = createContext<PlayerContextValue | null>(null)

// 播放器 Provider：包住需要播放能力的子树（文件页与底部播放条共享同一实例）
export function PlayerProvider({ children }: { children: ReactNode }) {
  // 隐藏 <audio> 元素的引用：真正的播放载体
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null)
  const [queue, setQueue] = useState<Track[]>([])
  const [index, setIndex] = useState(-1)
  const [playing, setPlaying] = useState(false)
  const [mode, setMode] = useState<PlayMode>('ordered')
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(0)
  const [playError, setPlayError] = useState<Track | null>(null)

  // 当前曲目由队列与下标派生（下标越界时视为无播放内容）
  const current = index >= 0 && index < queue.length ? queue[index] : null

  // 从指定队列与下标开始播放：换源（赋值 src 自动重载）并发起播放
  const startAt = useCallback((tracks: Track[], idx: number) => {
    setQueue(tracks)
    setIndex(idx)
    setPlaying(true)
    setPlayError(null)
    // 换曲时复位进度与时长：避免新曲 timeupdate 到来前进度条沿用上一曲的刻度
    setPosition(0)
    setDuration(0)
    if (audioEl) {
      audioEl.src = streamUrl(tracks[idx].path)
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

  // 绑定 audio 元素事件：timeupdate 同步进度；ended 自动切下一首（顺序队尾由 next 就地停止）；
  // error 记录出错曲目（播放失败提示由下方 UI 渲染）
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
      if (current !== null) setPlayError(current)
      // 播放失败后音频已经停止：同步复位播放态，避免底栏仍显示"暂停"可续播的假象
      setPlaying(false)
    }
    audioEl.addEventListener('timeupdate', handleTimeUpdate)
    audioEl.addEventListener('ended', handleEnded)
    audioEl.addEventListener('error', handleError)
    return () => {
      audioEl.removeEventListener('timeupdate', handleTimeUpdate)
      audioEl.removeEventListener('ended', handleEnded)
      audioEl.removeEventListener('error', handleError)
    }
  }, [audioEl, next, current])

  // 上下文值随相关状态变化重建
  const value = useMemo<PlayerContextValue>(() => ({
    queue, current, playing, mode, position, duration, playError,
    play, toggle, next, prev, setMode, seek, setVolume, dismissError,
  }), [queue, current, playing, mode, position, duration, playError,
    play, toggle, next, prev, setMode, seek, setVolume, dismissError])

  return (
    <PlayerContext.Provider value={value}>
      {children}
      {/* 隐藏的音频播放载体：src 由 play/next/prev 动态设置，经回调 ref 暴露给状态逻辑 */}
      <audio ref={setAudioEl} preload="auto" style={{ display: 'none' }} />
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
