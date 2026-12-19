// 播放器本地持久化状态：类型定义、形状校验与本地读写。
// 只保存播放列表、当前歌曲下标与播放模式；不保存歌曲进度（每次启动从 0 开始）。
// 桌面端经 localStore 写入 userData 文件（回环端口随机，localStorage 无法跨启动保留），
// 浏览器端回退到 localStorage。
import type { MediaInfo } from '../api/files'
import { getLocalItem, setLocalItem } from '../shared/localStore'

// 播放队列中的单曲：path 用于拼流/封面/下载地址，name 兜底展示，media 为后端解析的标签
export interface Track {
  path: string
  name: string
  media: MediaInfo | null
}

// 播放模式：顺序播放 / 列表循环 / 单曲循环 / 随机播放
export type PlayMode = 'ordered' | 'loop' | 'single' | 'shuffle'

// 持久化快照形状：只保留播放列表、当前歌曲下标与模式
export interface PersistedState {
  queue: Track[]
  index: number
  mode: PlayMode
}

// 本地存储键：播放列表与当前歌曲快照
export const PLAYER_STORAGE_KEY = 'mos:player'

// 合法的播放模式集合：用于恢复时校验持久化内容
const PLAY_MODES: PlayMode[] = ['ordered', 'loop', 'single', 'shuffle']

// 空状态：解析失败、形状非法或下标越界时统一回退到该值
export function emptyPlayerState(): PersistedState {
  return { queue: [], index: -1, mode: 'ordered' }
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

// 解析并校验一份播放快照（本地 JSON）；
// 返回 null 表示形状非法，调用方应保留原状态而不是清空。
// 旧版本保存的 position/revision 等字段直接忽略，保证向后兼容。
export function parsePlayerState(value: unknown): PersistedState | null {
  if (typeof value !== 'object' || value === null) return null
  const { queue, index, mode } = value as Record<string, unknown>

  // 基础形状校验：任一项不合法则整体视为非法
  if (
    !Array.isArray(queue)
    || !Number.isInteger(index)
    || typeof mode !== 'string'
    || !PLAY_MODES.includes(mode as PlayMode)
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

  // 下标合法范围 [-1, queue.length-1]；越界时按空队列处理，但保留模式
  // Number.isInteger 不是类型守卫，校验通过后显式收窄为 number
  const idx = index as number
  if (idx < -1 || idx >= tracks.length) {
    return { ...emptyPlayerState(), mode: mode as PlayMode }
  }

  return {
    queue: tracks,
    index: idx,
    mode: mode as PlayMode,
  }
}

// 读取本地快照：任何异常或不合法都按空状态处理，绝不抛错。
export function readPersistedState(): PersistedState {
  try {
    const raw = getLocalItem(PLAYER_STORAGE_KEY)
    if (!raw) return emptyPlayerState()
    return parsePlayerState(JSON.parse(raw) as unknown) ?? emptyPlayerState()
  } catch {
    // JSON 损坏或存储不可用时同样按空处理，避免启动即崩溃
    return emptyPlayerState()
  }
}

// 写入本地快照：存储不可用时静默忽略，不影响播放
export function writePersistedState(state: PersistedState): void {
  try {
    setLocalItem(PLAYER_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // 序列化或写盘失败不阻断播放逻辑
  }
}

// 无法播放时自动切换下一首的本地存储键：属于客户端播放偏好，默认关闭
export const AUTO_SKIP_STORAGE_KEY = 'music-online-auto-skip-unplayable'

// 读取自动跳过开关：仅显式写入 '1' 才视为开启，其余情况一律默认关闭
export function readAutoSkipUnplayable(): boolean {
  return getLocalItem(AUTO_SKIP_STORAGE_KEY) === '1'
}

// 写入自动跳过开关：存储不可用时静默忽略，会话内仍按传入值生效
export function writeAutoSkipUnplayable(enabled: boolean): void {
  setLocalItem(AUTO_SKIP_STORAGE_KEY, enabled ? '1' : '0')
}
