// 当前播放面板：右侧抽屉展示当前队列，支持切歌、移除单曲与清空队列；
// 打开时锁定 Tab 焦点、支持 Esc 与遮罩关闭，关闭后把焦点还给打开前的元素
import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import { usePlayer } from './PlayerContext'
import { useCurrentTrackScroll } from './useCurrentTrackScroll'
import { Button } from '../components/Button'
// 时间格式化改为共享实现（与底部播放条同一套 mm:ss 规则）
import { formatTime } from './formatTime'
import { getLocalItem, setLocalItem } from '../shared/localStore'

// 队列抽屉宽度：默认值加宽到 380，允许拖动左边缘在 320~760 之间调整（不超过窗口 80%）
const DEFAULT_QUEUE_WIDTH = 380
const MIN_QUEUE_WIDTH = 320
const MAX_QUEUE_WIDTH = 760
// 本地存储键：记住用户调整后的宽度
const QUEUE_WIDTH_STORAGE_KEY = 'music-online-queue-width'

// 把宽度收敛到合法区间：先按固定上下限夹紧，再限制不超过窗口宽度的 80%
function clampQueueWidth(value: number): number {
  const viewportMax = Math.max(
    MIN_QUEUE_WIDTH,
    Math.min(MAX_QUEUE_WIDTH, Math.floor(window.innerWidth * 0.8)),
  )
  return Math.min(viewportMax, Math.max(MIN_QUEUE_WIDTH, Math.round(value)))
}

// 读取上次保存的宽度；无记录或值非法时返回 null，由调用方回退默认宽度
function readStoredQueueWidth(): number | null {
  const raw = getLocalItem(QUEUE_WIDTH_STORAGE_KEY)
  if (raw === null) return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : null
}

// 保存宽度到本地存储；存储不可用时仅本次生效
function persistQueueWidth(value: number): void {
  setLocalItem(QUEUE_WIDTH_STORAGE_KEY, String(value))
}

