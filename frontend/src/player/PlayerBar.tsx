// 底部播放条：左侧封面与曲目信息、中部控制与进度、右侧模式/音量/当前播放/展开；
// 无当前曲目时不渲染任何内容（避免空底栏干扰页面）
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { coverUrl } from '../api/media'
import { FavoriteTrackButton } from '../collection/FavoriteButtons'
import { usePlayer } from './PlayerContext'
import type { PlayMode } from './PlayerContext'
// 均衡器入口：使用可选上下文，未包 Provider 时（如独立渲染播放条）自动隐藏按钮
import { useEqualizerOptional } from './EqualizerContext'
// 时间显示与队列抽屉共用同一 mm:ss 格式化实现
import { formatTime } from './formatTime'

// 三种播放模式的图标与中文名（用于按钮展示与 aria 提示）
const MODE_META: Record<PlayMode, { icon: string; label: string }> = {
  ordered: { icon: '🔁', label: '顺序播放' },
  loop: { icon: '🔂', label: '列表循环' },
  shuffle: { icon: '🔀', label: '随机播放' },
}

// 模式循环切换的顺序：顺序 → 循环 → 随机 → 顺序
const MODE_CYCLE: PlayMode[] = ['ordered', 'loop', 'shuffle']

export function PlayerBar() {
  const {
    current, playing, mode, position, duration,
    toggle, stop, next, prev, setMode, seek, setVolume, toggleQueue,
  } = usePlayer()
  // 均衡器：入口按钮与启用态提示（无 Provider 时为 null）
  const equalizer = useEqualizerOptional()
  // 路由跳转：展开按钮前往全屏播放页
  const navigate = useNavigate()
  // 封面加载失败标记：后端 404（无封面）等情况下隐藏图片、回退占位图标
  const [coverFailed, setCoverFailed] = useState(false)
  // 换曲时复位封面失败标记：失败态只针对当前曲目的封面 URL，
  // 不复位的话上一曲的 404 会污染新曲（明明有封面也显示占位图标）
  useEffect(() => {
    setCoverFailed(false)
  }, [current?.path])

  // 无播放内容时底栏整体不渲染
  if (!current) return null

  // 点击模式按钮：在三种模式间循环切换
  const cycleMode = () => {
    const nextIdx = (MODE_CYCLE.indexOf(mode) + 1) % MODE_CYCLE.length
    setMode(MODE_CYCLE[nextIdx])
  }

  return (
    <footer className="player-bar">
      {/* 左侧组：封面 + 标题/歌手，固定宽度不参与中部伸缩 */}
      <div className="player-left">
        {/* 封面：有内嵌封面且未加载失败时显示图片，否则显示音符占位 */}
        {current.media !== null && current.media.hasCover && !coverFailed ? (
          <img
            className="player-cover"
            src={coverUrl(current.path)}
            alt="封面"
            onError={() => { setCoverFailed(true) }}
          />
        ) : (
          <span className="player-cover-placeholder" aria-hidden="true">🎵</span>
        )}
        {/* 标题与歌手：标签缺失时回退文件名与"未知歌手" */}
        <div className="player-meta">
          <span className="player-title">{current.media?.title || current.name}</span>
          <span className="player-artist">{current.media?.artist || '未知歌手'}</span>
        </div>
        {/* 当前曲目收藏开关：与歌曲行使用同一收藏上下文 */}
        <FavoriteTrackButton
          track={{
            path: current.path,
            name: current.name,
            title: current.media?.title ?? '',
          }}
          className="player-favorite"
        />
      </div>
      {/* 中部组：上层控制按钮，下层进度条与时间显示，占满剩余宽度 */}
      <div className="player-center">
        {/* 控制区：上一首 / 播放暂停（暂停态显示播放三角，不显示暂停图标）/ 停止 / 下一首 */}
        <div className="player-controls">
          <button type="button" className="player-btn" aria-label="上一首" onClick={prev}>⏮</button>
          <button
            type="button"
            className="player-btn"
            aria-label={playing ? '暂停' : '播放'}
            onClick={toggle}
          >
            {playing ? '⏸' : '▶'}
          </button>
          <button type="button" className="player-btn" aria-label="停止" onClick={stop}>⏹</button>
          <button type="button" className="player-btn" aria-label="下一首" onClick={next}>⏭</button>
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
        {/* 模式按钮：图标随当前模式变化，点击循环切换 */}
        <button
          type="button"
          className="player-mode"
          aria-label={`播放模式：${MODE_META[mode].label}`}
          title={`播放模式：${MODE_META[mode].label}`}
          onClick={cycleMode}
        >
          {MODE_META[mode].icon}
        </button>
        {/* 音量条：0~1，改动直接作用到 audio 元素 */}
        <input
          type="range"
          className="player-volume"
          aria-label="音量"
          min={0}
          max={1}
          step="any"
          defaultValue={1}
          onChange={(e) => { setVolume(Number(e.target.value)) }}
        />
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
