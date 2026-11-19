// 卡拉 OK 逐字进度的行内时间计算：播放页歌词与桌面歌词窗共用同一套规则，
// 避免两处填充速度不一致。标准 LRC 只有整行时间戳，这里按“行起始 → 行结束”
// 线性插值；遇到超长间奏时按字数估算填充窗口，防止进度在间奏里缓慢爬行。
import type { LyricLine } from '../api/media'

// 填充窗口上限：超过 12 秒的间隔（间奏）只填到估算时长，之后保持整行高亮
const MAX_FILL_SECONDS = 12
// 每个字符的估算演唱时长（秒）
const SECONDS_PER_CHAR = 0.3
// 填充窗口下限：短句也保留可感知的逐字过程
const MIN_FILL_SECONDS = 1.5

// 计算某行的「填充结束时间」：
//   - 通常取下一行时间；
//   - 末行取曲目总时长（未知时按字数估算）；
//   - 与下一行间隔过大时，按字数估算封顶，避免进度长时间停在半行。
export function lineEndTime(lines: LyricLine[], index: number, duration: number): number {
  if (index < 0 || index >= lines.length) return 0
  const start = lines[index].time
  const next = index + 1 < lines.length ? lines[index + 1].time : duration
  const gap = next - start
  const estimate = Math.min(
    MAX_FILL_SECONDS,
    Math.max(MIN_FILL_SECONDS, Array.from(lines[index].text).length * SECONDS_PER_CHAR),
  )
  if (gap <= 0) {
    // 末行且总时长未知：用估算窗口，填满后保持高亮
    return start + estimate
  }
  return start + Math.min(gap, estimate)
}

// 计算当前行已唱比例（0~1）：早于行起始为 0，超过填充结束为 1。
export function lineProgress(position: number, start: number, end: number): number {
  if (!(end > start)) {
    return position >= start ? 1 : 0
  }
  const ratio = (position - start) / (end - start)
  return Math.min(1, Math.max(0, ratio))
}