export function QueuePanel() {
  const {
    queue, current, playing, duration, queueOpen,
    closeQueue, play, removeAt, removeMany, clearQueue,
  } = usePlayer()
  // 批量操作选中的队列下标；队列结构变化后由下方 effect 清空，避免下标错位
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  // 抽屉容器引用：焦点陷阱需要在其内部查询可聚焦按钮
  const panelRef = useRef<HTMLElement | null>(null)
  // 关闭按钮引用：面板打开后焦点先落到这里
  const closeRef = useRef<HTMLButtonElement | null>(null)
  // 打开前的焦点元素：关闭时恢复，避免焦点丢失到 document.body
  const previousFocusRef = useRef<HTMLElement | null>(null)
  // 队列列表容器引用：切歌时用于把当前项滚动到可视区
  const listRef = useRef<HTMLUListElement | null>(null)
  // 抽屉宽度：初始取本地存储值（非法则默认），并始终收敛到合法区间
  const [width, setWidth] = useState<number>(() => clampQueueWidth(readStoredQueueWidth() ?? DEFAULT_QUEUE_WIDTH))
  // 最新宽度的同步引用：松手落盘时读取，避免拖拽回调闭包拿到旧值
  const widthRef = useRef(width)
  widthRef.current = width
  // 拖拽起点信息：按下时的指针横坐标与当时宽度，松开后置空
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null)

  // 应用新宽度并同步引用，供拖拽移动与松手落盘共用
  const applyWidth = (next: number) => {
    const clamped = clampQueueWidth(next)
    widthRef.current = clamped
    setWidth(clamped)
  }

  // 按下左边缘把手：记录起点并捕获指针，后续移动事件都落在把手自身
  const handleResizeStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragRef.current = { startX: e.clientX, startWidth: widthRef.current }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }

  // 拖动把手：抽屉贴右边缘，向左拖（clientX 减小）宽度增大
  const handleResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (drag === null) return
    applyWidth(drag.startWidth + (drag.startX - e.clientX))
  }

  // 松开或取消拖拽：释放指针并保存最终宽度
  const handleResizeEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current === null) return
    dragRef.current = null
    e.currentTarget.releasePointerCapture?.(e.pointerId)
    persistQueueWidth(widthRef.current)
  }

  // 键盘调整宽度：左方向键加宽、右方向键收窄，每次 16px
  const handleResizeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const next = widthRef.current + (e.key === 'ArrowLeft' ? 16 : -16)
    applyWidth(next)
    persistQueueWidth(widthRef.current)
  }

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

  // 队列结构变化（播放新队列、远端同步、移除）后清空选择：
  // 选择按下标保存，队列一变下标就可能指向别的曲目
  useEffect(() => {
    setSelected(new Set())
  }, [queue])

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
    // 只统计可用控件：队列为空时「清空队列」等按钮处于 disabled，需排除；
    // 批量选择复选框同样参与焦点循环，否则 Tab 会从复选框逃出抽屉
    const focusables = Array.from(panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input[type="checkbox"]:not([disabled]), [role="separator"][tabindex]',
    ))
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement
    // 焦点是否落在"当前可聚焦集合"内：点过 disabled 按钮、清空队列后按钮禁用等情况
    // 会让焦点落到 body 或面板非按钮区域，此时统一拉回首元素，避免 Tab 逃出抽屉
    if (!focusables.includes(active as HTMLElement)) {
      e.preventDefault()
      first.focus()
      return
    }
    if (e.shiftKey) {
      // Shift+Tab：在首元素时跳到末尾，形成反向循环
      if (active === first) {
        e.preventDefault()
        last.focus()
      }
    } else if (active === last) {
      // Tab：在末元素时回到开头，形成正向循环
      e.preventDefault()
      first.focus()
    }
  }

  // 切歌或队列变化时把当前播放项滚动到可视区。
  // 必须在下方条件 return 之前调用，保证每次渲染的 Hook 数量一致
  useCurrentTrackScroll(listRef, current?.path ?? null, queue, queueOpen)

  // 面板关闭时不渲染任何内容（包括遮罩）
  if (!queueOpen) return null

  // 当前曲在队列中的下标：上下文只暴露 current，按对象同一性定位；
  // 同一曲目重复入队时以首个匹配项为准（当前曲一定来自队列实例）
  const currentIndex = current === null ? -1 : queue.indexOf(current)

  // 全选状态：队列非空且所有下标都已选中
  const allSelected = queue.length > 0 && selected.size === queue.length

  // 序号列宽度按队列最大序号位数计算：至少保留 2 位宽度，避免长队列序号与标题重叠
  const indexDigits = Math.max(2, String(queue.length).length)
  const listStyle = { '--queue-index-digits': indexDigits } as CSSProperties

  // 切换单项选择
  const toggleSelected = (i: number) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(i)) next.delete(i)
      else next.add(i)
      return next
    })
  }

  // 全选 / 取消全选
  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(queue.map((_, i) => i)))
  }

  // 批量移除选中项：removeMany 负责处理当前曲被移除时的续播
  const removeSelected = () => {
    if (selected.size === 0) return
    removeMany([...selected])
    setSelected(new Set())
  }

  return (
    <>
      {/* 遮罩：点击任意空白处关闭面板 */}
      <div className="queue-backdrop" onClick={closeQueue} />
      {/* 抽屉本体：作为模态对话框暴露给辅助技术；宽度由拖拽/键盘调整并持久化 */}
      <aside
        ref={panelRef}
        className="queue-panel"
        style={{ width: `${width}px` }}
        role="dialog"
        aria-modal="true"
        aria-label="当前播放"
        onKeyDown={handlePanelKeyDown}
      >
        {/* 头部：标题与关闭按钮（打开后焦点落在此按钮上） */}
        <div className="queue-header">
          <h2 className="queue-heading">当前播放</h2>
          <button
            ref={closeRef}
            type="button"
            className="queue-close"
            aria-label="关闭当前播放"
            onClick={closeQueue}
          >
            ✕
          </button>
        </div>
        {/* 左边缘宽度拖拽把手：支持拖动与左右方向键调整；放在头部之后保持关闭按钮仍是首个可聚焦元素 */}
        <div
          className="queue-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整播放列表宽度"
          aria-valuemin={MIN_QUEUE_WIDTH}
          aria-valuemax={MAX_QUEUE_WIDTH}
          aria-valuenow={width}
          tabIndex={0}
          onPointerDown={handleResizeStart}
          onPointerMove={handleResizeMove}
          onPointerUp={handleResizeEnd}
          onPointerCancel={handleResizeEnd}
          onKeyDown={handleResizeKeyDown}
        />
        {/* 统计：队列总曲目数 */}
        <p className="queue-count">共 {queue.length} 首</p>
        {/* 批量操作栏：全选与移除所选；队列为空时不渲染 */}
        {queue.length > 0 && (
          <div className="queue-toolbar">
            <label className="queue-select-all">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={toggleAll}
              />
              全选
            </label>
            <Button
              variant="danger-outline"
              size="sm"
              disabled={selected.size === 0}
              onClick={removeSelected}
            >
              移除所选{selected.size > 0 ? `（${selected.size}）` : ''}
            </Button>
          </div>
        )}
        {/* 队列为空时不渲染列表，仅展示空态文案 */}
        {queue.length === 0 ? (
          <p className="queue-empty">当前播放列表是空的</p>
        ) : (
          <ul className="queue-list" ref={listRef} style={listStyle}>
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
                  // 供 useCurrentTrackScroll 定位当前行
                  data-current-track={i === currentIndex ? 'true' : undefined}
                >
                  {/* 批量选择：与主按钮同级，避免把复选框嵌进按钮 */}
                  <input
                    type="checkbox"
                    className="queue-select"
                    aria-label={`选择 ${title}`}
                    checked={selected.has(i)}
                    onChange={() => toggleSelected(i)}
                  />
                  {/* 主按钮：点击从该曲开始播放整份队列 */}
                  <button
                    type="button"
                    className="queue-item-main"
                    aria-current={i === currentIndex ? 'true' : undefined}
                    onClick={() => {
                      // 播放同一队列不会改变 queue 引用，需要手动清空选择
                      setSelected(new Set())
                      play(queue, i)
                    }}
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
                    onClick={() => {
                      setSelected(new Set())
                      removeAt(i)
                    }}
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
