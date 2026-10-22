// 音乐库接口封装与类型定义：GET /api/library 的响应结构（与后端 scan.go 字段一一对应）
// 专辑按「专辑 + 歌手」聚合，歌手维度只统计曲目数；未打标签的曲目由后端归入未知专辑/未知歌手
import { api } from './client'
import type { MediaInfo } from './files'

// 音乐库中的单首曲目：path 为相对存储根的斜杠路径，name 为文件名，media 为标签信息
export interface LibraryTrack {
  path: string
  name: string
  media: MediaInfo
}

// 一个「专辑 + 歌手」聚合分组：coverPath 为组内第一首有封面曲目的路径，无封面时为 null
export interface LibraryAlbum {
  album: string
  artist: string
  coverPath: string | null
  tracks: LibraryTrack[]
}

// 歌手维度的曲目统计
export interface LibraryArtist {
  artist: string
  trackCount: number
}

// GET /api/library 的完整响应体：scannedAt 为本次扫描完成时间（RFC3339）
export interface LibraryResult {
  scannedAt: string
  trackCount: number
  albums: LibraryAlbum[]
  artists: LibraryArtist[]
}

// 拉取音乐库：refresh 为 true 时带 refresh=1 跳过后端缓存强制重新扫描
// 其余情况请求不带 query，尽量命中服务端的 60 秒进程内缓存
export function fetchLibrary(refresh?: boolean): Promise<LibraryResult> {
  return api<LibraryResult>(refresh ? '/api/library?refresh=1' : '/api/library')
}
