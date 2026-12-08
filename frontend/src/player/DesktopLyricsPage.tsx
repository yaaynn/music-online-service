// 桌面歌词页：由 Electron 歌词窗通过 /desktop-lyrics 路由加载，
// 与播放页共用 KaraokeText 逐字渲染，只负责消费主进程推送的载荷并做纯展示。
// 页面不请求任何接口：歌词、进度、外观配置与穿透状态都来自 lyrics-preload 的 onRender；
// 工具栏只发送命令（播放控制/穿透/布局/设置），真正的播放状态仍由主窗口唯一实例持有。
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { CSSProperties } from 'react'
import type { LyricsConfig, LyricsOrientation, LyricsRenderPayload } from './lyricsBridge'
import { formatTime } from './formatTime'
import { KaraokeText } from './KaraokeText'
// 播放控制图标：与主窗口共用同一套扁平 SVG
import { NextIcon, PauseIcon, PlayIcon, PrevIcon } from './TransportIcons'

// 默认配置：与主进程 lyrics-settings.cjs 的 DEFAULT_SETTINGS 对齐，
// 载荷缺少 config（旧版主进程）时页面仍能按改造前的样式渲染
const FALLBACK_CONFIG: LyricsConfig = {
  fontSize: 24,
  fontFamily: 'system',
  fontWeight: 'bold',
  color: 'white',
  align: 'center',
  opacity: 1,
  showTitle: true,
  showTranslation: true,
  showNext: true,
  showTime: true,
  alwaysOnTop: true,
  orientation: 'horizontal',
}

// 字体族预设：设置页存枚举值，渲染时换算为具体字体栈；
// 末尾都带系统兜底，缺少对应字体时不会退化成衬线体
const FONT_FAMILY_STACKS: Record<LyricsConfig['fontFamily'], string> = {
  system: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif',
  pingfang: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  songti: '"Songti SC", "SimSun", serif',
  kaiti: '"Kaiti SC", "KaiTi", serif',
}

// 颜色预设：每种颜色提供「未唱/已唱」与「翻译未唱/翻译已唱」四档，
// 未唱用低透明度让已唱部分自然突出，翻译整体略暗以区分主行
const COLOR_PRESETS: Record<
  LyricsConfig['color'],
  { base: string; sung: string; translationBase: string; translationSung: string }
> = {
  white: {
    base: 'rgba(255, 255, 255, 0.45)',
    sung: '#ffffff',
    translationBase: 'rgba(255, 255, 255, 0.4)',
    translationSung: 'rgba(255, 255, 255, 0.88)',
  },
  yellow: {
    base: 'rgba(255, 214, 102, 0.45)',
    sung: '#ffd666',
    translationBase: 'rgba(255, 214, 102, 0.38)',
    translationSung: 'rgba(255, 214, 102, 0.85)',
  },
  pink: {
    base: 'rgba(255, 138, 179, 0.45)',
    sung: '#ff8ab3',
    translationBase: 'rgba(255, 138, 179, 0.38)',
    translationSung: 'rgba(255, 138, 179, 0.85)',
  },
  cyan: {
    base: 'rgba(126, 229, 255, 0.45)',
    sung: '#7ee5ff',
    translationBase: 'rgba(126, 229, 255, 0.38)',
    translationSung: 'rgba(126, 229, 255, 0.85)',
  },
}

// 页面样式变量：CSSProperties 不认自定义属性，这里显式声明
type PageStyle = CSSProperties & Record<`--${string}`, string>

