// 文件域接口封装与类型定义：目录列表、下载地址等
// 文件相关类型统一定义在本文件，供文件页/回收站等模块复用
import { api } from './client'

// 音频标签信息：有标签但字段缺失时为零值对象（空串/false）
export interface MediaInfo {
  title: string           // 曲目标题
  artist: string          // 艺术家
  album: string           // 专辑
  trackNumber?: number    // 曲目序号（后端返回；旧本地快照可能缺失，缺失视为未知）
  hasCover: boolean       // 是否内嵌封面图
  duration: number        // 时长（秒）；0 表示未知或格式暂不支持
}

// 目录条目：name 为当前目录下的名称；size 单位字节；modTime 为 RFC3339 时间；
// media 仅音频有（无标签时为零值对象），目录为 null；
// readOnly 表示条目来自只读库（仅限制上传，库内改名/移动/删除照常可用）；
// mount 表示该条目是只读库的虚拟挂载根，不可改名/移动/删除
export interface Entry {
  name: string
  isDir: boolean
  size: number
  modTime: string
  media: MediaInfo | null
  readOnly: boolean
  mount?: boolean
}

// 目录列表结果：entries 为条目数组；readOnly 标记当前目录是否位于只读库，
// 前端据此隐藏"上传"入口（新建文件夹等其他写操作仍然可用）
export interface FileList {
  entries: Entry[]
  readOnly: boolean
}

// 移动操作的单项结果（任务 4 的移动/移入回收站功能使用，此处先行统一定义）
export interface MoveResult {
  src: string        // 原相对路径
  ok: boolean        // 该项是否成功
  finalPath?: string // 成功时的落位路径
  error?: string     // 失败时的中文原因
}

// 列出目录内容：path 为相对路径，'' 表示根目录（此时请求不带 query）。
// 返回 {entries, readOnly}：存储根/可写目录 readOnly=false，只读库内为 true
// （只读库仅限制上传，其他写操作接口在库内同样可用）
export function listFiles(path: string): Promise<FileList> {
  const query = path === '' ? '' : `?path=${encodeURIComponent(path)}`
  return api<FileList>(`/api/files${query}`)
}

// 下载地址：相对路径经编码后拼入 query，交给浏览器直接下载
export function downloadUrl(path: string): string {
  return `/api/files/download?path=${encodeURIComponent(path)}`
}

// 新建目录：path 为新目录的完整相对路径（含新目录名）；目录已存在时后端返回 409
export function mkdir(path: string): Promise<void> {
  return api<void>('/api/files/mkdir', { method: 'POST', body: JSON.stringify({ path }) })
}

// 重命名：path 为原条目的相对路径，newName 为新名称（仅名称、不含路径）；成功返回新相对路径
export function rename(path: string, newName: string): Promise<{ path: string }> {
  return api<{ path: string }>('/api/files/rename', {
    method: 'POST',
    body: JSON.stringify({ path, newName }),
  })
}

// 批量移动：paths 为条目相对路径数组，destDir 为目标目录相对路径；返回逐项移动结果
export function move(paths: string[], destDir: string): Promise<MoveResult[]> {
  return api<MoveResult[]>('/api/files/move', {
    method: 'POST',
    body: JSON.stringify({ paths, destDir }),
  })
}

// 批量移入回收站：paths 为条目相对路径数组；返回逐项移动结果
export function trashFiles(paths: string[]): Promise<MoveResult[]> {
  return api<MoveResult[]>('/api/files/trash', {
    method: 'POST',
    body: JSON.stringify({ paths }),
  })
}

// 回收站列表：以后端 .trash 目录为根列出被删除条目；
// path 为相对 .trash 的路径，'' 表示回收站根（此时请求不带 query）。
// 与 listFiles 同构：返回 Entry 数组，回收站不存在时后端返回 []
export function listTrash(path: string): Promise<Entry[]> {
  const query = path === '' ? '' : `?path=${encodeURIComponent(path)}`
  return api<Entry[]>(`/api/trash${query}`)
}
