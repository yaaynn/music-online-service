// 卡拉 OK 逐字文本：按行内进度把字符分为「已唱 / 未唱」两类。
// 播放页与桌面歌词共用这一份实现，避免两套渲染逻辑产生视觉差异。
interface KaraokeTextProps {
  text: string
  // 行内进度（0~1）；越界会被钳制
  fill: number
  // 字符类名前缀：播放页传 lyrics-char，桌面歌词传 desktop-lyrics-char
  className?: string
}

export function KaraokeText({ text, fill, className = 'lyrics-char' }: KaraokeTextProps) {
  // Array.from 兼容 emoji 等代理对，避免把一个字符拆成两半
  const chars = Array.from(text)
  const ratio = Math.min(1, Math.max(0, fill))
  const sung = Math.round(chars.length * ratio)
  return (
    <>
      {chars.map((ch, index) => (
        <span
          key={index}
          className={index < sung ? `${className} ${className}-sung` : className}
        >
          {ch}
        </span>
      ))}
    </>
  )
}
