// 播放器持久化状态：类型定义、形状校验与 localStorage 读写。
// 从 PlayerContext 抽离，供本机快照与服务端快照共用同一套校验规则，
// 避免服务端返回非法数据时把页面状态写坏。
import type { MediaInfo } from '../api/files'

// 播放队列中的单曲：path 用于拼流/封面/下载地址，name 兜底展示，media 为后端解析的标签
export interface Track {
  path: string
  name: string
  media: MediaInfo | null
}

// 播放模式：顺序播放 / 列表循环 / 单曲循环 / 随机播放
export type PlayMode = 'ordered' | 'loop' | 'single' | 'shuffle'

// 持久化快照形状：queue/index/mode/position 为播放状态，
// revision 为服务端版本号（旧本地数据缺失时按 0 处理）
export interface PersistedState {
  queue: Track[]
  index: number
  mode: PlayMode
  position: number
  revision: number
}

// localStorage 持久化键：本机快照与服务端合并都以它为准
export const PLAYER_STORAGE_KEY = 'mos:player'

// 合法的播放模式集合：用于恢复时校验持久化内容
const PLAY_MODES: PlayMode[] = ['ordered', 'loop', 'single', 'shuffle']

// 空状态：解析失败、形状非法或下标越界时统一回退到该值
export function emptyPlayerState(): PersistedState {
  return { queue: [], index: -1, mode: 'ordered', position: 0, revision: 0 }
}

// 校验并规范化标签对象：不合法时返回 null，不影响队列项本身的恢复。
// 持久化格式只强制要求 path/name 为字符串；media 中的 duration 为后加字段，
// 旧本地快照可能缺失，统一补 0（表示未知），保证返回对象始终满足 MediaInfo 类型。
function parseMediaInfo(value: unknown): MediaInfo | null {
  if (typeof value !== 'object' || value === null) return null
  const media = value as Record<string, unknown>
  if (
    typeof media.title !== 'string'
    || typeof media.artist !== 'string'
    || typeof media.album !== 'string'
    || typeof media.hasCover !== 'boolean'
  ) {
    return null
  }
  const duration = typeof media.duration === 'number' && Number.isFinite(media.duration) && media.duration > 0
    ? media.duration
    : 0
  return {
    title: media.title,
    artist: media.artist,
    album: media.album,
    hasCover: media.hasCover,
    duration,
  }
}

// 解析并校验一份播放快照（本地 JSON 或服务端响应）；
// 返回 null 表示形状非法，调用方应保留原状态而不是清空。
export function parsePlayerState(value: unknown): PersistedState | null {
  if (typeof value !== 'object' || value === null) return null
  const { queue, index, mode, position, revision } = value as Record<string, unknown>

  // revision 为可选字段：旧版本地数据没有它，按 0 处理；存在时必须是自然数
  const rev = revision === undefined ? 0 : revision
  if (!Number.isInteger(rev) || (rev as number) < 0) return null

  // 基础形状校验：任一项不合法则整体视为非法
  if (
    !Array.isArray(queue)
    || !Number.isInteger(index)
    || typeof mode !== 'string'
    || !PLAY_MODES.includes(mode as PlayMode)
    || typeof position !== 'number'
    || !Number.isFinite(position)
    || position < 0
  ) {
    return null
  }

  // 队列项校验：每项必须是对象且 path/name 为字符串
  const tracks: Track[] = []
  for (const item of queue) {
    if (typeof item !== 'object' || item === null) return null
    const track = item as Record<string, unknown>
    if (typeof track.path !== 'string' || typeof track.name !== 'string') return null
    tracks.push({
      path: track.path,
      name: track.name,
      media: parseMediaInfo(track.media),
    })
  }

  // 下标合法范围 [-1, queue.length-1]；越界时按空队列处理，但保留模式与 revision
  // Number.isInteger 不是类型守卫，校验通过后显式收窄为 number
  const idx = index as number
  if (idx < -1 || idx >= tracks.length) {
    return { ...emptyPlayerState(), mode: mode as PlayMode, revision: rev as number }
  }

  return {
    queue: tracks,
    index: idx,
    mode: mode as PlayMode,
    position,
    revision: rev as number,
  }
}

// 读取本地快照：任何异常或不合法都按空状态处理，绝不抛错。
export function readPersistedState(): PersistedState {
  try {
    const raw = localStorage.getItem(PLAYER_STORAGE_KEY)
    if (!raw) return emptyPlayerState()
    return parsePlayerState(JSON.parse(raw) as unknown) ?? emptyPlayerState()
  } catch {
    // JSON 损坏或存储不可用时同样按空处理，避免启动即崩溃
    return emptyPlayerState()
  }
}

// 写入本地快照：存储不可用（无痕模式/配额不足）时静默忽略，不影响播放
export function writePersistedState(state: PersistedState): void {
  try {
    localStorage.setItem(PLAYER_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // 写盘失败不阻断播放逻辑
  }
}
