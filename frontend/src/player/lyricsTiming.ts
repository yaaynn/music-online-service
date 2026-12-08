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

// 取与某行原文对应的翻译文本（播放页与桌面歌词共用同一套匹配规则）：
//   - 翻译行数与原文一致时按行号对应（在线双语歌词通常逐行对齐）；
//   - 行数不一致时按时间就近匹配（容差 1 秒），避免整份翻译被丢弃或错位；
//   - 无翻译或未匹配到时返回 null，展示时只渲染原文行。
export function translationAt(
  translation: LyricLine[],
  lines: LyricLine[],
  index: number,
): string | null {
  if (translation.length === 0 || index < 0 || index >= lines.length) return null
  if (translation.length === lines.length) {
    return translation[index]?.text ?? null
  }
  const time = lines[index].time
  let best = -1
  let bestDiff = 1
  for (let i = 0; i < translation.length; i += 1) {
    const diff = Math.abs(translation[i].time - time)
    if (diff <= bestDiff) {
      best = i
      bestDiff = diff
    }
  }
  return best >= 0 ? translation[best].text : null
}
