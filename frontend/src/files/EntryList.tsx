// 条目列表：以表格展示当前目录内容（复选框、图标/封面、名称、标签、大小、修改时间与操作）
// mode='files' 为常规文件操作（播放/下载/重命名/移动/删除）；mode='trash' 为回收站
// （隐藏播放入口，显示"原路径"列与"恢复"按钮，恢复逻辑经 onRestore 回调由父组件接线）
import { Link } from 'react-router-dom'
import { downloadUrl } from '../api/files'
import type { Entry } from '../api/files'
import { coverUrl, isAudio, isVideo } from '../api/media'

// 播放回调：entry 为被点击的条目，relPath 为其目录相对路径（行为由父组件决定：音频入队/视频模态）
export type OnPlay = (entry: Entry, relPath: string) => void

// 列表展示模式：files = 普通文件操作；trash = 回收站
export type ListMode = 'files' | 'trash'

// 条目图标：目录 📁 / 音频 🎵 / 视频 🎬 / 其他 📄（能力判定与播放同源，均取自 api/media）
function iconOf(entry: Entry): string {
  if (entry.isDir) return '📁'
  if (isAudio(entry.name)) return '🎵'
  if (isVideo(entry.name)) return '🎬'
  return '📄'
}

// 是否可在线播放（音频或视频）：决定操作列是否渲染"播放"按钮
function playable(entry: Entry): boolean {
  return isAudio(entry.name) || isVideo(entry.name)
}

// 标签信息文本：标题 - 歌手 · 专辑（缺失部分跳过）；无标签或非音频显示 "—"
function labelOf(entry: Entry): string {
  const m = entry.media
  if (!m || m.title === '') return '—'
  let text = m.title
  if (m.artist !== '') text += ` - ${m.artist}`
  if (m.album !== '') text += ` · ${m.album}`
  return text
}

