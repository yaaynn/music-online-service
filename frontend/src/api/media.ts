// 媒体域接口工具：音频/视频扩展名判定、流/封面地址拼接与歌词查询
// （扩展名清单的全局唯一定义源）
// 注意：清单含前导点且统一小写，判定前先做同样归一化（大小写不敏感）
import { api } from './client'

// 支持在线播放的音频扩展名（与后端流接口能力一致；.ape 由前端 WASM 解码后播放）
export const AUDIO_EXTS = ['.mp3', '.flac', '.ogg', '.oga', '.m4a', '.wav', '.ape']
// 支持在线播放的视频扩展名（mkv 为常用视频容器，一并支持）
export const VIDEO_EXTS = ['.mp4', '.m4v', '.webm', '.mkv']

// 取文件扩展名（含前导点、统一小写；无扩展名返回空串）
function extWithDot(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot).toLowerCase()
}

// 是否音频文件（按扩展名判定，大小写不敏感）
export function isAudio(name: string): boolean {
  return AUDIO_EXTS.includes(extWithDot(name))
}

// 是否视频文件（按扩展名判定，大小写不敏感）
export function isVideo(name: string): boolean {
  return VIDEO_EXTS.includes(extWithDot(name))
}

// 是否 APE（Monkey's Audio）文件：浏览器原生不支持解码，播放器需要走 WASM 解码分支
export function isApe(name: string): boolean {
  return extWithDot(name) === '.ape'
}

// 音频/视频流地址：相对路径经编码后拼入 query。
// 该请求由 <audio>/<video> 标签发起（不带 Authorization 头），
// 鉴权依赖后端下发的 mos_token Cookie 由浏览器对同源请求自动携带
export function streamUrl(path: string): string {
  return `/api/media/stream?path=${encodeURIComponent(path)}`
}

// 视频字幕地址：后端查找与视频同目录同名的 .vtt/.srt，
// 统一转换为 WebVTT 后返回（无字幕时 404）
export function subtitleUrl(path: string): string {
  return `/api/media/subtitle?path=${encodeURIComponent(path)}`
}

// 封面地址（仅 hasCover 的音频使用；无封面时后端返回 404，调用方以 onError 隐藏兜底）
export function coverUrl(path: string): string {
  return `/api/media/cover?path=${encodeURIComponent(path)}`
}

// 同步歌词单行：time 为相对歌曲开头的秒数，text 为该行文本
export interface LyricLine {
  time: number
  text: string
}

// 歌词查询结果：synced 表示行带时间轴；source 标明歌词来源
// （同名 lrc / 音频内嵌 / 已关联歌词 / 无）；translation 仅关联歌词可能提供
export interface LyricsResult {
  synced: boolean
  source: 'lrc' | 'embedded' | 'bound' | 'none'
  lines: LyricLine[]
  translation?: LyricLine[]
}

// 查询指定曲目的歌词：后端保证 lines 已按 time 升序，无歌词时仍返回 200
export function fetchLyrics(path: string): Promise<LyricsResult> {
  return api<LyricsResult>(`/api/media/lyrics?path=${encodeURIComponent(path)}`)
}

// 文件存在性探测超时：网络挂起时也要在有限时间内回落到其他错误分支，不阻塞反馈
const PROBE_TIMEOUT_MS = 3000

// 探测媒体流是否已不存在：HEAD 流地址，404 视为文件被删除/移动。
// 其他状态、网络异常或超时一律按「不是缺失」处理，交给调用方的格式错误兜底，避免误报。
// 音频与视频播放器共用该判定，保证两类媒体的失效提示一致。
export async function probeMissingFile(path: string): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, PROBE_TIMEOUT_MS)
  try {
    const resp = await fetch(streamUrl(path), { method: 'HEAD', signal: controller.signal })
    return resp.status === 404
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

// 探测视频是否有外挂字幕：HEAD 字幕地址，仅 200 视为有字幕。
// 404（无字幕/字幕无效）、其他状态、网络异常或超时一律按无字幕处理，
// 避免字幕探测失败阻塞视频播放或无意义地渲染空 <track>。
export async function probeSubtitle(path: string): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, PROBE_TIMEOUT_MS)
  try {
    const resp = await fetch(subtitleUrl(path), { method: 'HEAD', signal: controller.signal })
    return resp.status === 200
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
