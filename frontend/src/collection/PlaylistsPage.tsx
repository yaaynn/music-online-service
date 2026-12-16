// 歌单页面：/playlists 列表页（新建/重命名/删除）与 /playlists/:id 详情页（播放全部/加曲/移曲）。
// 所有变更成功后重新拉取数据，保证与服务端一致；错误直接展示后端中文消息。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { errorMessage } from '../api/client'
import {
  createPlaylist,
  deletePlaylist,
  fetchPlaylist,
  fetchPlaylists,
  removePlaylistItem,
  renamePlaylist,
} from '../api/collection'
import type { PlaylistDetail, PlaylistSummary } from '../api/collection'
import { FavoriteTrackButton } from './FavoriteButtons'
import { AddToPlaylistButton } from './AddToPlaylist'
import { playlistItemToTrack } from './queue'
import { notifyPlaylistsChanged, usePlaylistsChanged } from './events'
import { useFilesChanged } from '../files/events'
import { usePlayer } from '../player/PlayerContext'
import { useCurrentTrackScroll } from '../player/useCurrentTrackScroll'
import { Button } from '../components/Button'

// 名称前端校验：与后端保持一致（去空白后 1–50 字符），减少无效请求
function validateName(raw: string): string {
  const name = raw.trim()
  if (name === '') return '歌单名称不能为空'
  if ([...name].length > 50) return '歌单名称不能超过 50 个字符'
  return ''
}

