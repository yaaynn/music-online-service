// 播放列表面板：右侧抽屉展示当前队列，支持切歌、移除单曲与清空队列；
// 打开时锁定 Tab 焦点、支持 Esc 与遮罩关闭，关闭后把焦点还给打开前的元素
import { useEffect, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { usePlayer } from './PlayerContext'

// 秒数格式化为 mm:ss：非有限值或负数（时长未知）统一返回占位符
function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '--:--'
  const total = Math.floor(sec)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  // 分钟与秒都补足两位（如 03:07）
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function QueuePanel() {
  const {
    queue, current, playing, duration, queueOpen,
    closeQueue, play, removeAt, clearQueue,
  } = usePlayer()
  // 抽屉容器引用：焦点陷阱需要在其内部查询可聚焦按钮
  const panelRef = useRef<HTMLElement | null>(null)
  // 关闭按钮引用：面板打开后焦点先落到这里
  const closeRef = useRef<HTMLButtonElement | null>(null)
  // 打开前的焦点元素：关闭时恢复，避免焦点丢失到 document.body
  const previousFocusRef = useRef<HTMLElement | null>(null)

  // 打开/关闭时的焦点转移：打开记下原焦点并聚焦关闭按钮，关闭（含卸载）时恢复原焦点
  useEffect(() => {
    if (!queueOpen) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    closeRef.current?.focus()
    return () => {
      previousFocusRef.current?.focus()
    }
  }, [queueOpen])

  // Esc 关闭：仅在面板打开时监听 document 的 keydown，关闭后立即移除监听
  useEffect(() => {
    if (!queueOpen) return
    const handleDocumentKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeQueue()
    }
    document.addEventListener('keydown', handleDocumentKeyDown)
    return () => {
      document.removeEventListener('keydown', handleDocumentKeyDown)
    }
  }, [queueOpen, closeQueue])

  // 简易焦点陷阱：Tab / Shift+Tab 在面板内首尾循环，不把焦点移出抽屉
  const handlePanelKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    // 只统计可用按钮（队列为空时「清空队列」处于 disabled，需排除）
    const focusables = panel.querySelectorAll<HTMLElement>('button:not([disabled])')
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement
    const inside = active instanceof Node && panel.contains(active)
    if (e.shiftKey) {
      // Shift+Tab：在首元素（或焦点已不在抽屉内）时跳到末尾，形成反向循环
      if (!inside || active === first) {
        e.preventDefault()
        last.focus()
      }
    } else if (!inside || active === last) {
      // Tab：在末元素（或焦点已不在抽屉内）时回到开头，形成正向循环
      e.preventDefault()
      first.focus()
    }
  }

  // 面板关闭时不渲染任何内容（包括遮罩）
  if (!queueOpen) return null

  // 当前曲在队列中的下标：上下文只暴露 current，按对象同一性定位；
  // 同一曲目重复入队时以首个匹配项为准（当前曲一定来自队列实例）
  const currentIndex = current === null ? -1 : queue.indexOf(current)

  return (
    <>
      {/* 遮罩：点击任意空白处关闭面板 */}
      <div className="queue-backdrop" onClick={closeQueue} />
      {/* 抽屉本体：作为模态对话框暴露给辅助技术 */}
      <aside
        ref={panelRef}
        className="queue-panel"
        role="dialog"
        aria-modal="true"
        aria-label="播放列表"
        onKeyDown={handlePanelKeyDown}
      >
        {/* 头部：标题与关闭按钮（打开后焦点落在此按钮上） */}
        <div className="queue-header">
          <h2 className="queue-heading">播放列表</h2>
          <button
            ref={closeRef}
            type="button"
            className="queue-close"
            aria-label="关闭播放列表"
            onClick={closeQueue}
          >
            ✕
          </button>
        </div>
        {/* 统计：队列总曲目数 */}
        <p className="queue-count">共 {queue.length} 首</p>
        {/* 队列为空时不渲染列表，仅展示空态文案 */}
        {queue.length === 0 ? (
          <p className="queue-empty">播放列表是空的</p>
        ) : (
          <ul className="queue-list">
            {queue.map((track, i) => {
              // 展示用的标题与歌手：标签缺失时回退文件名与"未知歌手"
              const title = track.media?.title || track.name
              const artist = track.media?.artist || '未知歌手'
              // 当前项且有播放时长时才显示时间，其余曲目无时长元数据，用占位符
              const showTime = i === currentIndex && duration > 0
              return (
                <li
                  key={`${track.path}-${i}`}
                  className={`queue-item${i === currentIndex ? ' queue-item-current' : ''}`}
                >
                  {/* 主按钮：点击从该曲开始播放整份队列 */}
                  <button
                    type="button"
                    className="queue-item-main"
                    aria-current={i === currentIndex ? 'true' : undefined}
                    onClick={() => play(queue, i)}
                  >
                    {/* 序号：当前曲播放中显示 ▶，否则显示下标 +1 */}
                    <span className="queue-index">
                      {i === currentIndex && playing ? '▶' : i + 1}
                    </span>
                    <span className="queue-title">{title}</span>
                    <span className="queue-artist">{artist}</span>
                    <span className="queue-duration">
                      {showTime ? formatTime(duration) : '--:--'}
                    </span>
                  </button>
                  {/* 移除按钮：与主按钮同级，避免按钮嵌套 */}
                  <button
                    type="button"
                    className="queue-remove"
                    aria-label={`移除 ${title}`}
                    onClick={() => removeAt(i)}
                  >
                    移除
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        {/* 底部：再次展示总数并提供清空入口（空队列时禁用） */}
        <div className="queue-footer">
          <span className="queue-count">共 {queue.length} 首</span>
          <button
            type="button"
            className="queue-clear"
            onClick={clearQueue}
            disabled={queue.length === 0}
          >
            清空队列
          </button>
        </div>
      </aside>
    </>
  )
}
