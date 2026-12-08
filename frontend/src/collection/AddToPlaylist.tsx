// 「添加到歌单」按钮与浮层：列出当前账号的歌单供选择，也支持现场新建歌单并直接加入。
// 浮层使用模态对话框 + 遮罩，支持 Esc 与点击遮罩关闭；所有失败都展示后端中文消息。
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { errorMessage } from '../api/client'
import {
  addPlaylistItems,
  createPlaylist,
  fetchPlaylists,
  removePlaylistItemsByPrefix,
} from '../api/collection'
import type { PlaylistItemInput, PlaylistSummary } from '../api/collection'
import { Button } from '../components/Button'
import { notifyPlaylistsChanged } from './events'

// 添加到歌单按钮：曲目行右侧的「⋯」入口
export function AddToPlaylistButton({ track, className }: {
  track: PlaylistItemInput
  className?: string
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={`add-to-playlist-btn${className ? ` ${className}` : ''}`}
        aria-label="添加到歌单"
        title="添加到歌单"
        onClick={(e) => {
          // 阻止冒泡：不触发所在行的播放行为
          e.stopPropagation()
          setOpen(true)
        }}
      >
        ⋯
      </button>
      {open && (
        <AddToPlaylistDialog tracks={[track]} onClose={() => { setOpen(false) }} />
      )}
    </>
  )
}

// 歌单选择对话框的两种模式：加入歌单 / 从歌单移除整个目录
export type PlaylistDialogMode = 'add' | 'remove'

