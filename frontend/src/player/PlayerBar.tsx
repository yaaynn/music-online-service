// 底部播放条：左侧封面与曲目信息、中部控制与进度、右侧模式/音量/当前播放/展开；
// 无当前曲目时不渲染任何内容（避免空底栏干扰页面）
import { useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { coverUrl } from '../api/media'
import { FavoriteTrackButton } from '../collection/FavoriteButtons'
import { usePlayer } from './PlayerContext'
import type { PlayMode } from './PlayerContext'
// 均衡器入口：使用可选上下文，未包 Provider 时（如独立渲染播放条）自动隐藏按钮
import { useEqualizerOptional } from './EqualizerContext'
// 时间显示与队列抽屉共用同一 mm:ss 格式化实现
import { formatTime } from './formatTime'
// 桌面歌词窗显隐：用于「词」按钮高亮
import { useLyricsWindowOpen } from './desktop'
// 播放控制图标：统一使用扁平 SVG，避免 emoji 符号在不同平台样式不一致
import { NextIcon, PauseIcon, PlayIcon, PrevIcon, StopIcon } from './TransportIcons'
// 播放模式图标：同样使用 SVG，与播放控制图标保持一致
import { LoopIcon, OrderedIcon, ShuffleIcon, SingleLoopIcon } from './ModeIcons'

// 四种播放模式的中文名（用于按钮展示与 aria 提示）
const MODE_META: Record<PlayMode, { label: string }> = {
  ordered: { label: '顺序播放' },
  loop: { label: '列表循环' },
  single: { label: '单曲循环' },
  shuffle: { label: '随机播放' },
}

// 模式循环切换的顺序：顺序 → 列表循环 → 单曲循环 → 随机 → 顺序
const MODE_CYCLE: PlayMode[] = ['ordered', 'loop', 'single', 'shuffle']

// 长按判定时长（毫秒）：按住达到该时长后弹出模式菜单
const LONG_PRESS_MS = 500
// 长按允许的指针位移（像素）：超过则视为拖动/滚动，取消长按
const LONG_PRESS_MOVE_TOLERANCE = 8

// 按模式渲染对应图标：触发按钮与下拉选项共用，保证视觉一致
function ModeIcon({ mode, size }: { mode: PlayMode; size?: number }) {
  switch (mode) {
    case 'loop':
      return <LoopIcon size={size} />
    case 'single':
      return <SingleLoopIcon size={size} />
    case 'shuffle':
      return <ShuffleIcon size={size} />
    default:
      return <OrderedIcon size={size} />
  }
}

// 下拉菜单当前项的勾选图标：使用 SVG，避免不同平台的字符字形差异
function MenuCheckIcon() {
  return (
    <svg
      className="mode-icon"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5 12.5l4.5 4.5L19 7" />
    </svg>
  )
}

export function PlayerBar() {
  const {
    current, playing, mode, position, duration, volume,
    toggle, stop, next, prev, setMode, seek, setVolume, toggleQueue,
  } = usePlayer()
  // 均衡器：入口按钮与启用态提示（无 Provider 时为 null）
  const equalizer = useEqualizerOptional()
  // 路由跳转：展开按钮前往全屏播放页
  const navigate = useNavigate()
  // 封面加载失败标记：后端 404（无封面）等情况下隐藏图片、回退占位图标
  const [coverFailed, setCoverFailed] = useState(false)
  // 桌面歌词窗是否打开：打开时「词」按钮用主色高亮
  const lyricsOpen = useLyricsWindowOpen()
  // 模式菜单是否展开：长按或右键打开，选择后关闭
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  // 模式按钮容器：用于判断点击是否落在菜单内部
  const modeWrapRef = useRef<HTMLDivElement | null>(null)
  // 长按计时器句柄；null 表示当前没有进行中的计时
  const longPressTimerRef = useRef<number | null>(null)
  // 本次按压是否已经触发长按：用于吞掉松手后紧随的 click
  const longPressTriggeredRef = useRef(false)
  // 按压起点：指针移动超过阈值时取消长按
  const pressOriginRef = useRef<{ x: number; y: number } | null>(null)

  // 菜单打开期间：点击菜单外部或按 Esc 关闭
  useEffect(() => {
    if (!modeMenuOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      if (modeWrapRef.current?.contains(event.target as Node)) return
      setModeMenuOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setModeMenuOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [modeMenuOpen])

  // 卸载时清理未完成的长按计时器，避免组件消失后仍触发 setState
  useEffect(() => () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }, [])

  // 当前曲目被清空时收起菜单，避免下次出现曲目时残留旧菜单
  useEffect(() => {
    if (!current) setModeMenuOpen(false)
  }, [current])

  // 换曲时复位封面失败标记：失败态只针对当前曲目的封面 URL，
  // 不复位的话上一曲的 404 会污染新曲（明明有封面也显示占位图标）
  useEffect(() => {
    setCoverFailed(false)
  }, [current?.path])

  // 点击模式按钮：在四种模式间循环切换
  const cycleMode = () => {
    const nextIdx = (MODE_CYCLE.indexOf(mode) + 1) % MODE_CYCLE.length
    setMode(MODE_CYCLE[nextIdx])
  }

  // 取消未完成的长按计时；已触发标记由 handleModeClick 单独复位
  const cancelLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
    pressOriginRef.current = null
  }

  // 指针按下：开始长按计时；鼠标只响应左键，触摸/触控笔不限按键
  const handleModePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    cancelLongPress()
    longPressTriggeredRef.current = false
    pressOriginRef.current = { x: event.clientX, y: event.clientY }
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null
      longPressTriggeredRef.current = true
      setModeMenuOpen(true)
    }, LONG_PRESS_MS)
  }

  // 指针移动超过阈值：视为拖动/滚动，取消长按避免误触
  const handleModePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const origin = pressOriginRef.current
    if (origin === null) return
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > LONG_PRESS_MOVE_TOLERANCE) {
      cancelLongPress()
    }
  }

  // 指针结束：清理计时器；长按若已触发，随后的 click 由 handleModeClick 吞掉
  const handleModePointerEnd = () => {
    cancelLongPress()
  }

  // 普通点击：菜单展开时先收起；长按打开菜单后的第一次 click 只复位标记；
  // 其余情况在四种模式间循环切换
  const handleModeClick = () => {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false
      return
    }
    if (modeMenuOpen) {
      setModeMenuOpen(false)
      return
    }
    cycleMode()
  }

  // 右键：桌面端直接打开菜单，不触发浏览器的默认上下文菜单
  const handleModeContextMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    cancelLongPress()
    longPressTriggeredRef.current = false
    setModeMenuOpen(true)
  }

  // 直接选择某个模式：立即生效并收起菜单
  const selectMode = (nextMode: PlayMode) => {
    setMode(nextMode)
    setModeMenuOpen(false)
  }

  return (
    <footer className="player-bar">
      {/* 左侧组：封面 + 标题/歌手，固定宽度不参与中部伸缩；无曲目时展示空态占位 */}
      <div className="player-left">
        {/* 封面：有内嵌封面且未加载失败时显示图片，否则显示音符占位 */}
        {current !== null && current.media !== null && current.media.hasCover && !coverFailed ? (
          <img
            className="player-cover"
            src={coverUrl(current.path)}
            alt="封面"
            onError={() => { setCoverFailed(true) }}
          />
        ) : (
          <span className="player-cover-placeholder" aria-hidden="true">🎵</span>
        )}
        {/* 标题与歌手：标签缺失时回退文件名与"未知歌手"；无曲目时显示空态 */}
        <div className="player-meta">
          <span className="player-title">
            {current === null ? '未在播放' : (current.media?.title || current.name)}
          </span>
          <span className="player-artist">
            {current === null ? '暂无歌曲' : (current.media?.artist || '未知歌手')}
          </span>
        </div>
        {/* 当前曲目收藏开关：与歌曲行使用同一收藏上下文；无曲目时不渲染 */}
        {current !== null && (
          <FavoriteTrackButton
            track={{
              path: current.path,
              name: current.name,
              title: current.media?.title ?? '',
            }}
            className="player-favorite"
          />
        )}
      </div>
      {/* 中部组：上层控制按钮，下层进度条与时间显示，占满剩余宽度 */}
      <div className="player-center">
        {/* 控制区：上一首 / 播放暂停（暂停态显示播放三角，不显示暂停图标）/ 停止 / 下一首 */}
        <div className="player-controls">
          <button type="button" className="player-btn" aria-label="上一首" onClick={prev} disabled={current === null}>
            <PrevIcon />
          </button>
          <button
            type="button"
            className="player-btn"
            aria-label={playing ? '暂停' : '播放'}
            onClick={toggle}
            disabled={current === null}
          >
            {playing ? <PauseIcon /> : <PlayIcon />}
          </button>
          <button type="button" className="player-btn" aria-label="停止" onClick={stop} disabled={current === null}>
            <StopIcon />
          </button>
          <button type="button" className="player-btn" aria-label="下一首" onClick={next} disabled={current === null}>
            <NextIcon />
          </button>
        </div>
        {/* 进度行：进度条 + 「当前 / 总时长」；时长未知时总时长显示占位符 */}
        <div className="player-progress">
          {/* 进度条：value 跟随当前进度，max 为时长（未知时为 0） */}
          <input
            type="range"
            className="player-seek"
            aria-label="播放进度"
            min={0}
            max={duration || 0}
            step="any"
            value={Math.min(position, duration || 0)}
            disabled={current === null}
            onChange={(e) => { seek(Number(e.target.value)) }}
          />
          {/* 时间显示：mm:ss / mm:ss（时长未知时右侧为 --:--） */}
          <span className="player-time">
            {formatTime(position)} / {duration > 0 ? formatTime(duration) : '--:--'}
          </span>
        </div>
      </div>
      {/* 右侧组：模式、音量、播放列表、展开，固定宽度不参与中部伸缩 */}
      <div className="player-right">
        {/* 模式按钮：点击循环切换，长按或右键弹出菜单直接选择 */}
        <div className="player-mode-wrap" ref={modeWrapRef}>
          <button
            type="button"
            className={`player-mode${modeMenuOpen ? ' is-open' : ''}`}
            aria-label={`播放模式：${MODE_META[mode].label}`}
            title={`播放模式：${MODE_META[mode].label}（长按选择）`}
            aria-haspopup="menu"
            aria-expanded={modeMenuOpen}
            disabled={current === null}
            onClick={handleModeClick}
            onPointerDown={handleModePointerDown}
            onPointerMove={handleModePointerMove}
            onPointerUp={handleModePointerEnd}
            onPointerLeave={handleModePointerEnd}
            onPointerCancel={handleModePointerEnd}
            onContextMenu={handleModeContextMenu}
          >
            <ModeIcon mode={mode} />
          </button>
          {modeMenuOpen && (
            <div className="player-mode-menu" role="menu" aria-label="播放模式">
              {MODE_CYCLE.map((value) => (
                <button
                  key={value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={value === mode}
                  className={`player-mode-item${value === mode ? ' is-active' : ''}`}
                  onClick={() => { selectMode(value) }}
                >
                  <ModeIcon mode={value} size={16} />
                  <span>{MODE_META[value].label}</span>
                  {value === mode && (
                    <span className="player-mode-check">
                      <MenuCheckIcon />
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
        {/* 音量条：0~1，受控于上下文中的本地音量偏好，改动立即生效并落盘 */}
        <input
          type="range"
          className="player-volume"
          aria-label="音量"
          min={0}
          max={1}
          step="any"
          value={volume}
          onChange={(e) => { setVolume(Number(e.target.value)) }}
        />
        {/* 桌面歌词入口：仅 Electron 壳内渲染（Web 端不存在 mosDesktop），
            底栏直接开关，无需先进入全屏播放页 */}
        {window.mosDesktop?.isDesktop && (
          <button
            type="button"
            className={`player-btn player-desktop-btn${lyricsOpen ? ' is-active' : ''}`}
            aria-label="桌面歌词"
            title="桌面歌词"
            onClick={() => { window.mosDesktop?.toggleLyricsWindow() }}
          >
            {/* 入口用「词」字替代话筒 emoji：语义直指歌词，且不受平台 emoji 字体差异影响 */}
            <span className="player-desktop-label">词</span>
          </button>
        )}
        {/* 均衡器入口：打开全局唯一的面板；环境不支持 Web Audio 时禁用 */}
        {equalizer !== null && (
          <button
            type="button"
            className="player-btn player-eq-btn"
            aria-label="均衡器"
            title={!equalizer.supported
              ? '当前环境不支持均衡器'
              : equalizer.settings.enabled ? '均衡器（已启用）' : '均衡器'}
            disabled={!equalizer.supported}
            onClick={equalizer.openPanel}
          >
            {/* 内联 SVG 推子图标：三根竖向轨道 + 三个高低不同的滑块，
                使用 currentColor 继承按钮颜色，避免 emoji 在不同平台样式不一致 */}
            <svg
              className="player-eq-icon"
              viewBox="0 0 20 20"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <line x1="4" y1="3" x2="4" y2="17" />
              <line x1="10" y1="3" x2="10" y2="17" />
              <line x1="16" y1="3" x2="16" y2="17" />
              {/* 三个滑块：位置各不相同，直观表达各频段增益 */}
              <line x1="1.5" y1="7" x2="6.5" y2="7" strokeWidth="2.6" />
              <line x1="7.5" y1="12" x2="12.5" y2="12" strokeWidth="2.6" />
              <line x1="13.5" y1="5" x2="18.5" y2="5" strokeWidth="2.6" />
            </svg>
          </button>
        )}
        {/* 当前播放入口：切换全局唯一的队列抽屉 */}
        <button
          type="button"
          className="player-btn player-queue-btn"
          aria-label="当前播放"
          title="当前播放"
          onClick={toggleQueue}
        >
          ☰
        </button>
        {/* 展开按钮：跳转到全屏播放页 */}
        <button
          type="button"
          className="player-btn player-expand-btn"
          aria-label="展开播放页"
          onClick={() => { navigate('/playing') }}
        >
          ⤢
        </button>
      </div>
    </footer>
  )
}
