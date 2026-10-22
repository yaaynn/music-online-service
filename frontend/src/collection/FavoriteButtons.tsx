// 收藏按钮：♥ 图标 + 激活态，按对象类型封装成歌曲/专辑/歌手三个便捷组件。
// 点击时阻止冒泡，避免在可点击的曲目行/卡片内误触发播放或进入详情。
import { useFavorites } from './FavoritesContext'
import type { FavoriteTrackTarget } from './FavoritesContext'

// 通用收藏按钮：active 控制实心样式与 aria-pressed，label 用于无障碍文案
function FavoriteButton({
  active,
  label,
  onToggle,
  className,
}: {
  active: boolean
  label: string
  onToggle: () => void
  className?: string
}) {
  return (
    <button
      type="button"
      className={`favorite-btn${active ? ' favorite-btn-active' : ''}${className ? ` ${className}` : ''}`}
      aria-pressed={active}
      aria-label={`${active ? '取消收藏' : '收藏'}${label}`}
      title={active ? '取消收藏' : '收藏'}
      onClick={(e) => {
        // 阻止冒泡：不触发所在行的播放/进入详情行为
        e.stopPropagation()
        onToggle()
      }}
    >
      ♥
    </button>
  )
}

// 歌曲收藏按钮：以 path 判重，title/name 作为展示快照提交给后端
export function FavoriteTrackButton({ track, className }: {
  track: FavoriteTrackTarget
  className?: string
}) {
  const { isFavorite, toggleTrack } = useFavorites()
  return (
    <FavoriteButton
      active={isFavorite({ kind: 'track', path: track.path })}
      label="歌曲"
      className={className}
      onToggle={() => { void toggleTrack(track) }}
    />
  )
}

// 专辑收藏按钮：以「专辑名 + 歌手」判重
export function FavoriteAlbumButton({ album, artist, className }: {
  album: string
  artist: string
  className?: string
}) {
  const { isFavorite, toggleAlbum } = useFavorites()
  return (
    <FavoriteButton
      active={isFavorite({ kind: 'album', album, artist })}
      label="专辑"
      className={className}
      onToggle={() => { void toggleAlbum(album, artist) }}
    />
  )
}

// 歌手收藏按钮：以歌手名判重
export function FavoriteArtistButton({ artist, className }: {
  artist: string
  className?: string
}) {
  const { isFavorite, toggleArtist } = useFavorites()
  return (
    <FavoriteButton
      active={isFavorite({ kind: 'artist', artist })}
      label="歌手"
      className={className}
      onToggle={() => { void toggleArtist(artist) }}
    />
  )
}
