// 收藏页：歌曲 / 专辑 / 歌手三个标签页，支持逐条播放与整组播放。
// 专辑与歌手收藏只保存名称快照，播放时按需拉取音乐库解析出曲目路径。
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { errorMessage } from '../api/client'
import { fetchLibrary } from '../api/library'
import type { LibraryResult, LibraryTrack } from '../api/library'
import { CoverArt } from '../components/CoverArt'
import { usePlayer } from '../player/PlayerContext'
import type { Track } from '../player/PlayerContext'
import { AddToPlaylistButton } from './AddToPlaylist'
import { FavoriteTrackButton, FavoriteAlbumButton, FavoriteArtistButton } from './FavoriteButtons'
import { useFavorites } from './FavoritesContext'
import { favoriteToTrack } from './queue'

// 标签页键：与收藏类型一致
type Tab = 'track' | 'album' | 'artist'

// 标签页中文名
const TAB_LABELS: Record<Tab, string> = {
  track: '歌曲',
  album: '专辑',
  artist: '歌手',
}

// 音乐库曲目 → 播放队列曲目
function libraryToTrack(track: LibraryTrack): Track {
  return { path: track.path, name: track.name, media: track.media }
}

export function FavoritesPage() {
  const { favorites, loading, loadError, refresh } = useFavorites()
  const { play } = usePlayer()
  // 当前标签页：默认歌曲
  const [tab, setTab] = useState<Tab>('track')
  // 音乐库数据：专辑/歌手标签页需要用它解析曲目路径
  const [library, setLibrary] = useState<LibraryResult | null>(null)
  const [libraryLoading, setLibraryLoading] = useState(false)
  const [libraryError, setLibraryError] = useState('')

  // 按需加载音乐库；失败后展示错误与重试入口，不自动循环重试
  const loadLibrary = useCallback(async () => {
    setLibraryLoading(true)
    setLibraryError('')
    try {
      setLibrary(await fetchLibrary())
    } catch (e) {
      setLibraryError(errorMessage(e))
    } finally {
      setLibraryLoading(false)
    }
  }, [])

  useEffect(() => {
    // 歌曲标签页不需要音乐库；已有数据或正在加载/失败时不重复请求
    if (tab === 'track') return
    if (library !== null || libraryLoading || libraryError !== '') return
    void loadLibrary()
  }, [tab, library, libraryLoading, libraryError, loadLibrary])

  // 歌曲收藏的完整播放队列
  const trackQueue = useMemo(() => favorites.track.map(favoriteToTrack), [favorites.track])

  // 按「专辑名 + 歌手」在音乐库中找曲目
  const albumTracks = useCallback((album: string, artist: string): LibraryTrack[] => {
    if (library === null) return []
    return library.albums.find((a) => a.album === album && a.artist === artist)?.tracks ?? []
  }, [library])

  // 按歌手在音乐库中聚合曲目（专辑名升序，与音乐库页口径一致）
  const artistTracks = useCallback((artist: string): LibraryTrack[] => {
    if (library === null) return []
    return library.albums
      .filter((a) => a.artist === artist)
      .sort((a, b) => (a.album < b.album ? -1 : a.album > b.album ? 1 : 0))
      .flatMap((a) => a.tracks)
  }, [library])

  // 当前标签页的收藏数量
  const currentItems = favorites[tab]

  return (
    <div className="favorites-page">
      {/* 顶部：标题与总数 */}
      <header className="collections-header">
        <div>
          <h1 className="collections-title">收藏</h1>
          <p className="collections-subtitle">
            歌曲 {favorites.track.length} · 专辑 {favorites.album.length} · 歌手 {favorites.artist.length}
          </p>
        </div>
        {/* 歌曲标签页提供整组播放 */}
        {tab === 'track' && favorites.track.length > 0 && (
          <button
            type="button"
            className="btn-primary"
            onClick={() => { play(trackQueue, 0) }}
          >
            播放全部
          </button>
        )}
      </header>

      {/* 标签页：aria-pressed 标识当前项，样式复用音乐库的切换按钮 */}
      <div className="library-views">
        {(Object.keys(TAB_LABELS) as Tab[]).map((key) => (
          <button
            key={key}
            type="button"
            className="library-tab"
            aria-pressed={tab === key}
            onClick={() => { setTab(key) }}
          >
            {TAB_LABELS[key]}
          </button>
        ))}
      </div>

      {/* 收藏数据加载错误：提供重试入口 */}
      {loadError !== '' && (
        <p className="collections-error" role="alert">
          {loadError}
          <button type="button" className="btn-toolbar collections-retry" onClick={() => { void refresh() }}>
            重试
          </button>
        </p>
      )}
      {/* 首次加载提示：仅在当前标签页无数据时展示，避免覆盖已有内容 */}
      {loading && currentItems.length === 0 && loadError === '' && (
        <p className="collections-loading">收藏加载中…</p>
      )}

      {/* 专辑/歌手标签页需要音乐库解析曲目：展示加载与错误状态 */}
      {tab !== 'track' && libraryLoading && (
        <p className="collections-loading">正在解析音乐库…</p>
      )}
      {tab !== 'track' && libraryError !== '' && (
        <p className="collections-error" role="alert">
          {libraryError}
          <button type="button" className="btn-toolbar collections-retry" onClick={() => { void loadLibrary() }}>
            重试
          </button>
        </p>
      )}

      {/* 空态：按标签页给出对应文案 */}
      {!loading && loadError === '' && currentItems.length === 0 && (
        <p className="collections-empty">
          还没有收藏的{TAB_LABELS[tab]}
        </p>
      )}

      {/* 歌曲标签页 */}
      {tab === 'track' && favorites.track.length > 0 && (
        <div className="favorites-track-list">
          {favorites.track.map((f, index) => {
            const title = f.title || f.name
            return (
              <div className="favorites-track" key={f.path}>
                <button
                  type="button"
                  className="favorites-track-main"
                  onClick={() => { play(trackQueue, index) }}
                >
                  <span className="playlist-track-index">{index + 1}</span>
                  <span className="playlist-track-title">{title}</span>
                </button>
                <FavoriteTrackButton track={{ path: f.path, name: f.name, title: f.title }} />
                <AddToPlaylistButton track={{
                  path: f.path,
                  name: f.name,
                  title: f.title,
                  artist: '',
                  album: '',
                }} />
              </div>
            )
          })}
        </div>
      )}

      {/* 专辑标签页：封面与名称来自快照，曲目数与播放能力来自音乐库 */}
      {tab === 'album' && favorites.album.length > 0 && (
        <div className="favorites-card-list">
          {favorites.album.map((f) => {
            const tracks = albumTracks(f.album, f.artist)
            const cover = library?.albums.find(
              (a) => a.album === f.album && a.artist === f.artist,
            )?.coverPath ?? null
            return (
              <div className="favorites-card" key={`${f.album}\u0000${f.artist}`}>
                <CoverArt path={cover} coverClass="favorites-card-cover" />
                <div className="favorites-card-info">
                  <span className="favorites-card-name">{f.album}</span>
                  <span className="favorites-card-sub">{f.artist} · {tracks.length} 首</span>
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={tracks.length === 0}
                  onClick={() => { play(tracks.map(libraryToTrack), 0) }}
                >
                  播放全部
                </button>
                <FavoriteAlbumButton album={f.album} artist={f.artist} />
              </div>
            )
          })}
        </div>
      )}

      {/* 歌手标签页 */}
      {tab === 'artist' && favorites.artist.length > 0 && (
        <div className="favorites-card-list">
          {favorites.artist.map((f) => {
            const tracks = artistTracks(f.artist)
            return (
              <div className="favorites-card" key={f.artist}>
                <span className="favorites-artist-avatar" aria-hidden="true">🎤</span>
                <div className="favorites-card-info">
                  <span className="favorites-card-name">{f.artist}</span>
                  <span className="favorites-card-sub">{tracks.length} 首</span>
                </div>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={tracks.length === 0}
                  onClick={() => { play(tracks.map(libraryToTrack), 0) }}
                >
                  播放全部
                </button>
                <FavoriteArtistButton artist={f.artist} />
              </div>
            )
          })}
        </div>
      )}

      {/* 空页引导：三页均空时提供去音乐库收藏的入口 */}
      {!loading && loadError === ''
        && favorites.track.length === 0
        && favorites.album.length === 0
        && favorites.artist.length === 0 && (
        <p className="collections-hint">
          在 <Link to="/library">音乐库</Link> 点击 ♥ 即可收藏歌曲、专辑或歌手
        </p>
      )}
    </div>
  )
}
