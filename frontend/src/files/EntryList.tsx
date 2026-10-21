// 条目列表：以表格展示当前目录内容（图标/封面、名称、标签、大小、修改时间与操作）
import { Link } from 'react-router-dom'
import { downloadUrl } from '../api/files'
import type { Entry } from '../api/files'
import { coverUrl, isAudio, isVideo } from '../api/media'

// 播放回调：entry 为被点击的条目，relPath 为其目录相对路径（行为由父组件决定：音频入队/视频模态）
export type OnPlay = (entry: Entry, relPath: string) => void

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

// 操作列：可播放条目渲染"播放"按钮（回调交父组件接线），全部文件渲染下载链接
function renderActions(entry: Entry, relPath: string, onPlay: OnPlay) {
  return (
    <>
      {playable(entry) && (
        <button type="button" className="entry-action" onClick={() => onPlay(entry, relPath)}>
          播放
        </button>
      )}
      <a className="entry-action" href={downloadUrl(relPath)} download>
        下载
      </a>
    </>
  )
}

// 条目列表组件：entries 为当前目录条目；currentPath 用于拼条目相对路径（封面/下载/进入目录）；
// onPlay 为播放按钮回调（由文件页接线到播放器）
export function EntryList({ entries, currentPath, onPlay }: {
  entries: Entry[]
  currentPath: string
  onPlay: OnPlay
}) {
  // 空目录提示
  if (entries.length === 0) {
    return <p className="entry-empty">空目录</p>
  }
  return (
    <table className="entry-table">
      <thead>
        <tr>
          <th className="entry-col-icon" aria-label="类型"></th>
          <th>名称</th>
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
                {/* 目录名可点击进入下级；文件名为纯文本 */}
                {entry.isDir ? (
                  <Link
                    className="entry-name"
                    to={currentPath === '' ? `/files/${entry.name}` : `/files/${currentPath}/${entry.name}`}
                  >
                    {entry.name}
                  </Link>
                ) : (
                  <span className="entry-name">{entry.name}</span>
                )}
              </td>
              <td className="entry-label">{labelOf(entry)}</td>
              {/* 目录大小无意义，显示占位符 */}
              <td className="entry-size">{entry.isDir ? '—' : formatSize(entry.size)}</td>
              <td className="entry-time">{formatTime(entry.modTime)}</td>
              <td className="entry-actions">{entry.isDir ? '—' : renderActions(entry, relPath, onPlay)}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
