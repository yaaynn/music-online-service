// 收藏上下文：一次性加载歌曲/专辑/歌手三类收藏，向整棵布局树提供判重与切换能力。
// 切换采用乐观更新：先改本地状态，请求失败时回滚并展示后端中文消息。
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { errorMessage } from '../api/client'
import { addFavorite, fetchFavorites, favoriteKey, removeFavorite } from '../api/collection'
import type { Favorite, FavoriteKey, FavoriteKind } from '../api/collection'
import { useFilesChanged } from '../files/events'
import { notifyFavoritesChanged, useFavoritesChanged } from './events'

// 可收藏歌曲的最小信息：播放队列 Track 与音乐库曲目都满足该形状
export interface FavoriteTrackTarget {
  path: string
  name: string
  title?: string
}

// 三类收藏的本地缓存，按 kind 分桶便于标签页直接读取
type FavoritesMap = Record<FavoriteKind, Favorite[]>

// 空状态：加载完成前与接口失败时均保持空数组，保证渲染层无需判空
const EMPTY_FAVORITES: FavoritesMap = { track: [], album: [], artist: [] }

// 上下文值形状
interface FavoritesContextValue {
  favorites: FavoritesMap
  loading: boolean
  loadError: string
  actionError: string
  isFavorite(key: FavoriteKey): boolean
  toggleTrack(target: FavoriteTrackTarget): Promise<void>
  toggleAlbum(album: string, artist: string): Promise<void>
  toggleArtist(artist: string): Promise<void>
  refresh(): Promise<void>
  dismissActionError(): void
}

const FavoritesContext = createContext<FavoritesContextValue | null>(null)

// newFavorite 构造一个用于乐观更新的收藏项；path/album/artist 由调用方按类型填充
function newFavorite(
  kind: FavoriteKind,
  fields: Partial<Pick<Favorite, 'path' | 'album' | 'artist' | 'name' | 'title'>>,
): Favorite {
  return {
    kind,
    path: '',
    album: '',
    artist: '',
    name: '',
    title: '',
    // 乐观项使用本地时钟；下次从服务端加载时会被真实时间替换
    addedAt: new Date().toISOString(),
    ...fields,
  }
}

