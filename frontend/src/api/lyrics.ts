// 歌词搜索与关联接口：搜索结果分为已关联 / 本地文件 / 已下载 / 在线四类，
// 绑定后由后端把歌词文件复制进歌词库并记录到 index.json。
import { api } from './client'
import type { LyricLine } from './media'

// 搜索结果类别：bound=已关联，local=库内 .lrc，stored=歌词库内文件，online=在线
export type LyricsResultKind = 'bound' | 'local' | 'stored' | 'online'

// 在线歌词源：local 表示只查本地；auto 表示 LRCLIB 优先、非官方源后备
export type LyricsSource = 'local' | 'auto' | 'netease' | 'qq' | 'kugou' | 'lrclib'

// 单条候选结果
export interface LyricsSearchResult {
  id: string
  kind: LyricsResultKind
  // 在线结果的具体来源；本地结果为空
  source?: LyricsSource
  title: string
  artist: string
  album: string
  duration: number
  synced: boolean
  hasTranslation: boolean
  file: string
  song?: string
  preview: LyricLine[] | null
}

// 搜索响应：warning 表示在线来源失败等非致命提示
export interface LyricsSearchResponse {
  results: LyricsSearchResult[]
  warning?: string
}

// 绑定结果：translated 表示是否同时关联了翻译
export interface LyricsBindResult {
  translated: boolean
}

// 搜索歌词：歌名与歌手分开传参，本地结果始终返回；
// source 选择在线来源，local 时完全不访问外网
export function searchLyrics(
  path: string,
  title: string,
  artist: string,
  source: LyricsSource,
): Promise<LyricsSearchResponse> {
  const params = new URLSearchParams({ path, title, artist, source })
  return api<LyricsSearchResponse>(`/api/lyrics/search?${params.toString()}`)
}

// 把指定搜索结果绑定到歌曲（覆盖旧关联）
export function bindLyrics(song: string, resultId: string): Promise<LyricsBindResult> {
  return api<LyricsBindResult>('/api/lyrics/bind', {
    method: 'POST',
    body: JSON.stringify({ song, resultId }),
  })
}

// 解除歌曲的歌词关联：随后回退到同名 .lrc / 内嵌歌词
export function unbindLyrics(song: string): Promise<void> {
  return api<void>(`/api/lyrics/bind?path=${encodeURIComponent(song)}`, { method: 'DELETE' })
}
