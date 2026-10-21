// 条目列表：以表格展示当前目录内容（图标/封面、名称、标签、大小、修改时间与操作）
import { Link } from 'react-router-dom'
import { downloadUrl } from '../api/files'
import type { Entry } from '../api/files'

// 音频扩展名集合：决定图标与标签列的展示
const AUDIO_EXTS = ['mp3', 'flac', 'wav', 'm4a', 'ogg', 'aac', 'ape']
// 视频扩展名集合
const VIDEO_EXTS = ['mp4', 'mkv', 'avi', 'mov', 'webm']

// 取文件扩展名（不含点、统一小写；无扩展名返回空串）
function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

// 是否音频文件（目录不算）
function isAudio(entry: Entry): boolean {
  return !entry.isDir && AUDIO_EXTS.includes(extOf(entry.name))
}

// 条目图标：目录 📁 / 音频 🎵 / 视频 🎬 / 其他 📄
function iconOf(entry: Entry): string {
  if (entry.isDir) return '📁'
  const ext = extOf(entry.name)
  if (AUDIO_EXTS.includes(ext)) return '🎵'
  if (VIDEO_EXTS.includes(ext)) return '🎬'
  return '📄'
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

// 封面缩略图地址（仅 hasCover 的音频会用到）
function coverUrlOf(relPath: string): string {
  return `/api/media/cover?path=${encodeURIComponent(relPath)}`
}

// 操作列：播放（具体行为由任务 3 播放器接入）与下载链接；后续任务在此追加更多操作
function renderActions(relPath: string) {
  return (
    <>
      <button type="button" className="entry-action">播放</button>
      <a className="entry-action" href={downloadUrl(relPath)} download>
        下载
      </a>
    </>
  )
}

// 条目列表组件：entries 为当前目录条目；currentPath 用于拼条目相对路径（封面/下载/进入目录）
export function EntryList({ entries, currentPath }: { entries: Entry[]; currentPath: string }) {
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
            // 音频行附带 data-path，便于后续播放器相关测试定位
            <tr key={entry.name} data-path={isAudio(entry) ? relPath : undefined}>
              <td className="entry-col-icon">
                <span className="entry-icon" aria-hidden="true">{iconOf(entry)}</span>
                {/* 有内嵌封面才渲染缩略图；加载失败时直接隐藏 */}
                {entry.media?.hasCover && (
                  <img
                    className="entry-cover"
                    src={coverUrlOf(relPath)}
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
              <td className="entry-actions">{entry.isDir ? '—' : renderActions(relPath)}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