// 字节数 → 人类可读大小（B/KB/MB/GB，保留一位小数）
function formatSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`
}

// RFC3339 时间 → 本地短格式；非法时间原样返回兜底
function formatTime(modTime: string): string {
  const date = new Date(modTime)
  if (Number.isNaN(date.getTime())) return modTime
  return date.toLocaleString('zh-CN', { hour12: false })
}

// 计算条目的目录相对路径（拼上当前目录前缀）
function relPathOf(currentPath: string, name: string): string {
  return currentPath === '' ? name : `${currentPath}/${name}`
}

// 目录链接的路由前缀：常规文件页为 /files，回收站为 /trash（进入 .trash 子目录）
function baseOf(mode: ListMode): string {
  return mode === 'trash' ? '/trash' : '/files'
}

// 操作列：trash 模式只显示"恢复"；files 模式按需渲染播放（仅音视频行）、下载（仅文件行）
// 与重命名/移动/删除（仅在父组件传入对应回调时渲染）；行按钮的 aria-label 带条目名，
// 避免与工具栏按钮或其他行的同名按钮在无障碍查询时混淆
function renderActions(entry: Entry, relPath: string, mode: ListMode, handlers: {
  onPlay: OnPlay
  onRename?: (relPath: string) => void
  onMove?: (relPath: string) => void
  onDelete?: (relPath: string) => void
  onRestore?: (relPath: string) => void
}) {
  const { onPlay, onRename, onMove, onDelete, onRestore } = handlers
  // 回收站模式：只渲染"恢复"按钮（回收站内不提供播放/下载等操作），点击经 onRestore 上报父组件
  if (mode === 'trash') {
    return (
      <button
        type="button"
        className="entry-action"
        aria-label={`恢复 ${entry.name}`}
        onClick={() => onRestore?.(relPath)}
      >
        恢复
      </button>
    )
  }
  return (
    <>
      {/* 播放仅对文件开放：目录即使名字带音视频扩展名（如 x.mp3/）也不是媒体，须排除 */}
      {!entry.isDir && playable(entry) && (
        <button type="button" className="entry-action" onClick={() => onPlay(entry, relPath)}>
          播放
        </button>
      )}
      {!entry.isDir && (
        <a className="entry-action" href={downloadUrl(relPath)} download>
          下载
        </a>
      )}
      {onRename && (
        <button type="button" className="entry-action" aria-label={`重命名 ${entry.name}`} onClick={() => onRename(relPath)}>
          重命名
        </button>
      )}
      {onMove && (
        <button type="button" className="entry-action" aria-label={`移动 ${entry.name}`} onClick={() => onMove(relPath)}>
          移动
        </button>
      )}
      {onDelete && (
        <button type="button" className="entry-action" aria-label={`删除 ${entry.name}`} onClick={() => onDelete(relPath)}>
          删除
        </button>
      )}
    </>
  )
}

// 条目列表组件：entries 为当前目录条目；currentPath 用于拼条目相对路径（封面/下载/进入目录/播放）；
// onPlay 为播放按钮回调（由文件页接线到播放器）；selected/onToggleSelect 为多选状态与回调
// （传入 onToggleSelect 才渲染复选框列，勾选状态以相对路径为键由父组件持有）；
// mode 默认 'files'；置为 'trash' 时额外展示"原路径"列，操作列只显示"恢复"按钮
export function EntryList({
  entries,
  currentPath,
  onPlay,
  mode = 'files',
  selected,
  onToggleSelect,
  onRename,
  onMove,
  onDelete,
  onRestore,
}: {
  entries: Entry[]
  currentPath: string
  onPlay: OnPlay
  mode?: ListMode
  selected?: Set<string>
  onToggleSelect?: (relPath: string, checked: boolean) => void
  onRename?: (relPath: string) => void
  onMove?: (relPath: string) => void
  onDelete?: (relPath: string) => void
  onRestore?: (relPath: string) => void
}) {
  // 空目录提示
  if (entries.length === 0) {
    return <p className="entry-empty">空目录</p>
  }
  return (
    <table className="entry-table">
      <thead>
        <tr>
          {/* 复选框列表头：与表体同步，仅在多选模式渲染 */}
          {onToggleSelect && <th className="entry-col-select" aria-label="选择"></th>}
          <th className="entry-col-icon" aria-label="类型"></th>
          <th>名称</th>
          {/* 回收站模式额外展示"原路径"列（条目相对 .trash 的路径） */}
          {mode === 'trash' && <th>原路径</th>}
          <th>标签</th>
          <th>大小</th>
          <th>修改时间</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((entry) => {
          const relPath = relPathOf(currentPath, entry.name)
          return (
            // 音频行附带 data-path，便于播放器相关测试定位
            <tr key={entry.name} data-path={isAudio(entry.name) ? relPath : undefined}>
              {/* 复选框列：勾选状态由父组件持有（以相对路径为键），此处只上报变更 */}
              {onToggleSelect && (
                <td className="entry-col-select">
                  <input
                    type="checkbox"
                    aria-label={`选择 ${entry.name}`}
                    checked={selected?.has(relPath) ?? false}
                    onChange={(e) => onToggleSelect(relPath, e.target.checked)}
                  />
                </td>
              )}
              <td className="entry-col-icon">
                <span className="entry-icon" aria-hidden="true">{iconOf(entry)}</span>
                {/* 有内嵌封面才渲染缩略图；封面地址统一取自 api/media；加载失败时直接隐藏 */}
                {entry.media?.hasCover && (
                  <img
                    className="entry-cover"
                    src={coverUrl(relPath)}
                    alt=""
                    onError={(e) => { e.currentTarget.style.display = 'none' }}
                  />
                )}
              </td>
              <td>
                {/* 目录名可点击进入下级；链接前缀按模式区分（常规文件页 /files、回收站 /trash）；
                    文件名为纯文本 */}
                {entry.isDir ? (
                  <Link
                    className="entry-name"
                    to={currentPath === ''
                      ? `${baseOf(mode)}/${entry.name}`
                      : `${baseOf(mode)}/${currentPath}/${entry.name}`}
                  >
                    {entry.name}
                  </Link>
                ) : (
                  <span className="entry-name">{entry.name}</span>
                )}
              </td>
              {/* 回收站模式的"原路径"列：显示条目相对 .trash 的路径（即被删前的原位置） */}
              {mode === 'trash' && <td className="entry-original-path">{relPath}</td>}
              <td className="entry-label">{labelOf(entry)}</td>
              {/* 目录大小无意义，显示占位符 */}
              <td className="entry-size">{entry.isDir ? '—' : formatSize(entry.size)}</td>
              <td className="entry-time">{formatTime(entry.modTime)}</td>
              <td className="entry-actions">
                {renderActions(entry, relPath, mode, { onPlay, onRename, onMove, onDelete, onRestore })}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