export function FavoritesProvider({ children }: { children: ReactNode }) {
  const [favorites, setFavorites] = useState<FavoritesMap>(EMPTY_FAVORITES)
  // 首次加载状态与加载错误分开保存：加载失败时页面显示错误，操作失败走顶部提示
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')

  // load 并行拉取三类收藏；任一失败都整体视为加载失败（保持上一次成功的数据）
  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const [track, album, artist] = await Promise.all([
        fetchFavorites('track'),
        fetchFavorites('album'),
        fetchFavorites('artist'),
      ])
      setFavorites({ track, album, artist })
    } catch (e) {
      setLoadError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  // 挂载时加载一次；登录态失效由 api 层统一广播，无需在此处理
  useEffect(() => {
    void load()
  }, [load])

  // 文件变更后重新拉取：后端会在改名/移动/删除/恢复时同步改写收藏路径，
  // 其他标签页或设备上的操作需在此处生效
  useFilesChanged(() => { void load() })

  // 收藏变更后重新拉取：其他标签页的 storage 事件与切回页面的跨设备补刷，
  // 都通过收藏信标触发；本页自身操作走乐观更新 + skipLocal，不会重复请求
  useFavoritesChanged(() => { void load() })

  // 已收藏对象的键集合：O(1) 判断 ♥ 是否激活
  const favoriteKeys = useMemo(() => {
    const set = new Set<string>()
    for (const f of favorites.track) set.add(favoriteKey({ kind: 'track', path: f.path }))
    for (const f of favorites.album) set.add(favoriteKey({ kind: 'album', album: f.album, artist: f.artist }))
    for (const f of favorites.artist) set.add(favoriteKey({ kind: 'artist', artist: f.artist }))
    return set
  }, [favorites])

  // runToggle 统一处理乐观更新、请求与失败回滚：
  // update 返回新状态，request 执行真正的接口调用。
  const runToggle = useCallback(async (
    update: (prev: FavoritesMap) => FavoritesMap,
    request: () => Promise<void>,
  ) => {
    // 操作前快照：失败时原样还原，避免手工反向修改漏字段
    const previous = favorites
    setActionError('')
    setFavorites(update)
    try {
      await request()
      // 本页已乐观更新：只写跨标签页信标，其他标签页与切回页面的设备随后重拉
      notifyFavoritesChanged({ skipLocal: true })
    } catch (e) {
      setFavorites(previous)
      setActionError(errorMessage(e))
    }
  }, [favorites])

  // 收藏/取消收藏歌曲
  const toggleTrack = useCallback(async (target: FavoriteTrackTarget) => {
    const active = favoriteKeys.has(favoriteKey({ kind: 'track', path: target.path }))
    await runToggle(
      (prev) => ({
        ...prev,
        track: active
          ? prev.track.filter((f) => f.path !== target.path)
          : [newFavorite('track', {
              path: target.path,
              name: target.name,
              title: target.title ?? '',
            }), ...prev.track],
      }),
      () => (active
        ? removeFavorite({ kind: 'track', path: target.path })
        : addFavorite({
            kind: 'track',
            path: target.path,
            album: '',
            artist: '',
            name: target.name,
            title: target.title ?? '',
          })),
    )
  }, [favoriteKeys, runToggle])

  // 收藏/取消收藏专辑（键为专辑名 + 歌手）
  const toggleAlbum = useCallback(async (album: string, artist: string) => {
    const active = favoriteKeys.has(favoriteKey({ kind: 'album', album, artist }))
    await runToggle(
      (prev) => ({
        ...prev,
        album: active
          ? prev.album.filter((f) => !(f.album === album && f.artist === artist))
          : [newFavorite('album', { album, artist, name: album }), ...prev.album],
      }),
      () => (active
        ? removeFavorite({ kind: 'album', album, artist })
        : addFavorite({
            kind: 'album',
            path: '',
            album,
            artist,
            name: album,
            title: '',
          })),
    )
  }, [favoriteKeys, runToggle])

  // 收藏/取消收藏歌手
  const toggleArtist = useCallback(async (artist: string) => {
    const active = favoriteKeys.has(favoriteKey({ kind: 'artist', artist }))
    await runToggle(
      (prev) => ({
        ...prev,
        artist: active
          ? prev.artist.filter((f) => f.artist !== artist)
          : [newFavorite('artist', { artist, name: artist }), ...prev.artist],
      }),
      () => (active
        ? removeFavorite({ kind: 'artist', artist })
        : addFavorite({
            kind: 'artist',
            path: '',
            album: '',
            artist,
            name: artist,
            title: '',
          })),
    )
  }, [favoriteKeys, runToggle])

  // isFavorite 供按钮判断激活态
  const isFavorite = useCallback(
    (key: FavoriteKey) => favoriteKeys.has(favoriteKey(key)),
    [favoriteKeys],
  )

  // 关闭操作失败提示
  const dismissActionError = useCallback(() => {
    setActionError('')
  }, [])

  const value = useMemo<FavoritesContextValue>(() => ({
    favorites,
    loading,
    loadError,
    actionError,
    isFavorite,
    toggleTrack,
    toggleAlbum,
    toggleArtist,
    refresh: load,
    dismissActionError,
  }), [
    favorites, loading, loadError, actionError,
    isFavorite, toggleTrack, toggleAlbum, toggleArtist, load, dismissActionError,
  ])

  return (
    <FavoritesContext.Provider value={value}>
      {children}
      {/* 操作失败提示：固定在页面顶部，可手动关闭；加载失败由页面自身展示 */}
      {actionError !== '' && (
        <div className="collection-toast" role="alert">
          <span className="collection-toast-text">{actionError}</span>
          <button type="button" className="collection-toast-close" onClick={dismissActionError}>
            关闭
          </button>
        </div>
      )}
    </FavoritesContext.Provider>
  )
}

// 读取收藏上下文；必须在 FavoritesProvider 内使用
export function useFavorites(): FavoritesContextValue {
  const ctx = useContext(FavoritesContext)
  if (!ctx) {
    throw new Error('useFavorites 必须在 FavoritesProvider 内使用')
  }
  return ctx
}
