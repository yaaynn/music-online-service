// 媒体域接口工具：音频/视频扩展名判定与流/封面地址拼接（扩展名清单的全局唯一定义源）
// 注意：清单含前导点且统一小写，判定前先做同样归一化（大小写不敏感）

// 支持在线播放的音频扩展名（与后端流接口能力一致）
export const AUDIO_EXTS = ['.mp3', '.flac', '.ogg', '.oga', '.m4a', '.wav']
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

// 音频/视频流地址：相对路径经编码后拼入 query。
// 该请求由 <audio>/<video> 标签发起（不带 Authorization 头），
// 鉴权依赖后端下发的 mos_token Cookie 由浏览器对同源请求自动携带
export function streamUrl(path: string): string {
  return `/api/media/stream?path=${encodeURIComponent(path)}`
}

// 封面地址（仅 hasCover 的音频使用；无封面时后端返回 404，调用方以 onError 隐藏兜底）
export function coverUrl(path: string): string {
  return `/api/media/cover?path=${encodeURIComponent(path)}`
}