// 歌单列表页
export function PlaylistsPage() {
  // 歌单列表（null 表示首次加载尚未完成）
  const [playlists, setPlaylists] = useState<PlaylistSummary[] | null>(null)
  // 加载与操作共用的错误文案
  const [error, setError] = useState('')
  // 是否处于新建表单展开状态
  const [creating, setCreating] = useState(false)
  // 新建表单名称
  const [newName, setNewName] = useState('')
  // 新建请求是否在飞
  const [submitting, setSubmitting] = useState(false)
  // 正在重命名的歌单 ID 与输入值（null 表示无）
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editingName, setEditingName] = useState('')
  // 正在二次确认删除的歌单 ID（null 表示无）
  const [confirmingId, setConfirmingId] = useState<number | null>(null)
  // 删除请求是否在飞
  const [deleting, setDeleting] = useState(false)

  // load 拉取歌单列表；保留旧数据直到新结果返回，避免列表闪烁
  const load = useCallback(async () => {
    setError('')
    try {
      setPlaylists(await fetchPlaylists())
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])

  // 挂载时加载一次
  useEffect(() => {
    void load()
  }, [load])

  // 其他组件加曲/新建歌单后自动刷新计数
  usePlaylistsChanged(() => { void load() })

  // 文件变更后重拉：后端在改名/移动/删除/恢复时会同步改写歌单条目路径
  useFilesChanged(() => { void load() })

  // 新建歌单
  const submitCreate = async (e: FormEvent) => {
    e.preventDefault()
    const msg = validateName(newName)
    if (msg !== '') {
      setError(msg)
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await createPlaylist(newName.trim())
      setNewName('')
      setCreating(false)
      await load()
      // 本页已就地刷新：只广播跨标签页信标，其他页面/设备随后刷新
      notifyPlaylistsChanged({ skipLocal: true })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  // 保存重命名
  const submitRename = async (e: FormEvent, id: number) => {
    e.preventDefault()
    const msg = validateName(editingName)
    if (msg !== '') {
      setError(msg)
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await renamePlaylist(id, editingName.trim())
      setEditingId(null)
      setEditingName('')
      await load()
      // 本页已就地刷新：只广播跨标签页信标
      notifyPlaylistsChanged({ skipLocal: true })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  // 删除歌单（两步确认后的最终动作）
  const remove = async (pl: PlaylistSummary) => {
    setDeleting(true)
    setError('')
    try {
      await deletePlaylist(pl.id)
      setConfirmingId(null)
      await load()
      // 本页已就地刷新：只广播跨标签页信标
      notifyPlaylistsChanged({ skipLocal: true })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="playlists-page">
      {/* 顶部：标题、数量与新建入口 */}
      <header className="collections-header">
        <div>
          <h1 className="collections-title">歌单</h1>
          {playlists !== null && (
            <p className="collections-subtitle">共 {playlists.length} 个歌单</p>
          )}
        </div>
        <Button
          onClick={() => {
            setCreating(true)
            setError('')
          }}
        >
          新建歌单
        </Button>
      </header>

      {/* 新建表单 */}
      {creating && (
        <form className="playlist-create-form" onSubmit={(e) => { void submitCreate(e) }}>
          <input
            className="playlist-name-input"
            aria-label="歌单名称"
            placeholder="歌单名称"
            maxLength={50}
            value={newName}
            onChange={(e) => { setNewName(e.target.value) }}
            disabled={submitting}
            autoFocus
          />
          <Button type="submit" disabled={submitting}>
            {submitting ? '创建中…' : '创建'}
          </Button>
          <Button
            variant="secondary"
            disabled={submitting}
            onClick={() => {
              setCreating(false)
              setNewName('')
              setError('')
            }}
          >
            取消
          </Button>
        </form>
      )}

      {/* 错误提示：加载与操作共用 */}
      {error !== '' && <p className="collections-error" role="alert">{error}</p>}

      {/* 首次加载提示 */}
      {playlists === null && error === '' && <p className="collections-loading">歌单加载中…</p>}

      {/* 空态 */}
      {playlists !== null && playlists.length === 0 && (
        <p className="collections-empty">还没有歌单，点右上角新建</p>
      )}

      {/* 歌单列表 */}
      {playlists !== null && playlists.length > 0 && (
        <ul className="playlist-list">
          {playlists.map((pl) => (
            <li className="playlist-row" key={pl.id}>
              {editingId === pl.id ? (
                /* 重命名表单：替换整行内容，避免与操作按钮并存 */
                <form
                  className="playlist-rename-form"
                  onSubmit={(e) => { void submitRename(e, pl.id) }}
                >
                  <input
                    className="playlist-name-input"
                    aria-label="新歌单名称"
                    maxLength={50}
                    value={editingName}
                    onChange={(e) => { setEditingName(e.target.value) }}
                    disabled={submitting}
                    autoFocus
                  />
                  <Button type="submit" disabled={submitting}>
                    {submitting ? '保存中…' : '保存'}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={submitting}
                    onClick={() => {
                      setEditingId(null)
                      setEditingName('')
                    }}
                  >
                    取消
                  </Button>
                </form>
              ) : (
                <>
                  {/* 主入口：进入歌单详情 */}
                  <Link className="playlist-row-main" to={`/playlists/${pl.id}`}>
                    <span className="playlist-row-name">{pl.name}</span>
                    <span className="playlist-row-count">{pl.count} 首</span>
                  </Link>
                  <div className="playlist-row-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      aria-label={`重命名歌单 ${pl.name}`}
                      onClick={() => {
                        setEditingId(pl.id)
                        setEditingName(pl.name)
                        setConfirmingId(null)
                        setError('')
                      }}
                    >
                      重命名
                    </Button>
                    {confirmingId === pl.id ? (
                      /* 两步确认：第一次点击删除只展开确认条，避免误删 */
                      <span className="playlist-confirm">
                        <span className="playlist-confirm-text">确认删除？</span>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={deleting}
                          onClick={() => { void remove(pl) }}
                        >
                          {deleting ? '删除中…' : '确认'}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={deleting}
                          onClick={() => { setConfirmingId(null) }}
                        >
                          取消
                        </Button>
                      </span>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        aria-label={`删除歌单 ${pl.name}`}
                        onClick={() => {
                          setConfirmingId(pl.id)
                          setEditingId(null)
                          setError('')
                        }}
                      >
                        删除
                      </Button>
                    )}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// 歌单详情页
export function PlaylistDetailPage() {
  // 路由参数中的歌单 ID
  const { id } = useParams()
  const playlistId = Number(id)
  // 详情数据（null 表示加载中或失败）
  const [detail, setDetail] = useState<PlaylistDetail | null>(null)
  // 错误文案（含 404「歌单不存在」）
  const [error, setError] = useState('')
  // 正在移除的条目 ID（用于禁用按钮）
  const [removingId, setRemovingId] = useState<number | null>(null)
  const { play, current } = usePlayer()

  // 详情加载：ID 非法时直接按不存在处理，不发出请求
  const load = useCallback(async () => {
    if (!Number.isInteger(playlistId) || playlistId <= 0) {
      setDetail(null)
      setError('歌单不存在')
      return
    }
    setError('')
    try {
      setDetail(await fetchPlaylist(playlistId))
    } catch (e) {
      setDetail(null)
      setError(errorMessage(e))
    }
  }, [playlistId])

  // 进入页面或 ID 变化时加载
  useEffect(() => {
    void load()
  }, [load])

  // 其他入口（如本页的「添加到歌单」浮层）加曲后自动重拉详情与计数
  usePlaylistsChanged(() => { void load() })

  // 文件变更后重拉详情：条目路径可能已被后端按新落位路径改写
  useFilesChanged(() => { void load() })

  // 播放队列：由详情条目派生，元数据使用加入时的快照
  const queue = useMemo(
    () => (detail === null ? [] : detail.items.map(playlistItemToTrack)),
    [detail],
  )

  // 歌单列表容器：切歌时用于把当前行滚动到可视区
  const listRef = useRef<HTMLDivElement | null>(null)
  // 当前曲在歌单中的下标；同一曲目重复加入时以第一个为准
  const currentIndex = current === null ? -1 : queue.findIndex((t) => t.path === current.path)
  // 切歌或歌单数据变化后，最小幅度滚动到当前行
  useCurrentTrackScroll(listRef, current?.path ?? null, queue)

  // 移除条目：成功后用最新详情替换本地状态
  const remove = async (itemId: number) => {
    if (detail === null) return
    setRemovingId(itemId)
    setError('')
    try {
      setDetail(await removePlaylistItem(detail.id, itemId))
      // 本页已用接口返回的最新详情更新：只广播跨标签页信标
      notifyPlaylistsChanged({ skipLocal: true })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setRemovingId(null)
    }
  }

  return (
    <div className="playlists-page playlist-detail-page">
      {/* 返回歌单列表 */}
      <Link className="collections-back" to="/playlists">← 返回歌单</Link>

      {error !== '' && <p className="collections-error" role="alert">{error}</p>}
      {detail === null && error === '' && <p className="collections-loading">歌单加载中…</p>}

      {detail !== null && (
        <>
          {/* 详情头部：名称、曲目数与播放全部 */}
          <header className="collections-header playlist-detail-head">
            <div>
              <h1 className="collections-title">{detail.name}</h1>
              <p className="collections-subtitle">共 {detail.count} 首</p>
            </div>
            <Button
              disabled={queue.length === 0}
              onClick={() => { play(queue, 0) }}
            >
              播放全部
            </Button>
          </header>

          {detail.items.length === 0 ? (
            <p className="collections-empty">
              这个歌单还没有歌曲，去 <Link to="/library">音乐库</Link> 添加吧
            </p>
          ) : (
            <div className="playlist-track-list" ref={listRef}>
              {detail.items.map((item, index) => {
                // 展示标题优先用标签标题，缺失时回退文件名
                const title = item.title || item.name
                return (
                  <div
                    className={`playlist-track${index === currentIndex ? ' playlist-track-current' : ''}`}
                    key={item.id}
                    data-current-track={index === currentIndex ? 'true' : undefined}
                  >
                    {/* 主按钮：从该曲开始播放整份歌单 */}
                    <button
                      type="button"
                      className="playlist-track-main"
                      onClick={() => { play(queue, index) }}
                    >
                      <span className="playlist-track-index">{index + 1}</span>
                      <span className="playlist-track-title">{title}</span>
                      <span className="playlist-track-artist">{item.artist || '未知歌手'}</span>
                    </button>
                    {/* 收藏与添加到歌单：复用全局收藏上下文与浮层 */}
                    <FavoriteTrackButton track={{ path: item.path, name: item.name, title: item.title }} />
                    <AddToPlaylistButton track={item} />
                    {/* 从歌单移除 */}
                    <button
                      type="button"
                      className="playlist-track-remove"
                      aria-label={`从歌单移除 ${title}`}
                      disabled={removingId === item.id}
                      onClick={() => { void remove(item.id) }}
                    >
                      {removingId === item.id ? '移除中…' : '移除'}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}