export function DesktopLyricsPage() {
  // 最近一次推送的载荷；首次渲染前为 null，展示空状态
  const [payload, setPayload] = useState<LyricsRenderPayload | null>(null)

  useEffect(() => {
    // 歌词窗是透明悬浮窗：挂载期间把 html/body 背景置空，卸载时还原
    const bodyBackground = document.body.style.background
    const htmlBackground = document.documentElement.style.background
    document.body.style.background = 'transparent'
    document.documentElement.style.background = 'transparent'

    // 预加载脚本返回取消订阅函数，StrictMode 双挂载时不会重复监听
    const unsubscribe = window.lyricsDesktop?.onRender(setPayload)
    return () => {
      unsubscribe?.()
      document.body.style.background = bodyBackground
      document.documentElement.style.background = htmlBackground
    }
  }, [])

  const config = payload?.config ?? FALLBACK_CONFIG
  const orientation: LyricsOrientation = payload?.orientation ?? config.orientation
  const vertical = orientation === 'vertical'
  const clickThrough = payload?.clickThrough === true
  const preset = COLOR_PRESETS[config.color]

  // 工具栏引用与「指针是否落在工具栏上」：穿透模式下据此临时接管鼠标
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const overToolbarRef = useRef(false)
  // 手动拖动状态：锚点按下时变蓝；拖动期间不切换鼠标穿透，
  // 否则指针离开工具栏会把后续拖动事件掐断
  const [dragging, setDragging] = useState(false)
  // 拖动会话：source 区分锚点与歌词卡片，位移超过阈值才算拖动
  const dragRef = useRef<{
    source: 'anchor' | 'card'
    startX: number
    startY: number
    moved: boolean
  } | null>(null)

  // 拖动阈值（像素）：小于该位移视为单击，避免想点歌词开启穿透时轻微抖动变成拖窗
  const DRAG_THRESHOLD = 4

  // 按下开始拖动：记录起点并通知主进程准备移动窗口。
  // 不使用原生 -webkit-app-region 拖拽区，因为该区域收不到 hover/active，
  // 无法做悬停与按下反馈，也会让面板的悬浮态失效
  const startDrag = (event: ReactMouseEvent<HTMLElement>, source: 'anchor' | 'card') => {
    if (event.button !== 0) return
    event.preventDefault()
    dragRef.current = { source, startX: event.clientX, startY: event.clientY, moved: false }
    if (source === 'anchor') setDragging(true)
    window.lyricsDesktop?.startWindowDrag(event.screenX, event.screenY)
  }

  // 拖动期间的全局监听：指针可能移出锚点甚至窗口，仍需持续移动窗口并正确收尾
  useEffect(() => {
    const handleMove = (event: MouseEvent) => {
      const drag = dragRef.current
      if (drag === null) return
      if (!drag.moved) {
        const dx = event.clientX - drag.startX
        const dy = event.clientY - drag.startY
        // 未超过阈值不移动窗口，保证单击判定稳定
        if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return
        drag.moved = true
      }
      window.lyricsDesktop?.moveWindowDrag(event.screenX, event.screenY)
    }
    const endDrag = (event: Event) => {
      const drag = dragRef.current
      if (drag === null) return
      dragRef.current = null
      if (drag.source === 'anchor') setDragging(false)
      window.lyricsDesktop?.endWindowDrag()
      // 歌词卡片上的短按（未超过阈值）视为单击：开启穿透。
      // 已穿透时卡片收不到鼠标事件，因此这里只需处理非穿透场景
      if (drag.source === 'card' && !drag.moved && !clickThrough) {
        window.lyricsDesktop?.toggleClickThrough()
      }
      // 穿透模式下：松手时按指针位置决定是否恢复穿透（仍在工具栏上则保持可点击）
      if (clickThrough) {
        const rect = toolbarRef.current?.getBoundingClientRect()
        const mouse = event instanceof MouseEvent ? event : null
        const over = mouse !== null && rect !== undefined &&
          mouse.clientX >= rect.left && mouse.clientX <= rect.right &&
          mouse.clientY >= rect.top && mouse.clientY <= rect.bottom
        window.lyricsDesktop?.setMousePassthrough(!over)
      }
    }
    window.addEventListener('mousemove', handleMove)
    window.addEventListener('mouseup', endDrag)
    window.addEventListener('blur', endDrag)
    return () => {
      window.removeEventListener('mousemove', handleMove)
      window.removeEventListener('mouseup', endDrag)
      window.removeEventListener('blur', endDrag)
    }
  }, [clickThrough])

  // 穿透模式：整窗默认把鼠标事件透给下层；指针进入工具栏时临时暂停穿透，
  // 让「取消穿透」按钮与拖动锚可以操作，离开工具栏或移出窗口后立即恢复
  useEffect(() => {
    if (!clickThrough) {
      overToolbarRef.current = false
      return
    }
    const handleMouseMove = (event: MouseEvent) => {
      // 拖动进行中保持窗口可交互，避免移动过程中穿透状态被切回
      if (dragRef.current !== null) return
      const rect = toolbarRef.current?.getBoundingClientRect()
      if (!rect) return
      const over =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      // 只在状态切换时发送 IPC，避免每次移动都触发主进程调用
      if (over === overToolbarRef.current) return
      overToolbarRef.current = over
      window.lyricsDesktop?.setMousePassthrough(!over)
    }
    // 指针移出窗口：恢复穿透，避免临时接管状态残留
    const handleMouseLeave = () => {
      if (!overToolbarRef.current) return
      overToolbarRef.current = false
      window.lyricsDesktop?.setMousePassthrough(true)
    }
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseleave', handleMouseLeave)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseleave', handleMouseLeave)
    }
  }, [clickThrough])

  const hasTrack = (payload?.title ?? '').trim() !== ''
  const current = hasTrack ? (payload?.currentLyric ?? '') : '暂无播放内容'
  const translation = hasTrack ? (payload?.currentTranslation ?? '') : ''
  const next = hasTrack ? (payload?.nextLyric ?? '') : ''
  // 行内进度越界或缺失时按 0 处理
  const rawProgress = payload?.lineProgress ?? 0
  const progress = Number.isFinite(rawProgress) ? Math.min(1, Math.max(0, rawProgress)) : 0

  // 页面级 CSS 变量：字号、字体、颜色、透明度都由主进程配置换算而来，
  // 竖排旋转等布局差异只改类名，不复制渲染逻辑
  const pageStyle: PageStyle = {
    '--desktop-lyrics-font-size': `${config.fontSize}px`,
    '--desktop-lyrics-font-family': FONT_FAMILY_STACKS[config.fontFamily],
    '--desktop-lyrics-font-weight': config.fontWeight,
    '--desktop-lyrics-opacity': String(config.opacity),
    '--desktop-lyrics-color': preset.base,
    '--desktop-lyrics-color-sung': preset.sung,
    '--desktop-lyrics-translation-color': preset.translationBase,
    '--desktop-lyrics-translation-color-sung': preset.translationSung,
  }

  // 播放控制命令：只发指令，不在这里维护播放状态
  const sendCommand = (command: 'prev' | 'next' | 'toggle') => {
    window.lyricsDesktop?.sendCommand(command)
  }

  // 歌词卡片：水平/垂直共用同一份结构，竖排由 CSS 书写方向实现
  const card = (
    <div
      className="desktop-lyrics-card"
      // 对齐方式由设置项决定；按住可拖动窗口，位移小于阈值的短按则开启穿透
      style={{ textAlign: config.align }}
      onMouseDown={(event) => { startDrag(event, 'card') }}
    >
      {config.showTitle && (
        <div className="desktop-lyrics-title">
          {hasTrack
            // 竖排时标题独占一列，只显示歌名；横排保留「歌名 · 歌手」
            ? (vertical
              ? payload?.title || payload?.artist || ''
              : [payload?.title, payload?.artist].filter(Boolean).join(' · '))
            : '桌面歌词'}
        </div>
      )}
      <div className="desktop-lyrics-current">
        {/* 有曲目时走逐字渲染；空状态直接输出纯文本，避免被拆成单字后难以整句选中 */}
        {hasTrack
          ? <KaraokeText text={current} fill={progress} className="desktop-lyrics-char" />
          : current}
      </div>
      {config.showTranslation && translation !== '' && (
        <div className="desktop-lyrics-translation">
          <KaraokeText text={translation} fill={progress} className="desktop-lyrics-char" />
        </div>
      )}
      {/* 竖排只保留「歌名 / 主歌词 / 翻译」三列，下一行没有位置 */}
      {config.showNext && !vertical && <div className="desktop-lyrics-next">{next}</div>}
      {config.showTime && (
        <div className="desktop-lyrics-time">
          {formatTime(payload?.position ?? 0)} / {formatTime(payload?.duration ?? 0)}
        </div>
      )}
    </div>
  )

  return (
    <div
      className={`desktop-lyrics-page${vertical ? ' desktop-lyrics-page--vertical' : ''}${clickThrough ? ' desktop-lyrics-page--click-through' : ''}`}
      style={pageStyle}
    >
      {/* 水平/垂直共用同一份卡片结构，竖排仅由 CSS 切换书写方向 */}
      {card}

      {/* 工具栏：默认透明，鼠标移入时淡入；穿透模式下仍然显示，
          指针移到工具栏上会临时接管鼠标，因此「取消穿透」可以点击 */}
      <div className="desktop-lyrics-toolbar" role="toolbar" aria-label="桌面歌词工具栏" ref={toolbarRef}>
        {/* 拖动锚：位于面板内、随面板显隐；按下变蓝并通过 IPC 拖动窗口 */}
        <div
          className={`desktop-lyrics-anchor${dragging ? ' is-dragging' : ''}`}
          aria-hidden="true"
          onMouseDown={(event) => { startDrag(event, 'anchor') }}
        >
          <svg className="desktop-lyrics-grip" width="10" height="16" viewBox="0 0 10 16" fill="currentColor">
            <circle cx="2.5" cy="3" r="1.3" />
            <circle cx="7.5" cy="3" r="1.3" />
            <circle cx="2.5" cy="8" r="1.3" />
            <circle cx="7.5" cy="8" r="1.3" />
            <circle cx="2.5" cy="13" r="1.3" />
            <circle cx="7.5" cy="13" r="1.3" />
          </svg>
        </div>
        <button
          type="button"
          className="desktop-lyrics-tool"
          aria-label="上一首"
          title="上一首"
          onClick={() => { sendCommand('prev') }}
        >
          <PrevIcon size={14} />
        </button>
        <button
          type="button"
          className="desktop-lyrics-tool"
          aria-label={payload?.playing ? '暂停' : '播放'}
          title={payload?.playing ? '暂停' : '播放'}
          onClick={() => { sendCommand('toggle') }}
        >
          {payload?.playing ? <PauseIcon size={14} /> : <PlayIcon size={14} />}
        </button>
        <button
          type="button"
          className="desktop-lyrics-tool"
          aria-label="下一首"
          title="下一首"
          onClick={() => { sendCommand('next') }}
        >
          <NextIcon size={14} />
        </button>
        <span className="desktop-lyrics-tool-sep" aria-hidden="true" />
        {/* 搜索歌词：打开独立搜索窗；无当前曲目时禁用 */}
        <button
          type="button"
          className="desktop-lyrics-tool"
          aria-label="搜索歌词"
          title={payload?.path ? '搜索歌词' : '暂无正在播放的歌曲'}
          disabled={!payload?.path}
          onClick={() => { window.lyricsDesktop?.openSearch() }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5 14 14" />
          </svg>
        </button>
        {/* 穿透：开启后窗口默认穿透，但指针进入工具栏时会临时恢复点击，
            所以同一个按钮可以再次点击取消；快捷键与托盘仍是备用入口 */}
        <button
          type="button"
          className={`desktop-lyrics-tool${clickThrough ? ' is-active' : ''}`}
          aria-label={clickThrough ? '取消穿透' : '点击穿透'}
          title={clickThrough ? '取消穿透' : '点击穿透'}
          onClick={() => { window.lyricsDesktop?.toggleClickThrough() }}
        >
          {/* 锁图标：穿透中显示开锁（提示再点可取消），关闭时显示闭锁 */}
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
            {clickThrough
              ? <path d="M5.5 7V5a2.5 2.5 0 0 1 4.8-1" />
              : <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />}
          </svg>
        </button>
        {/* 布局：图标随当前方向变化，点击切换到另一种排版 */}
        <button
          type="button"
          className="desktop-lyrics-tool"
          aria-label={vertical ? '切换为横排' : '切换为竖排'}
          title={vertical ? '切换为横排' : '切换为竖排'}
          onClick={() => {
            void window.lyricsDesktop?.updateSettings({
              orientation: vertical ? 'horizontal' : 'vertical',
            })
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            {vertical
              ? <rect x="1.5" y="4.5" width="13" height="7" rx="1.5" />
              : <rect x="4.5" y="1.5" width="7" height="13" rx="1.5" />}
          </svg>
        </button>
        <button
          type="button"
          className="desktop-lyrics-tool"
          aria-label="歌词设置"
          title="歌词设置"
          onClick={() => { window.lyricsDesktop?.openSettings() }}
        >
          {/* 滑杆图标：歌词设置（字号/颜色/显示项） */}
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <line x1="2" y1="4" x2="14" y2="4" />
            <circle cx="6" cy="4" r="1.6" fill="currentColor" stroke="none" />
            <line x1="2" y1="8" x2="14" y2="8" />
            <circle cx="10.5" cy="8" r="1.6" fill="currentColor" stroke="none" />
            <line x1="2" y1="12" x2="14" y2="12" />
            <circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none" />
          </svg>
        </button>
      </div>
    </div>
  )
}
