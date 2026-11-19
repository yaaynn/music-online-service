// 侧栏歌单列表：位于「音乐库」菜单项上方，列出当前账号的全部歌单，
// 支持把单曲/整张专辑从音乐库拖入歌单直接加入；重复曲目由后端去重。
// 加入成功后只更新本组件内的计数并广播跨标签页信标；无歌单时给出创建入口。
import { useCallback, useEffect, useState } from 'react'
import type { DragEvent } from 'react'
import { Link } from 'react-router-dom'
import { errorMessage } from '../api/client'
import { addPlaylistItems, fetchPlaylists } from '../api/collection'
import type { PlaylistSummary } from '../api/collection'
import { useFilesChanged } from '../files/events'
import { hasDragTracks, readDragTracks } from './dragTracks'
import { notifyPlaylistsChanged, usePlaylistsChanged } from './events'

export function PlaylistSidebar() {
  // 歌单列表（null 表示首次加载尚未完成）
  const [playlists, setPlaylists] = useState<PlaylistSummary[] | null>(null)
  // 加载/加入失败的中文消息
  const [error, setError] = useState('')
  // 加入成功的提示文案
  const [notice, setNotice] = useState('')
  // 当前拖拽悬停的歌单 ID：用于高亮可放置目标
  const [dragOverId, setDragOverId] = useState<number | null>(null)
  // 正在提交的歌单 ID：期间不再接受新的投放，避免重复请求
  const [submittingId, setSubmittingId] = useState<number | null>(null)

  // 拉取歌单列表：失败时展示后端中文消息，旧列表保持不变
  const load = useCallback(async () => {
    try {
      setPlaylists(await fetchPlaylists())
      setError('')
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])

  // 挂载时加载一次
  useEffect(() => {
    void load()
  }, [load])

  // 其他入口（⋯ 添加到歌单、歌单页）变更后刷新列表与计数
  usePlaylistsChanged(() => { void load() })
  // 文件改名/移动/删除后，后端会同步改写歌单条目；重拉保证计数不滞后
  useFilesChanged(() => { void load() })

  // 处理投放：读取拖拽载荷并批量加曲；成功后就地更新该歌单计数
  const handleDrop = async (e: DragEvent<HTMLAnchorElement>, pl: PlaylistSummary) => {
    e.preventDefault()
    setDragOverId(null)
    if (submittingId !== null) return
    const items = readDragTracks(e.dataTransfer)
    if (items === null) {
      setError('无法识别拖入的内容')
      setNotice('')
      return
    }
    setSubmittingId(pl.id)
    setError('')
    setNotice('')
    try {
      // 接口返回最新详情：用其中的 count 精确更新，避免前端自行累加导致偏差
      const detail = await addPlaylistItems(pl.id, items)
      setPlaylists((prev) => prev === null
        ? prev
        : prev.map((item) => (item.id === pl.id ? { ...item, count: detail.count } : item)))
      setNotice(items.length === 1
        ? `已添加到「${pl.name}」`
        : `已把 ${items.length} 首歌曲加入「${pl.name}」`)
      // 本组件已就地更新计数：只广播跨标签页/跨设备信标，避免本页重复请求
      notifyPlaylistsChanged({ skipLocal: true })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmittingId(null)
    }
  }

  // 拖拽经过歌单：只有本站载荷才标记为可放置，并同步系统光标的复制态
  const handleDragOver = (e: DragEvent<HTMLAnchorElement>, pl: PlaylistSummary) => {
    if (submittingId !== null || !hasDragTracks(e.dataTransfer)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDragOverId(pl.id)
  }

  // 离开歌单：在条目内部子元素间移动也会触发 dragleave，
  // 只有 target 真正落到条目外才清除高亮
  const handleDragLeave = (e: DragEvent<HTMLAnchorElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setDragOverId(null)
  }

  return (
    <section className="sidebar-playlists" aria-label="歌单">
      {/* 标题行：「我的歌单」+「全部歌单」入口 */}
      <div className="sidebar-playlists-head">
        <h2 className="sidebar-playlists-title">我的歌单</h2>
        {/* aria-label 提供完整名称，视觉上只显示「全部」以节省侧栏宽度 */}
        <Link className="sidebar-playlists-more" to="/playlists" aria-label="全部歌单">
          全部
        </Link>
      </div>

      {/* 错误与成功提示：同时最多显示一条（新操作会互相清空） */}
      {error !== '' && <p className="sidebar-playlists-error" role="alert">{error}</p>}
      {notice !== '' && <p className="sidebar-playlists-notice" role="status">{notice}</p>}

      {playlists === null ? (
        <p className="sidebar-playlists-empty">歌单加载中…</p>
      ) : playlists.length === 0 ? (
        <p className="sidebar-playlists-empty">
          还没有歌单，<Link to="/playlists">去创建</Link>
        </p>
      ) : (
        // 列表限高并内部滚动：歌单很多时不会把下方菜单与用户信息挤出视口
        <div className="sidebar-playlist-list">
          {playlists.map((pl) => (
            <Link
              key={pl.id}
              to={`/playlists/${pl.id}`}
              className={`sidebar-playlist-item${dragOverId === pl.id ? ' drag-over' : ''}${
                submittingId === pl.id ? ' submitting' : ''
              }`}
              onDragOver={(e) => { handleDragOver(e, pl) }}
              onDragLeave={handleDragLeave}
              onDrop={(e) => { void handleDrop(e, pl) }}
            >
              <span className="sidebar-playlist-name">{pl.name}</span>
              <span className="sidebar-playlist-count">
                {submittingId === pl.id ? '加入中…' : `${pl.count} 首`}
              </span>
            </Link>
          ))}
        </div>
      )}
    </section>
  )
}
