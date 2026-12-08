// 歌单与收藏接口封装及类型定义：与后端 internal/collection 的 JSON 字段一一对应。
// 歌单按账号隔离、服务端持久化；收藏支持歌曲 / 专辑 / 歌手三类。
import { api } from './client'

// 歌单摘要：count 为条目数量，时间为 RFC3339 字符串
export interface PlaylistSummary {
  id: number
  name: string
  count: number
  createdAt: string
  updatedAt: string
}

// 歌单条目：保存加入时的元数据快照，path 为相对存储根的斜杠路径
export interface PlaylistItem {
  id: number
  path: string
  name: string
  title: string
  artist: string
  album: string
}

// 歌单详情：摘要 + 按加入顺序排列的条目
export interface PlaylistDetail extends PlaylistSummary {
  items: PlaylistItem[]
}

// 批量加曲的入参：id/顺序由服务端生成，前端只提交展示快照
export type PlaylistItemInput = Omit<PlaylistItem, 'id'>

// 收藏类型：与后端 kind 取值一致
export type FavoriteKind = 'track' | 'album' | 'artist'

// 收藏条目：kind=track 时 path 有效，kind=album 时 album(+artist) 有效，kind=artist 时 artist 有效
export interface Favorite {
  kind: FavoriteKind
  path: string
  album: string
  artist: string
  name: string
  title: string
  addedAt: string
}

// 新增收藏的入参（addedAt 由服务端生成）
export type FavoriteInput = Omit<Favorite, 'addedAt'>

// 收藏对象的键：删除与本地判重都只使用与类型相关的字段
export interface FavoriteKey {
  kind: FavoriteKind
  path?: string
  album?: string
  artist?: string
}

// 专辑键：专辑名 + 歌手共同唯一（与音乐库聚合口径一致）
export function albumKey(album: string, artist: string): string {
  // 使用不可能出现在标签中的空字符分隔，避免拼接歧义
  return `${album}\u0000${artist}`
}

// 收藏对象的稳定键：用于 Set 判重与 React key
export function favoriteKey(key: FavoriteKey): string {
  switch (key.kind) {
    case 'track': return `track\u0000${key.path ?? ''}`
    case 'album': return `album\u0000${albumKey(key.album ?? '', key.artist ?? '')}`
    case 'artist': return `artist\u0000${key.artist ?? ''}`
  }
}

// GET /api/playlists：当前账号的全部歌单（后端按最近更新在前排序）
export async function fetchPlaylists(): Promise<PlaylistSummary[]> {
  const res = await api<{ playlists: PlaylistSummary[] }>('/api/playlists')
  return res.playlists
}

// POST /api/playlists：新建歌单；重名时后端返回 409 中文消息
export function createPlaylist(name: string): Promise<PlaylistSummary> {
  return api<PlaylistSummary>('/api/playlists', {
    method: 'POST',
    body: JSON.stringify({ name }),
  })
}

// GET /api/playlists/{id}：歌单详情（摘要 + 条目）
export function fetchPlaylist(id: number): Promise<PlaylistDetail> {
  return api<PlaylistDetail>(`/api/playlists/${id}`)
}

// PATCH /api/playlists/{id}：重命名歌单，返回最新摘要
export function renamePlaylist(id: number, name: string): Promise<PlaylistSummary> {
  return api<PlaylistSummary>(`/api/playlists/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
}

// DELETE /api/playlists/{id}：删除歌单及其条目
export async function deletePlaylist(id: number): Promise<void> {
  await api<{ message: string }>(`/api/playlists/${id}`, { method: 'DELETE' })
}

// POST /api/playlists/{id}/items：批量加曲（重复路径由后端跳过），返回最新详情
export function addPlaylistItems(id: number, items: PlaylistItemInput[]): Promise<PlaylistDetail> {
  return api<PlaylistDetail>(`/api/playlists/${id}/items`, {
    method: 'POST',
    body: JSON.stringify({ items }),
  })
}

// DELETE /api/playlists/{id}/items/{itemId}：移除单曲，返回最新详情
export function removePlaylistItem(id: number, itemId: number): Promise<PlaylistDetail> {
  return api<PlaylistDetail>(`/api/playlists/${id}/items/${itemId}`, { method: 'DELETE' })
}

// 按目录批量移除的响应：removed 为实际删除数量，playlist 为删除后的详情
export interface RemoveByPrefixResult {
  removed: number
  playlist: PlaylistDetail
}

// DELETE /api/playlists/{id}/items?prefix=目录：一次移除目录（含子目录）下的全部条目
export function removePlaylistItemsByPrefix(id: number, prefix: string): Promise<RemoveByPrefixResult> {
  const params = new URLSearchParams({ prefix })
  return api<RemoveByPrefixResult>(`/api/playlists/${id}/items?${params.toString()}`, {
    method: 'DELETE',
  })
}

// GET /api/favorites?kind=...：按类型查询收藏列表
export async function fetchFavorites(kind: FavoriteKind): Promise<Favorite[]> {
  const res = await api<{ items: Favorite[] }>(`/api/favorites?kind=${kind}`)
  return res.items
}

// PUT /api/favorites：新增收藏（重复收藏幂等）
export async function addFavorite(input: FavoriteInput): Promise<void> {
  await api<{ message: string }>('/api/favorites', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

// DELETE /api/favorites：取消收藏（对象不存在也视为成功）
export async function removeFavorite(key: FavoriteKey): Promise<void> {
  // 只传与类型相关的键字段，服务端按同一口径归一化
  const params = new URLSearchParams({ kind: key.kind })
  if (key.path) params.set('path', key.path)
  if (key.album) params.set('album', key.album)
  if (key.artist) params.set('artist', key.artist)
  await api<{ message: string }>(`/api/favorites?${params.toString()}`, { method: 'DELETE' })
}
