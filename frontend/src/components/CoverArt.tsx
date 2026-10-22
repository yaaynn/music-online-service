// 封面组件：coverPath 为空或图片加载失败时回退为渐变占位（🎵）。
// 失败态只属于当前封面 URL，path 变化时复位，避免上一张的 404 污染下一张。
import { useEffect, useState } from 'react'
import { coverUrl } from '../api/media'

export function CoverArt({ path, coverClass }: { path: string | null; coverClass: string }) {
  // 当前封面 URL 是否加载失败
  const [failed, setFailed] = useState(false)
  // path 变化（换专辑/换曲）时清除上一张的失败标记
  useEffect(() => {
    setFailed(false)
  }, [path])

  if (path === null || failed) {
    return (
      <div className={`${coverClass} library-cover-placeholder`} aria-hidden="true">
        🎵
      </div>
    )
  }
  return (
    <img
      className={coverClass}
      src={coverUrl(path)}
      alt="封面"
      onError={() => { setFailed(true) }}
    />
  )
}
