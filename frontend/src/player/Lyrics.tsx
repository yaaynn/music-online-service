// 歌词展示组件：按播放进度高亮当前行并滚动居中，点击同步歌词行可跳转播放；
// 支持三种展示方式（翻译 / 原文 / 两者），并提供手动搜索歌词入口。
// 纯 props 组件（不依赖播放器上下文），便于播放页组合与独立测试。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { LyricLine } from '../api/media'
import { fetchLyrics } from '../api/media'
import { LyricsSearchDialog } from './LyricsSearchDialog'
import { lineEndTime, lineProgress } from './lyricsTiming'

// 组件入参：当前曲目相对路径、当前播放秒数、曲目总时长、点击同步歌词行时的跳转回调
interface LyricsProps {
  path: string
  position: number
  onSeek: (sec: number) => void
  // 总时长用于末行的卡拉 OK 填充窗口；未知时按 0 处理
  duration?: number
}

// 展示方式：两者都显示（默认）/ 只显示原文 / 只显示翻译
type DisplayMode = 'both' | 'original' | 'translation'

// 展示方式记忆键：只在本机保存，不同设备互不影响
const MODE_STORAGE_KEY = 'music-online-lyrics-mode'

// 读取本机展示方式；存储不可用或值非法时回退为「两者」
function readMode(): DisplayMode {
  try {
    const raw = localStorage.getItem(MODE_STORAGE_KEY)
    if (raw === 'both' || raw === 'original' || raw === 'translation') return raw
  } catch {
    // 隐私模式等环境不可用：使用默认值即可
  }
  return 'both'
}

// 展示状态机（互斥状态）：加载中 / 加载失败 / 无歌词 / 同步歌词 / 非同步静态歌词；
// path 记录该状态对应的曲目，切歌后可立即判定旧状态失效
type LyricsState = { path: string } & (
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'none' }
  | { kind: 'synced'; lines: LyricLine[]; translation: LyricLine[] }
  | { kind: 'static'; lines: LyricLine[]; translation: LyricLine[] }
)

// 二分查找当前行下标：取最后一个 time <= position 的行；
// position 早于首行时间时返回 -1（无高亮）。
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

// 取与某行原文对应的翻译文本：
//   - 行数一致时按行号对应（在线双语歌词通常逐行对齐）；
//   - 行数不一致时按时间就近匹配（容差 1 秒），避免错位；
//   - 无翻译或未匹配到时返回 null，展示时只渲染原文行。
function translationAt(translation: LyricLine[], lines: LyricLine[], index: number): string | null {
  if (translation.length === 0) return null
  if (translation.length === lines.length) {
    return translation[index]?.text ?? null
  }
  const time = lines[index].time
  let best = -1
  let bestDiff = 1
  for (let i = 0; i < translation.length; i += 1) {
    const diff = Math.abs(translation[i].time - time)
    if (diff <= bestDiff) {
      best = i
      bestDiff = diff
    }
  }
  return best >= 0 ? translation[best].text : null
}

// 卡拉 OK 逐字填充：按行内进度把文本拆成「已唱 / 未唱」两类字符；
// 使用 Array.from 拆分，避免把 emoji 等代理对拆坏。
function karaokeChars(text: string, fill: number) {
  const chars = Array.from(text)
  const sung = Math.round(chars.length * fill)
  return chars.map((ch, index) => (
    <span
      key={index}
      className={index < sung ? 'lyrics-char lyrics-char-sung' : 'lyrics-char'}
    >
      {ch}
    </span>
  ))
}

