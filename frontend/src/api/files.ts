// 文件域接口封装与类型定义：目录列表、下载地址等
// 文件相关类型统一定义在本文件，供文件页/回收站等模块复用
import { api } from './client'

// 音频标签信息：有标签但字段缺失时为零值对象（空串/false）
export interface MediaInfo {
  title: string      // 曲目标题
  artist: string     // 艺术家
  album: string      // 专辑
  hasCover: boolean  // 是否内嵌封面图
}

// 目录条目：name 为当前目录下的名称；size 单位字节；modTime 为 RFC3339 时间；
// media 仅音频有（无标签时为零值对象），目录为 null
export interface Entry {
  name: string
  isDir: boolean
  size: number
  modTime: string
  media: MediaInfo | null
}

// 移动操作的单项结果（任务 4 的移动/移入回收站功能使用，此处先行统一定义）
export interface MoveResult {
  src: string        // 原相对路径
  ok: boolean        // 该项是否成功
  finalPath?: string // 成功时的落位路径
  error?: string     // 失败时的中文原因
}

// 列出目录内容：path 为相对路径，'' 表示根目录（此时请求不带 query）
export function listFiles(path: string): Promise<Entry[]> {
  const query = path === '' ? '' : `?path=${encodeURIComponent(path)}`
  return api<Entry[]>(`/api/files${query}`)
}

// 下载地址：相对路径经编码后拼入 query，交给浏览器直接下载
export function downloadUrl(path: string): string {
  return `/api/files/download?path=${encodeURIComponent(path)}`
}
