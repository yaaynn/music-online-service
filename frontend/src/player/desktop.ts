// 桌面桥接：仅在 Electron 壳内（window.mosDesktop 存在）把当前曲目与歌词行推送给主进程；
// Web 端不请求歌词、不挂定时器，行为与接入前完全一致
import { useCallback, useEffect, useRef } from 'react'
import type { LyricLine } from '../api/media'
import { fetchLyrics } from '../api/media'
import { usePlayer } from './PlayerContext'
import { lineEndTime, lineProgress } from './lyricsTiming'

// 推送给主进程的载荷形状（桌面歌词窗消费）
export interface DesktopLyricsPayload {
  title: string
  artist: string
  album: string
  position: number
  duration: number
  playing: boolean
  currentLyric: string
  nextLyric: string
  // 当前行卡拉 OK 填充比例（0~1）；无同步歌词或未进入首行时为 0
  lineProgress: number
}

// 预加载脚本暴露的桌面能力：只含两个白名单方法，不含任何 Node 能力
export interface MosDesktopApi {
  isDesktop: true
  updateLyrics(payload: DesktopLyricsPayload): void
  toggleLyricsWindow(): void
}

declare global {
  interface Window {
    // 可选：仅 Electron 壳内由 preload 注入，Web 环境为 undefined
    mosDesktop?: MosDesktopApi
  }
}

// 进度推送间隔：500ms 兼顾桌面歌词逐字填充的平滑度与 IPC 频率
const POSITION_PUSH_INTERVAL = 500

// 二分查找当前歌词行：取最后一个 time <= position 的行；
// position 早于首行时返回 -1（与 Lyrics 组件同一规则）
function activeLineIndex(lines: LyricLine[], position: number): number {
  let low = 0
  let high = lines.length - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (lines[mid].time <= position) {
      found = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return found
}

// 桌面桥接 hook：必须在使用 PlayerProvider 的子树内调用；
// Web 端（无 mosDesktop）整个 hook 空转，不产生任何副作用
export function useDesktopBridge(): void {
  const { current, position, duration, playing, mode } = usePlayer()
  // 特性检测：只有 preload 注入且显式标记 isDesktop 时才启用桥接
  const enabled = typeof window !== 'undefined' && window.mosDesktop?.isDesktop === true

  // 最新播放状态快照：异步回调（歌词响应、节流定时器）经 ref 读取最新值，避免闭包过期
  const stateRef = useRef({ current, position, duration, playing })
  stateRef.current = { current, position, duration, playing }

  // 当前曲目的同步歌词行：path 用于校验响应是否仍属于当前曲目
  const lyricsRef = useRef<{ path: string; lines: LyricLine[] } | null>(null)
  // 进度推送的尾随节流定时器句柄
  const pushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 首次渲染跳过进度定时器：初始状态由"状态变化立即推送"负责
  const skipFirstPositionRef = useRef(true)

  // 组装载荷：无当前曲时字段全部清空，供桌面歌词窗清屏
  const buildPayload = useCallback((): DesktopLyricsPayload => {
    const snapshot = stateRef.current
    const track = snapshot.current
    if (track === null) {
      return {
        title: '',
        artist: '',
        album: '',
        position: 0,
        duration: 0,
        playing: false,
        currentLyric: '',
        nextLyric: '',
        lineProgress: 0,
      }
    }
    // 只使用与当前曲目路径一致的歌词，切换曲目瞬间不会串用上一首
    const lyrics = lyricsRef.current
    const lines = lyrics !== null && lyrics.path === track.path ? lyrics.lines : []
    let currentLyric = ''
    let nextLyric = ''
    // 当前行的逐字填充比例：只有已进入某一行时才有意义
    let progress = 0
    if (lines.length > 0) {
      const index = activeLineIndex(lines, snapshot.position)
      if (index < 0) {
        // 早于首行：当前行为空、下一行为首行
        nextLyric = lines[0].text
      } else {
        currentLyric = lines[index].text
        nextLyric = index + 1 < lines.length ? lines[index + 1].text : ''
        progress = lineProgress(
          snapshot.position,
          lines[index].time,
          lineEndTime(lines, index, snapshot.duration),
        )
      }
    }
    return {
      // 标题优先取媒体标签，缺失时回退文件名
      title: track.media?.title || track.name,
      artist: track.media?.artist ?? '',
      album: track.media?.album ?? '',
      position: snapshot.position,
      duration: snapshot.duration,
      playing: snapshot.playing,
      currentLyric,
      nextLyric,
      lineProgress: progress,
    }
  }, [])

  // 立即推送：曲目/播放态/模式变化时调用；先取消待执行的进度推送，避免 1s 内重复
  const pushNow = useCallback(() => {
    if (pushTimerRef.current !== null) {
      clearTimeout(pushTimerRef.current)
      pushTimerRef.current = null
    }
    if (window.mosDesktop?.isDesktop !== true) return
    window.mosDesktop.updateLyrics(buildPayload())
  }, [buildPayload])

  // 当前曲变化：立即请求歌词并记入 ref；cancelled 标记丢弃旧曲的迟到响应
  useEffect(() => {
    if (!enabled) {
      lyricsRef.current = null
      return
    }
    const track = current
    if (track === null) {
      lyricsRef.current = null
      return
    }
    let cancelled = false
    lyricsRef.current = null
    fetchLyrics(track.path)
      .then((result) => {
        if (cancelled) return
        // 仅同步歌词可按时间定位；静态歌词无法对齐，按无歌词处理
        const lines = result.synced ? result.lines : []
        lyricsRef.current = { path: track.path, lines }
        // 歌词就绪后补推一次，暂停状态下也能让歌词窗拿到第一行
        if (lines.length > 0) pushNow()
      })
      .catch(() => {
        if (cancelled) return
        // 歌词请求失败视为无歌词，不抛错、不阻断曲目信息推送
        lyricsRef.current = { path: track.path, lines: [] }
      })
    return () => {
      cancelled = true
    }
  }, [enabled, current, pushNow])

  // 曲目/播放态/模式变化：立即推送（歌词可能尚未返回，先推送曲目基本信息）
  useEffect(() => {
    if (!enabled) return
    pushNow()
  }, [enabled, current, playing, mode, pushNow])

  // 进度变化：1s 尾随节流，窗口内多次变化只在尾部推送最后一次最新值
  useEffect(() => {
    if (!enabled) return
    if (skipFirstPositionRef.current) {
      skipFirstPositionRef.current = false
      return
    }
    if (pushTimerRef.current !== null) return
    pushTimerRef.current = setTimeout(() => {
      pushTimerRef.current = null
      if (window.mosDesktop?.isDesktop !== true) return
      window.mosDesktop.updateLyrics(buildPayload())
    }, POSITION_PUSH_INTERVAL)
  }, [enabled, position, buildPayload])

  // 卸载清理：丢弃待执行的推送定时器（不补发）
  useEffect(() => () => {
    if (pushTimerRef.current !== null) {
      clearTimeout(pushTimerRef.current)
      pushTimerRef.current = null
    }
  }, [])
}
