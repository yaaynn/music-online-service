// 全屏播放页：大封面 + 曲目信息 + 歌词 + 播放控制；
// 无当前曲目时展示空状态并引导返回音乐库（/library 路由由后续任务提供，此处只保证链接地址）
import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { coverUrl } from '../api/media'
import { FavoriteTrackButton } from '../collection/FavoriteButtons'
import { usePlayer } from './PlayerContext'
import { Lyrics } from './Lyrics'
// 桌面歌词窗显隐：用于「词」按钮高亮
import { useLyricsWindowOpen } from './desktop'
// 播放控制图标：与底栏共用同一套扁平 SVG
import { NextIcon, PauseIcon, PlayIcon, PrevIcon, StopIcon } from './TransportIcons'

export function PlayingPage() {
  // 播放器状态与动作：当前曲目、播放态、当前进度与上一首/播放暂停/停止/下一首/跳转/队列开关
  const { current, playing, position, duration, toggle, stop, next, prev, seek, toggleQueue } = usePlayer()
  // 返回上一页（保留浏览历史，避免固定跳回文件页）
  const navigate = useNavigate()
  // 封面加载失败标记：后端 404 等情况下回退占位图标
  const [coverFailed, setCoverFailed] = useState(false)
  // 桌面歌词窗是否打开：打开时「词」按钮用强调色高亮
  const lyricsOpen = useLyricsWindowOpen()

  // 换曲时复位封面失败标记：失败态只属于上一曲的封面 URL，
  // 不复位会让上一曲的 404 污染新曲（新曲有封面也显示占位图标）
  useEffect(() => {
    setCoverFailed(false)
  }, [current?.path])

  // 空状态：没有可播放的曲目时只展示提示与音乐库入口
  if (!current) {
    return (
      <div className="playing-empty">
        <p>还没有正在播放的歌曲</p>
        <Link to="/library">返回音乐库</Link>
      </div>
    )
  }

  return (
    <div className="playing-page">
      {/* 返回按钮：回到进入本页之前的页面 */}
      <button
        type="button"
        className="playing-back"
        aria-label="返回"
        onClick={() => { navigate(-1) }}
      >
        ← 返回
      </button>
      {/* 主体区：左侧封面与信息、右侧歌词；窄屏时由 CSS 改为纵向排列 */}
      <div className="playing-body">
        {/* 左侧组：封面 + 曲目信息，纵向居中 */}
        <div className="playing-left">
          {/* 封面：有内嵌封面且未加载失败时显示图片，否则显示音符占位 */}
          {current.media !== null && current.media.hasCover && !coverFailed ? (
            <img
              className="playing-cover"
              src={coverUrl(current.path)}
              alt="封面"
              onError={() => { setCoverFailed(true) }}
            />
          ) : (
            <div className="playing-cover playing-cover-placeholder" aria-hidden="true">🎵</div>
          )}
          {/* 信息区：标签缺失时回退文件名、未知歌手与未知专辑 */}
          <div className="playing-info">
            <h1 className="playing-title">{current.media?.title || current.name}</h1>
            <p className="playing-artist">{current.media?.artist || '未知歌手'}</p>
            <p className="playing-album">{current.media?.album || '未知专辑'}</p>
            {/* 当前曲目收藏开关：与播放条、曲目行共享同一收藏上下文 */}
            <FavoriteTrackButton
              track={{
                path: current.path,
                name: current.name,
                title: current.media?.title ?? '',
              }}
              className="playing-favorite"
            />
          </div>
        </div>
        {/* 歌词区：随播放进度高亮，点击同步歌词行跳转播放 */}
        <div className="playing-lyrics">
          <Lyrics
            path={current.path}
            title={current.media?.title}
            artist={current.media?.artist}
            position={position}
            duration={duration}
            onSeek={seek}
          />
        </div>
      </div>
      {/* 控制区：上一首 / 播放暂停（暂停态显示播放三角）/ 停止 / 下一首 / 播放列表（进度条不在此页，避免与底栏重复） */}
      <div className="playing-controls">
        <button type="button" className="playing-btn" aria-label="上一首" onClick={prev}>
          <PrevIcon size={26} />
        </button>
        <button
          type="button"
          className="playing-btn"
          aria-label={playing ? '暂停' : '播放'}
          onClick={toggle}
        >
          {playing ? <PauseIcon size={26} /> : <PlayIcon size={26} />}
        </button>
        <button type="button" className="playing-btn" aria-label="停止" onClick={stop}>
          <StopIcon size={26} />
        </button>
        <button type="button" className="playing-btn" aria-label="下一首" onClick={next}>
          <NextIcon size={26} />
        </button>
        {/* 桌面歌词入口：仅 Electron 壳内渲染（Web 端不存在 mosDesktop） */}
        {window.mosDesktop?.isDesktop && (
          <button
            type="button"
            className={`playing-btn playing-desktop-lyrics-btn${lyricsOpen ? ' is-active' : ''}`}
            aria-label="桌面歌词"
            onClick={() => { window.mosDesktop?.toggleLyricsWindow() }}
          >
            {/* 入口用「词」字替代话筒 emoji：语义直指歌词，且不受平台 emoji 字体差异影响 */}
            <span className="playing-desktop-label">词</span>
          </button>
        )}
        {/* 当前播放入口：与底栏共用同一抽屉开关 */}
        <button
          type="button"
          className="playing-btn"
          aria-label="当前播放"
          title="当前播放"
          onClick={toggleQueue}
        >
          ☰
        </button>
      </div>
    </div>
  )
}
