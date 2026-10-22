// 歌词展示组件：按播放进度高亮当前行并滚动居中，点击同步歌词行可跳转播放；
// 纯 props 组件（不依赖播放器上下文），便于播放页组合与独立测试
import { useEffect, useMemo, useRef, useState } from 'react'
import type { LyricLine } from '../api/media'
import { fetchLyrics } from '../api/media'

// 组件入参：当前曲目相对路径、当前播放秒数、点击同步歌词行时的跳转回调
interface LyricsProps {
  path: string
  position: number
  onSeek: (sec: number) => void
}

// 展示状态机（互斥状态）：加载中 / 加载失败 / 无歌词 / 同步歌词 / 非同步静态歌词；
// path 记录该状态对应的曲目，切歌后可立即判定旧状态失效
type LyricsState = { path: string } & (
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'none' }
  | { kind: 'synced'; lines: LyricLine[] }
  | { kind: 'static'; lines: LyricLine[] }
)

// 二分查找当前行下标：取最后一个 time <= position 的行；
// position 早于首行时间时返回 -1（无高亮）。
// 每次 position 变化都重新计算，跳转/变速时高亮立即正确
function activeLineIndex(lines: LyricLine[], position: number): number {
  let low = 0
  let high = lines.length - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (lines[mid].time <= position) {
      // 命中候选，继续向右侧寻找更靠后的行
      found = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return found
}

// 歌词组件：随曲目切换重新请求歌词，随播放进度更新高亮行
export function Lyrics({ path, position, onSeek }: LyricsProps) {
  // 已落定的展示状态，初始为加载中
  const [stored, setStored] = useState<LyricsState>({ path, kind: 'loading' })
  // 切歌后的首次渲染，stored 仍对应上一首：立即按加载态展示，避免闪现旧歌词
  const state: LyricsState = stored.path === path ? stored : { path, kind: 'loading' }
  // 同步歌词滚动容器引用：切歌时用于复位滚动位置
  const scrollRef = useRef<HTMLDivElement | null>(null)
  // 各歌词按钮引用：当前行变化时定位到对应元素做居中滚动
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([])

  // 曲目变化：复位滚动、清空旧歌词并发起新请求；
  // cancelled 标记用于忽略旧请求的迟到响应，避免切歌后串台显示上一首歌词
  useEffect(() => {
    let cancelled = false
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
    lineRefs.current = []
    setStored({ path, kind: 'loading' })
    fetchLyrics(path)
      .then((result) => {
        // 旧请求的响应直接丢弃
        if (cancelled) return
        // 来源为 none 或没有文本行：统一按无歌词降级
        if (result.source === 'none' || result.lines.length === 0) {
          setStored({ path, kind: 'none' })
          return
        }
        setStored(result.synced
          ? { path, kind: 'synced', lines: result.lines }
          : { path, kind: 'static', lines: result.lines })
      })
      .catch(() => {
        // 请求失败只展示降级文案，不抛错、不阻断页面
        if (cancelled) return
        setStored({ path, kind: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [path])

  // 当前高亮行下标：仅同步歌词需要计算（静态歌词不高亮）
  const activeIndex = useMemo(
    () => (state.kind === 'synced' ? activeLineIndex(state.lines, position) : -1),
    [state, position],
  )

  // 当前行变化时把该行滚动到容器中央：
  // 只修改歌词容器自身的 scrollTop，不用 scrollIntoView——后者会连带滚动所有祖先，
  // 在较矮的视口里会把播放页的封面与返回按钮顶出屏幕
  useEffect(() => {
    if (state.kind !== 'synced' || activeIndex < 0) return
    const container = scrollRef.current
    const row = lineRefs.current[activeIndex]
    if (!container || !row) return
    // 通过容器与行的视口矩形差计算居中所需位移，避免依赖 offsetParent 的定位上下文
    const box = container.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    const delta = rect.top - box.top - (box.height - rect.height) / 2
    container.scrollTop = Math.max(0, container.scrollTop + delta)
  }, [state, activeIndex])

  // 加载中 / 加载失败 / 无歌词：统一使用 lyrics-empty 降级文案
  if (state.kind === 'loading') {
    return <div className="lyrics-empty">歌词加载中…</div>
  }
  if (state.kind === 'error') {
    return <div className="lyrics-empty">歌词加载失败</div>
  }
  if (state.kind === 'none') {
    return <div className="lyrics-empty">暂无歌词</div>
  }

  // 非同步歌词：静态展示文本，不滚动、不高亮、不渲染按钮
  if (state.kind === 'static') {
    return (
      <div className="lyrics-static">
        {state.lines.map((line, index) => (
          <p key={`${index}-${line.time}`}>{line.text}</p>
        ))}
      </div>
    )
  }

  // 同步歌词：可滚动容器，每行是按钮，当前行追加高亮类并标记 aria-current
  return (
    <div className="lyrics-scroll" ref={scrollRef}>
      {state.lines.map((line, index) => {
        const active = index === activeIndex
        return (
          <button
            key={`${index}-${line.time}`}
            ref={(el) => { lineRefs.current[index] = el }}
            type="button"
            className={active ? 'lyrics-line lyrics-line-active' : 'lyrics-line'}
            aria-current={active ? 'true' : undefined}
            onClick={() => onSeek(line.time)}
          >
            {line.text}
          </button>
        )
      })}
    </div>
  )
}