// 歌词组件：随曲目切换重新请求歌词，随播放进度更新高亮行
export function Lyrics({ path, position, onSeek, duration = 0 }: LyricsProps) {
  // 已落定的展示状态，初始为加载中
  const [stored, setStored] = useState<LyricsState>({ path, kind: 'loading' })
  // 切歌后的首次渲染，stored 仍对应上一首：立即按加载态展示，避免闪现旧歌词
  const state: LyricsState = stored.path === path ? stored : { path, kind: 'loading' }
  // 展示方式与搜索弹窗开关
  const [mode, setMode] = useState<DisplayMode>(readMode)
  const [dialogOpen, setDialogOpen] = useState(false)
  // 绑定成功后自增，触发重新拉取歌词
  const [reloadToken, setReloadToken] = useState(0)
  // 同步歌词滚动容器引用：切歌时用于复位滚动位置
  const scrollRef = useRef<HTMLDivElement | null>(null)
  // 各歌词行引用：当前行变化时定位到对应元素做居中滚动
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([])

  // 展示方式变化时写入本机存储
  useEffect(() => {
    try {
      localStorage.setItem(MODE_STORAGE_KEY, mode)
    } catch {
      // 存储不可用时仅本次生效
    }
  }, [mode])

  // 曲目变化（或绑定成功后）：复位滚动、清空旧歌词并发起新请求；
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
        if (cancelled) return
        // 来源为 none 或没有文本行：统一按无歌词降级
        if (result.source === 'none' || result.lines.length === 0) {
          setStored({ path, kind: 'none' })
          return
        }
        const translation = result.translation ?? []
        setStored(result.synced
          ? { path, kind: 'synced', lines: result.lines, translation }
          : { path, kind: 'static', lines: result.lines, translation })
      })
      .catch(() => {
        if (cancelled) return
        setStored({ path, kind: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [path, reloadToken])

  // 当前状态下的翻译行；只有同步/静态歌词状态才有
  const translation = state.kind === 'synced' || state.kind === 'static' ? state.translation : []
  const hasTranslation = translation.length > 0

  // 当前用于渲染与高亮的行：翻译模式下切换到翻译时间轴
  const rows = useMemo(() => {
    if (state.kind !== 'synced') return []
    return mode === 'translation' && hasTranslation ? translation : state.lines
  }, [state, mode, hasTranslation, translation])

  // 当前高亮行下标：仅同步歌词需要计算（静态歌词不高亮）
  const activeIndex = useMemo(
    () => (state.kind === 'synced' ? activeLineIndex(rows, position) : -1),
    [state, position, rows],
  )

  // 卡拉 OK 填充比例：只对当前行计算，行结束时间与桌面歌词共用 lyricsTiming 的算法
  const karaokeFill = state.kind === 'synced' && activeIndex >= 0
    ? lineProgress(position, rows[activeIndex].time, lineEndTime(rows, activeIndex, duration))
    : 0

  // 当前行变化时把该行滚动到容器中央：
  // 只修改歌词容器自身的 scrollTop，不用 scrollIntoView——后者会连带滚动所有祖先，
  // 在较矮的视口里会把播放页的封面与返回按钮顶出屏幕
  useEffect(() => {
    if (state.kind !== 'synced' || activeIndex < 0) return
    const container = scrollRef.current
    const row = lineRefs.current[activeIndex]
    if (!container || !row) return
    const box = container.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    const delta = rect.top - box.top - (box.height - rect.height) / 2
    container.scrollTop = Math.max(0, container.scrollTop + delta)
  }, [state, activeIndex])

  // 工具栏：展示方式切换 + 搜索歌词入口（任何状态都可用）
  const toolbar = (
    <div className="lyrics-toolbar">
      <div className="lyrics-modes" role="group" aria-label="歌词显示方式">
        <button
          type="button"
          className={mode === 'translation' ? 'lyrics-mode lyrics-mode-active' : 'lyrics-mode'}
          aria-pressed={mode === 'translation'}
          onClick={() => { setMode('translation') }}
        >
          翻译
        </button>
        <button
          type="button"
          className={mode === 'original' ? 'lyrics-mode lyrics-mode-active' : 'lyrics-mode'}
          aria-pressed={mode === 'original'}
          onClick={() => { setMode('original') }}
        >
          原文
        </button>
        <button
          type="button"
          className={mode === 'both' ? 'lyrics-mode lyrics-mode-active' : 'lyrics-mode'}
          aria-pressed={mode === 'both'}
          onClick={() => { setMode('both') }}
        >
          两者
        </button>
      </div>
      <button
        type="button"
        className="lyrics-search-open"
        onClick={() => { setDialogOpen(true) }}
      >
        搜索歌词
      </button>
    </div>
  )

  // 搜索弹窗：绑定成功后重新拉取歌词并关闭
  const dialog = dialogOpen ? (
    <LyricsSearchDialog
      song={path}
      onClose={() => { setDialogOpen(false) }}
      onBound={() => { setReloadToken((n) => n + 1) }}
    />
  ) : null

  // 加载中 / 加载失败 / 无歌词：统一使用 lyrics-empty 降级文案
  if (state.kind === 'loading') {
    return (
      <div className="lyrics-panel">
        {toolbar}
        <div className="lyrics-empty">歌词加载中…</div>
        {dialog}
      </div>
    )
  }
  if (state.kind === 'error') {
    return (
      <div className="lyrics-panel">
        {toolbar}
        <div className="lyrics-empty">歌词加载失败</div>
        {dialog}
      </div>
    )
  }
  if (state.kind === 'none') {
    return (
      <div className="lyrics-panel">
        {toolbar}
        <div className="lyrics-empty">暂无歌词</div>
        {dialog}
      </div>
    )
  }

  // 只显示翻译但没有翻译：给出明确提示，避免误以为歌词丢失
  if (mode === 'translation' && !hasTranslation) {
    return (
      <div className="lyrics-panel">
        {toolbar}
        <div className="lyrics-empty">暂无翻译</div>
        {dialog}
      </div>
    )
  }

  // 非同步歌词：静态展示文本，不滚动、不高亮、不渲染按钮
  if (state.kind === 'static') {
    // 翻译模式只渲染翻译行；两者模式以原文为主、翻译按行号附在下方
    const staticRows = mode === 'translation' ? translation : state.lines
    return (
      <div className="lyrics-panel">
        {toolbar}
        <div className="lyrics-static">
          {staticRows.map((line, index) => (
            <p key={`${index}-${line.time}`}>
              {line.text}
              {mode === 'both' && translation[index] !== undefined && (
                <span className="lyrics-translation">{translation[index].text}</span>
              )}
            </p>
          ))}
        </div>
        {dialog}
      </div>
    )
  }

  // 同步歌词：可滚动容器，每行是按钮，当前行追加高亮类并标记 aria-current
  return (
    <div className="lyrics-panel">
      {toolbar}
      <div className="lyrics-scroll" ref={scrollRef}>
        {rows.map((line, index) => {
          const active = index === activeIndex
          // 两者模式：原文行下方追加对应翻译
          const translated = mode === 'both' && hasTranslation
            ? translationAt(translation, state.lines, index)
            : null
          return (
            <button
              key={`${index}-${line.time}`}
              ref={(el) => { lineRefs.current[index] = el }}
              type="button"
              className={active ? 'lyrics-line lyrics-line-active' : 'lyrics-line'}
              aria-current={active ? 'true' : undefined}
              onClick={() => onSeek(line.time)}
            >
              <span className="lyrics-line-text">
                {active ? karaokeChars(line.text, karaokeFill) : line.text}
              </span>
              {translated !== null && (
                <span className="lyrics-translation">
                  {/* 两者模式：翻译行与原文使用同一填充比例 */}
                  {active ? karaokeChars(translated, karaokeFill) : translated}
                </span>
              )}
            </button>
          )
        })}
      </div>
      {dialog}
    </div>
  )
}