// 歌单选择对话框：add 模式把 tracks（单曲或整目录）加入所选歌单；
// remove 模式按 prefix（目录路径）从所选歌单批量移除该目录及其子目录的歌曲。
export function AddToPlaylistDialog({
  tracks = [],
  mode = 'add',
  prefix = '',
  onClose,
  onDone,
}: {
  tracks?: PlaylistItemInput[]
  mode?: PlaylistDialogMode
  prefix?: string
  onClose: () => void
  // 操作成功后的结果文案：目录树用它显示短暂提示
  onDone?: (message: string) => void
}) {
  // 移除模式：隐藏新建歌单入口（新建后再移除没有意义）
  const isRemove = mode === 'remove'
  // 对话框标题与无障碍名称：两种模式共用一套布局
  const dialogTitle = isRemove ? '从歌单移除' : '添加到歌单'
  // 可选歌单列表（null 表示加载中）
  const [playlists, setPlaylists] = useState<PlaylistSummary[] | null>(null)
  // 加载/提交错误文案
  const [error, setError] = useState('')
  // 成功文案：完成后保留在对话框中，用户可继续选择或手动关闭
  const [success, setSuccess] = useState('')
  // 请求是否在飞：期间禁用全部按钮，避免重复提交
  const [submitting, setSubmitting] = useState(false)
  // 是否展开「新建歌单」表单
  const [creating, setCreating] = useState(false)
  // 新建表单的名称输入
  const [newName, setNewName] = useState('')
  // 关闭按钮引用：打开后把焦点移入对话框
  const closeRef = useRef<HTMLButtonElement | null>(null)

  // 挂载时加载歌单列表；卸载后忽略迟到的响应
  useEffect(() => {
    let alive = true
    fetchPlaylists()
      .then((list) => { if (alive) setPlaylists(list) })
      .catch((e: unknown) => { if (alive) setError(errorMessage(e)) })
    return () => { alive = false }
  }, [])

  // 打开后聚焦关闭按钮，同时监听 Esc 关闭
  useEffect(() => {
    closeRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose])

  // refreshList 重新拉取歌单列表以更新浮层中的计数；
  // 失败时静默保留旧列表：加曲本身已成功，不应因计数刷新失败而报错。
  const refreshList = async () => {
    try {
      setPlaylists(await fetchPlaylists())
    } catch {
      // 计数将在下次打开浮层时自然纠正
    }
  }

  // 提交到指定歌单：add 模式批量加曲，remove 模式按目录前缀批量移除
  const submitTo = async (pl: PlaylistSummary) => {
    setSubmitting(true)
    setError('')
    setSuccess('')
    try {
      let message: string
      if (isRemove) {
        const result = await removePlaylistItemsByPrefix(pl.id, prefix)
        message = result.removed > 0
          ? `已从「${pl.name}」移除 ${result.removed} 首`
          : `该目录的歌曲不在「${pl.name}」中`
      } else {
        // 以歌单总数差值估算实际新增数量：重复路径由后端跳过
        const detail = await addPlaylistItems(pl.id, tracks)
        const added = Math.max(0, detail.count - pl.count)
        message = added === 0
          ? `歌曲已在「${pl.name}」中`
          : tracks.length === 1
            ? `已添加到「${pl.name}」`
            : `已添加 ${added} 首到「${pl.name}」`
      }
      setSuccess(message)
      // 目录树据此显示操作结果提示
      onDone?.(message)
      // 通知已打开的歌单页面重拉数据，并刷新浮层内的歌单计数
      notifyPlaylistsChanged()
      await refreshList()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSubmitting(false)
    }
  }

  // 新建歌单并立即加入当前曲目
  const createAndAdd = async (e: FormEvent) => {
    e.preventDefault()
    const name = newName.trim()
    if (name === '') {
      setError('歌单名称不能为空')
      return
    }
    setSubmitting(true)
    setError('')
    setSuccess('')
    try {
      const created = await createPlaylist(name)
      await addPlaylistItems(created.id, tracks)
      setSuccess(`已创建「${created.name}」并添加`)
      // 新建成功同样属于歌单数据变更：广播后刷新浮层列表
      notifyPlaylistsChanged()
      // 新建成功后收起表单并刷新列表，便于继续添加到其他歌单
      setCreating(false)
      setNewName('')
      await refreshList()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      {/* 遮罩：点击关闭 */}
      <div className="dialog-backdrop" onClick={onClose} />
      <div
        className="add-to-playlist-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={dialogTitle}
      >
        <div className="dialog-header">
          <h2 className="dialog-title">{dialogTitle}</h2>
          <button
            ref={closeRef}
            type="button"
            className="dialog-close"
            aria-label={`关闭${dialogTitle}`}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {/* 错误与成功提示：同时最多显示一条（操作前会互相清空） */}
        {error !== '' && <p className="dialog-error" role="alert">{error}</p>}
        {success !== '' && <p className="dialog-success" role="status">{success}</p>}

        {/* 歌单列表：加载中显示提示，无歌单显示空态 */}
        {playlists === null ? (
          <p className="dialog-loading">歌单加载中…</p>
        ) : playlists.length === 0 ? (
          <p className="dialog-empty">
            {isRemove ? '还没有歌单' : '还没有歌单，先新建一个'}
          </p>
        ) : (
          <ul className="add-to-playlist-list">
            {playlists.map((pl) => (
              <li key={pl.id}>
                <button
                  type="button"
                  className="add-to-playlist-item"
                  disabled={submitting}
                  onClick={() => { void submitTo(pl) }}
                >
                  <span className="add-to-playlist-name">{pl.name}</span>
                  <span className="add-to-playlist-count">{pl.count} 首</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {/* 新建歌单：仅加入模式提供；移除模式不渲染整个底部区域 */}
        {!isRemove && (
          <div className="add-to-playlist-footer">
            {creating ? (
              <form className="playlist-create-form" onSubmit={(e) => { void createAndAdd(e) }}>
                <input
                  className="playlist-name-input"
                  aria-label="新歌单名称"
                  placeholder="歌单名称"
                  maxLength={50}
                  value={newName}
                  onChange={(e) => { setNewName(e.target.value) }}
                  disabled={submitting}
                  autoFocus
                />
                <Button type="submit" disabled={submitting}>
                  {submitting ? '创建中…' : '创建并添加'}
                </Button>
                <Button
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => { setCreating(false); setNewName('') }}
                >
                  取消
                </Button>
              </form>
            ) : (
              <Button
                variant="secondary"
                block
                disabled={submitting}
                onClick={() => { setCreating(true) }}
              >
                新建歌单
              </Button>
            )}
          </div>
        )}
      </div>
    </>
  )
}
