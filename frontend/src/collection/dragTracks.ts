// 歌单拖拽载荷：音乐库把单曲或整张专辑写入内部 MIME，顶部歌单条读取后加入歌单。
// 采用自定义 MIME 而非 text/plain，确保只接受本站拖拽，外部拖入的内容一律忽略。
import type { PlaylistItemInput } from '../api/collection'

// 拖拽载荷的 MIME 类型：写入端与读取端共用同一常量
export const DRAG_TRACKS_MIME = 'application/x-mos-tracks'

// 写入拖拽载荷：effectAllowed=copy 让系统光标显示为「复制」，不影响源列表
export function writeDragTracks(dataTransfer: DataTransfer, items: PlaylistItemInput[]): void {
  dataTransfer.setData(DRAG_TRACKS_MIME, JSON.stringify(items))
  dataTransfer.effectAllowed = 'copy'
}

// dragover 阶段浏览器不暴露 getData，只能通过 types 判断是否本站拖拽；
// 用它决定是否 preventDefault（否则歌单卡片不会成为合法放置目标）
export function hasDragTracks(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes(DRAG_TRACKS_MIME)
}

// 判断单个解析结果是否是合法的歌曲快照：字段与 PlaylistItemInput 一一对应
function isPlaylistItemInput(value: unknown): value is PlaylistItemInput {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  if (typeof item.path !== 'string' || item.path === '') return false
  return ['name', 'title', 'artist', 'album'].every((key) => typeof item[key] === 'string')
}

// 读取拖拽载荷：无数据、JSON 非法或字段缺失时返回 null，由调用方提示无法识别；
// 数组中混入非法项时只保留合法项，避免一条脏数据导致整次拖拽失效
export function readDragTracks(dataTransfer: DataTransfer): PlaylistItemInput[] | null {
  const raw = dataTransfer.getData(DRAG_TRACKS_MIME)
  if (raw === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    const items = parsed.filter(isPlaylistItemInput)
    return items.length > 0 ? items : null
  } catch {
    return null
  }
}
