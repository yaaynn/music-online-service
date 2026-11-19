// 系统媒体会话桥接：把操作系统下发的媒体键信号（播放/暂停/上一曲/下一曲/停止）
// 映射到播放器动作，并把当前曲目信息与播放态同步给系统（媒体控制中心、锁屏、耳机线控）。
// 浏览器与 Electron（Chromium）都实现 Media Session API；不支持的环境整个 hook 空转。
import { useEffect, useRef } from 'react'
import { coverUrl } from '../api/media'
import { usePlayer } from './PlayerContext'

// 需要注册的系统动作：与页面上的播控按钮一一对应
const ACTIONS = ['play', 'pause', 'previoustrack', 'nexttrack', 'stop'] as const
type MediaAction = (typeof ACTIONS)[number]

// 读取 navigator.mediaSession：jsdom 等环境不存在该对象，返回 null 让调用方直接跳过
function getMediaSession(): MediaSession | null {
  if (typeof navigator === 'undefined') return null
  // 以可选字段读取，避免在未实现该 API 的环境下访问报错
  const session = (navigator as Navigator & { mediaSession?: MediaSession }).mediaSession
  return session ?? null
}

// 读取 MediaMetadata 构造函数：同样做运行时特性检测（测试环境通常没有该全局）
function getMediaMetadata(): typeof MediaMetadata | null {
  return typeof MediaMetadata === 'function' ? MediaMetadata : null
}

// 媒体会话 hook：必须在使用 PlayerProvider 的子树内调用；
// Web 端浏览器支持时由系统媒体面板展示曲目并可被媒体键控制
export function useMediaSession(): void {
  const { current, playing, toggle, stop, next, prev } = usePlayer()

  // 最新动作与播放态镜像：系统 handler 只在挂载时注册一次，内部经 ref 读取最新值，
  // 避免每次状态变化都解绑重绑（部分浏览器重绑会丢失媒体键焦点）
  const actionsRef = useRef({ toggle, stop, next, prev })
  actionsRef.current = { toggle, stop, next, prev }
  const playingRef = useRef(playing)
  playingRef.current = playing

  // 注册媒体键：play/pause 按目标状态幂等处理（系统重复下发时不会反向切换）；
  // 卸载时注销全部 handler，避免热更新后旧实例继续响应媒体键
  useEffect(() => {
    const session = getMediaSession()
    if (session === null) return
    const handlers: Record<MediaAction, () => void> = {
      // 系统要求播放：仅在当前暂停时切到播放，避免正在播放时被 toggle 成暂停
      play: () => { if (!playingRef.current) actionsRef.current.toggle() },
      // 系统要求暂停：仅在当前播放时切到暂停
      pause: () => { if (playingRef.current) actionsRef.current.toggle() },
      // 上一曲 / 下一曲：直接复用页面按钮的同一套模式规则（循环/随机同样生效）
      previoustrack: () => { actionsRef.current.prev() },
      nexttrack: () => { actionsRef.current.next() },
      // 停止：暂停并回到 0:00，保留当前曲目与队列
      stop: () => { actionsRef.current.stop() },
    }
    for (const action of ACTIONS) {
      session.setActionHandler(action, handlers[action])
    }
    return () => {
      for (const action of ACTIONS) {
        session.setActionHandler(action, null)
      }
    }
  }, [])

  // 同步曲目信息与播放态：无当前曲目时清空元数据并标记 none；
  // 有当前曲目时按标签生成元数据，缺失字段的回退文案与页面展示保持一致
  useEffect(() => {
    const session = getMediaSession()
    if (session === null) return
    if (current === null) {
      session.metadata = null
      session.playbackState = 'none'
      return
    }
    const metadataCtor = getMediaMetadata()
    if (metadataCtor !== null) {
      session.metadata = new metadataCtor({
        title: current.media?.title || current.name,
        artist: current.media?.artist || '未知歌手',
        album: current.media?.album || '未知专辑',
        // 仅嵌入封面时提供 artwork：系统媒体面板需要绝对地址才能取到图片
        artwork: current.media !== null && current.media.hasCover
          ? [{ src: new URL(coverUrl(current.path), window.location.origin).href }]
          : [],
      })
    }
    session.playbackState = playing ? 'playing' : 'paused'
  }, [current, playing])
}
