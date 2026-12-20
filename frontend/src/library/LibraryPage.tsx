// 音乐库页：展示后端 /api/library 的专辑/歌手聚合结果。
// - 顶部固定标题、统计与「刷新」（刷新请求带 refresh=1，跳过服务端缓存）
// - 「全部 / 专辑 / 歌手 / 目录」四种视图通过页内状态切换，不新增子路由；默认「全部」
// - 专辑/歌手详情同样用页内状态承载，「← 返回」清除选择回到网格或歌手列表
// - 空库展示引导进入文件页上传；接口错误直接展示后端中文消息，不吞错
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { errorMessage } from '../api/client'
import { fetchLibrary } from '../api/library'
import type { LibraryAlbum, LibraryResult, LibraryTrack } from '../api/library'
import type { PlaylistItemInput } from '../api/collection'
import { CoverArt } from '../components/CoverArt'
import { Button } from '../components/Button'
import { AddToPlaylistButton, AddToPlaylistDialog } from '../collection/AddToPlaylist'
import type { PlaylistDialogMode } from '../collection/AddToPlaylist'
import { writeDragTracks } from '../collection/dragTracks'
import { FavoriteAlbumButton, FavoriteArtistButton, FavoriteTrackButton } from '../collection/FavoriteButtons'
import { useFilesChanged } from '../files/events'
import { usePlayer } from '../player/PlayerContext'
import { useCurrentTrackScroll } from '../player/useCurrentTrackScroll'
import { formatTime } from '../player/formatTime'
import type { Track } from '../player/PlayerContext'

// 内容视图：全部歌曲平铺 / 专辑网格 / 歌手列表 / 按目录浏览
type View = 'all' | 'albums' | 'artists' | 'folders'

// 专辑详情选择键：只保存「专辑名 + 歌手」而非对象引用，
// 刷新后从最新的 data.albums 重新派生，避免详情继续展示已被替换或已消失的旧专辑对象
interface AlbumKey {
  album: string
  artist: string
}

// 目录视图中的节点：children 为子目录，directTracks 为直属歌曲，
// totalTracks 含全部子目录，用于文件夹行与「播放全部」的统计
interface DirNode {
  name: string
  path: string
  children: DirNode[]
  directTracks: LibraryTrack[]
  totalTracks: number
}

// 目录树与根节点：树由曲目虚拟路径派生，根节点不渲染为可见行
interface DirTree {
  root: DirNode
}

// 目录与曲目名称排序：数字按大小比较（2 在 10 前），中文按本地排序规则
const nameCollator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })

// 从曲目虚拟路径构建目录树：最后一段是文件名，其余段为目录层级。
// 只读库的「<库名>/」前缀会自然成为顶层目录，与存储根目录并列展示。
function buildDirTree(tracks: LibraryTrack[]): DirTree {
  const root: DirNode = { name: '', path: '', children: [], directTracks: [], totalTracks: 0 }
  const index = new Map<string, DirNode>([['', root]])

  for (const track of tracks) {
    // 过滤空段，兼容异常路径中的开头/连续斜杠；没有文件名时跳过
    const segments = track.path.split('/').filter((segment) => segment !== '')
    if (segments.length === 0) continue
    const dirSegments = segments.slice(0, -1)

    let current = root
    let currentPath = ''
    for (const segment of dirSegments) {
      currentPath = currentPath === '' ? segment : `${currentPath}/${segment}`
      let child = index.get(currentPath)
      if (child === undefined) {
        child = { name: segment, path: currentPath, children: [], directTracks: [], totalTracks: 0 }
        index.set(currentPath, child)
        current.children.push(child)
      }
      current = child
    }
    // 同一路径理论上只出现一次（调用方已按 path 去重），这里仍直接挂到当前目录
    current.directTracks.push(track)
  }

  // 后序遍历：统计含子目录的总曲目数，并按名称排序目录与直属歌曲
  const finalize = (node: DirNode): number => {
    node.children.sort((a, b) => nameCollator.compare(a.name, b.name))
    node.directTracks.sort((a, b) => nameCollator.compare(a.name, b.name))
    let total = node.directTracks.length
    for (const child of node.children) total += finalize(child)
    node.totalTracks = total
    return total
  }
  finalize(root)

  return { root }
}

// 收集目录及其全部子目录的歌曲：直属歌曲在前，再按子目录顺序递归。
// 目录树展示时子目录在前，但入队顺序以「本目录歌曲优先」更符合从当前目录开始听的直觉。
function collectDirTracks(node: DirNode): LibraryTrack[] {
  return [...node.directTracks, ...node.children.flatMap(collectDirTracks)]
}

// 文件夹图标：线性 SVG，与页面其余图标风格一致
function FolderIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />
    </svg>
  )
}

// 目录行右侧箭头：收起时指向右，展开时旋转 90° 指向下
function ChevronRightIcon({ open = false }: { open?: boolean }) {
  return (
    <svg
      className={`library-chevron${open ? ' library-chevron-open' : ''}`}
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M9 5l7 7-7 7" />
    </svg>
  )
}

// 封面组件已提取到 components/CoverArt，音乐库、收藏页与歌单页共用同一实现

// 把音乐库曲目转成歌单条目快照：拖拽加入歌单时复用标签字段
function libraryTrackToItem(track: LibraryTrack): PlaylistItemInput {
  return {
    path: track.path,
    name: track.name,
    title: track.media.title,
    artist: track.media.artist,
    album: track.media.album,
  }
}

// 曲目列表：专辑详情、歌手详情、搜索结果与目录树共用；点击某一行以传入的整组曲目为队列、从该行下标起播。
// 每行右侧提供收藏与「添加到歌单」动作，动作按钮与主播放按钮同级，避免按钮嵌套。
// showMeta 为 true 时在曲名下追加「歌手 · 专辑」，供搜索结果说明命中原因。
// indent 用于目录树中的层级缩进：只移动主按钮内容，右侧动作按钮保持对齐。
function TrackList({
  tracks,
  onPlay,
  showMeta = false,
  indent = 0,
}: {
  tracks: LibraryTrack[]
  onPlay: (index: number) => void
  showMeta?: boolean
  indent?: number
}) {
  // 当前播放曲目：用于高亮当前行并跟随滚动
  const { current } = usePlayer()
  // 列表容器引用：交给跟随滚动 hook 查找当前行
  const listRef = useRef<HTMLDivElement | null>(null)
  // 当前曲在本组曲目中的下标；同一曲目重复出现时以第一个为准
  const currentIndex = current === null ? -1 : tracks.findIndex((t) => t.path === current.path)
  // 切歌或曲目列表变化时，把当前行滚动到可视区
  useCurrentTrackScroll(listRef, current?.path ?? null, tracks)

  return (
    <div className="library-track-list" ref={listRef}>
      {tracks.map((track, index) => (
        <div
          className={`library-track${index === currentIndex ? ' library-track-current' : ''}`}
          key={track.path}
          data-current-track={index === currentIndex ? 'true' : undefined}
        >
          {/* 主按钮：整行点击播放，从当前行起播；同时作为拖拽源，可拖到顶部歌单卡片加入 */}
          <button
            type="button"
            className="library-track-main"
            draggable
            style={indent > 0 ? { paddingLeft: `${8 + indent}px` } : undefined}
            onDragStart={(e) => {
              // 只写入标签快照，不传文件句柄等无法序列化的内容
              writeDragTracks(e.dataTransfer, [libraryTrackToItem(track)])
              // 拖动期间给源行加半透明样式，松手/取消时移除
              e.currentTarget.classList.add('dragging')
            }}
            onDragEnd={(e) => {
              e.currentTarget.classList.remove('dragging')
            }}
            onClick={() => { onPlay(index) }}
          >
            {/* 序号从 1 开始 */}
            <span className="library-track-index">{index + 1}</span>
            {/* 曲名与可选副标题；曲名优先展示标签标题，缺失时回退文件名 */}
            <span className="library-track-text">
              <span className="library-track-name">{track.media.title || track.name}</span>
              {showMeta && (
                <span className="library-track-meta">
                  {track.media.artist || '未知歌手'} · {track.media.album || '未知专辑'}
                </span>
              )}
            </span>
            {/* 时长来自后端标签缓存；未知或格式不支持时显示占位符 */}
            <span className="library-track-duration">
              {track.media.duration > 0 ? formatTime(track.media.duration) : '--:--'}
            </span>
          </button>
          {/* 收藏歌曲 */}
          <FavoriteTrackButton
            track={{ path: track.path, name: track.name, title: track.media.title }}
          />
          {/* 添加到歌单 */}
          <AddToPlaylistButton
            track={{
              path: track.path,
              name: track.name,
              title: track.media.title,
              artist: track.media.artist,
              album: track.media.album,
            }}
          />
        </div>
      ))}
    </div>
  )
}

// 目录树节点：单栏内嵌展开，展开后先列子目录，再列直属歌曲。
// 行尾「⋯」菜单提供目录级操作：全部播放、加入歌单、从歌单移除。
function DirectoryNode({
  node,
  depth,
  expanded,
  menuPath,
  onToggle,
  onMenuToggle,
  onMenuClose,
  onPlayFolder,
  onPlayTrack,
  onAddToPlaylist,
  onRemoveFromPlaylist,
}: {
  node: DirNode
  depth: number
  expanded: Set<string>
  menuPath: string | null
  onToggle: (path: string) => void
  onMenuToggle: (path: string) => void
  onMenuClose: () => void
  onPlayFolder: (node: DirNode) => void
  onPlayTrack: (tracks: LibraryTrack[], start: number) => void
  onAddToPlaylist: (node: DirNode) => void
  onRemoveFromPlaylist: (node: DirNode) => void
}) {
  const isOpen = expanded.has(node.path)
  // 当前目录的菜单是否展开（同一时间只允许一个）
  const menuOpen = menuPath === node.path
  return (
    <div className="library-tree-node">
      {/* 目录行：层级越深缩进越大；缩进只作用于行容器 */}
      <div className="library-tree-row" style={{ paddingLeft: `${10 + depth * 18}px` }}>
        <button
          type="button"
          className="library-tree-toggle"
          aria-expanded={isOpen}
          aria-label={`${isOpen ? '收起' : '展开'} ${node.name}`}
          onClick={() => { onToggle(node.path) }}
        >
          <ChevronRightIcon open={isOpen} />
        </button>
        <span className="library-tree-folder"><FolderIcon /></span>
        {/* 目录名同样可点击展开/收起，扩大点击区域 */}
        <button
          type="button"
          className="library-tree-name"
          title={node.name}
          onClick={() => { onToggle(node.path) }}
        >
          {node.name}
        </button>
        <span className="library-tree-count">{node.totalTracks} 首</span>
        {/* 更多操作：同一时间只展开一个目录的菜单，由 DirectoryView 统一管理 */}
        <div className="library-tree-menu-wrap">
          <button
            type="button"
            className="library-tree-more"
            aria-label={`更多操作 ${node.name}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => { onMenuToggle(node.path) }}
          >
            ⋯
          </button>
          {menuOpen && (
            <div className="library-tree-menu" role="menu" aria-label={`${node.name} 的操作`}>
              <button
                type="button"
                role="menuitem"
                className="library-tree-menu-item"
                onClick={() => { onMenuClose(); onPlayFolder(node) }}
              >
                全部播放
              </button>
              <button
                type="button"
                role="menuitem"
                className="library-tree-menu-item"
                onClick={() => { onMenuClose(); onAddToPlaylist(node) }}
              >
                加入歌单…
              </button>
              {/* 危险操作用红色区分，避免与加入操作混淆 */}
              <button
                type="button"
                role="menuitem"
                className="library-tree-menu-item library-tree-menu-danger"
                onClick={() => { onMenuClose(); onRemoveFromPlaylist(node) }}
              >
                从歌单移除…
              </button>
            </div>
          )}
        </div>
      </div>
      {isOpen && (
        <div className="library-tree-children">
          {node.children.map((child) => (
            <DirectoryNode
              key={child.path}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              menuPath={menuPath}
              onToggle={onToggle}
              onMenuToggle={onMenuToggle}
              onMenuClose={onMenuClose}
              onPlayFolder={onPlayFolder}
              onPlayTrack={onPlayTrack}
              onAddToPlaylist={onAddToPlaylist}
              onRemoveFromPlaylist={onRemoveFromPlaylist}
            />
          ))}
          {/* 直属歌曲：沿用曲目列表的收藏/加歌单/拖拽能力，仅做层级缩进 */}
          {node.directTracks.length > 0 && (
            <TrackList
              tracks={node.directTracks}
              indent={(depth + 1) * 18}
              onPlay={(index) => { onPlayTrack(node.directTracks, index) }}
            />
          )}
        </div>
      )}
    </div>
  )
}

// 目录视图：树形浏览；顶部显示总曲目数与歌单操作结果提示。
function DirectoryView({
  root,
  onPlay,
}: {
  root: DirNode
  onPlay: (tracks: LibraryTrack[], start: number) => void
}) {
  // 已展开目录路径集合：默认全部收起，只展示顶层目录
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  // 当前展开「更多」菜单的目录路径（null 表示没有菜单打开）
  const [menuPath, setMenuPath] = useState<string | null>(null)
  // 歌单操作对话框：记录目标目录与模式（加入 / 移除）
  const [dialog, setDialog] = useState<{ node: DirNode; mode: PlaylistDialogMode } | null>(null)
  // 歌单操作结果提示
  const [notice, setNotice] = useState('')
  // 提示定时器：保证连续操作时只保留最后一次
  const noticeTimerRef = useRef<number | null>(null)

  // 卸载时清理定时器，避免对已卸载组件调用 setState
  useEffect(() => () => {
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
  }, [])

  // 菜单打开期间：点击菜单外区域或按 Esc 收起
  useEffect(() => {
    if (menuPath === null) return
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      // 点击任意目录的菜单区域不在这里关闭：按钮负责切换，菜单项负责执行并关闭
      if (target !== null && target.closest('.library-tree-menu-wrap') !== null) return
      setMenuPath(null)
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuPath(null)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [menuPath])

  // 展开/收起指定目录
  const toggle = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  // 显示操作结果提示，3 秒后自动清空
  const showNotice = (message: string) => {
    setNotice(message)
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => { setNotice('') }, 3000)
  }

  return (
    <div className="library-directory">
      <div className="library-tree-head">
        <span>共 {root.totalTracks} 首歌曲</span>
        {/* 状态提示：屏幕阅读器通过 aria-live 获知歌单操作结果 */}
        <span className="library-tree-notice" role="status" aria-live="polite">{notice}</span>
      </div>
      <div className="library-tree" aria-label="目录树">
        {root.children.map((child) => (
          <DirectoryNode
            key={child.path}
            node={child}
            depth={0}
            expanded={expanded}
            menuPath={menuPath}
            onToggle={toggle}
            onMenuToggle={(path) => {
              setMenuPath((prev) => (prev === path ? null : path))
            }}
            onMenuClose={() => { setMenuPath(null) }}
            onPlayFolder={(node) => { onPlay(collectDirTracks(node), 0) }}
            onPlayTrack={onPlay}
            onAddToPlaylist={(node) => { setDialog({ node, mode: 'add' }) }}
            onRemoveFromPlaylist={(node) => { setDialog({ node, mode: 'remove' }) }}
          />
        ))}
        {/* 存储根下直接存放的歌曲（没有目录层级） */}
        {root.directTracks.length > 0 && (
          <TrackList
            tracks={root.directTracks}
            onPlay={(index) => { onPlay(root.directTracks, index) }}
          />
        )}
      </div>
      {/* 歌单选择对话框：加入模式提交整目录曲目，移除模式按目录路径批量移除 */}
      {dialog !== null && (
        <AddToPlaylistDialog
          mode={dialog.mode}
          prefix={dialog.node.path}
          tracks={dialog.mode === 'add'
            ? collectDirTracks(dialog.node).map(libraryTrackToItem)
            : []}
          onClose={() => { setDialog(null) }}
          onDone={showNotice}
        />
      )}
    </div>
  )
}

// 音乐库页组件
export function LibraryPage() {
  const { play } = usePlayer()
  // 音乐库数据（null 表示首次加载尚未完成）
  const [data, setData] = useState<LibraryResult | null>(null)
  // 请求错误文案（失败时可直接重试刷新）
  const [error, setError] = useState('')
  // 是否有请求在飞：驱动加载提示与刷新按钮的禁用/文案
  const [loading, setLoading] = useState(true)
  // 当前视图：默认「全部」，便于直接浏览整库曲目
  const [view, setView] = useState<View>('all')
  // 专辑详情选择键（null 表示停留在网格）；实际专辑对象每次渲染从 data 派生
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<AlbumKey | null>(null)
  // 歌手详情选中项（null 表示停留在歌手列表）
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null)
  // 搜索关键词：非空时切换为搜索结果视图；清空后回到原来的专辑/歌手视图与详情选择
  const [query, setQuery] = useState('')
  // 请求序号：只接受最新一次请求的结果，避免刷新与首次加载的响应乱序覆盖
  const requestIdRef = useRef(0)

  // 发起一次加载：refresh 为 true 时带 refresh=1 强制后端重新扫描
  const load = useCallback((refresh: boolean) => {
    const id = ++requestIdRef.current
    setLoading(true)
    setError('')
    fetchLibrary(refresh)
      .then((result) => {
        if (id !== requestIdRef.current) return
        setData(result)
        setLoading(false)
      })
      .catch((e: unknown) => {
        if (id !== requestIdRef.current) return
        // ApiError 展示后端中文消息；断网等原生异常统一转为中文网络提示
        setError(errorMessage(e))
        setLoading(false)
      })
  }, [])

  // 挂载时加载一次；卸载时递增序号使迟到的响应不再写入状态
  useEffect(() => {
    load(false)
    return () => {
      requestIdRef.current += 1
    }
  }, [load])

  // 其他标签页/设备完成文件操作后自动重拉；不带 refresh=1，
  // 后端已在文件变化时失效缓存，重拉即可拿到最新扫描结果
  useFilesChanged(() => { load(false) })

  // 从最新数据派生专辑详情：键存在但专辑已消失时得到 null（按网格展示），
  // 专辑仍在但曲目/封面变化时自动使用新对象，避免持有过期引用
  const selectedAlbum = useMemo<LibraryAlbum | null>(() => {
    if (data === null || selectedAlbumKey === null) return null
    return data.albums.find(
      (album) => album.album === selectedAlbumKey.album && album.artist === selectedAlbumKey.artist,
    ) ?? null
  }, [data, selectedAlbumKey])

  // 派生不到专辑时清除选择键，避免键长期停留在失效状态
  useEffect(() => {
    if (selectedAlbumKey !== null && selectedAlbum === null) {
      setSelectedAlbumKey(null)
    }
  }, [selectedAlbumKey, selectedAlbum])

  // 歌手是否仍存在于最新歌手统计中：不存在时详情立即回到歌手列表
  const selectedArtistExists = useMemo(() => {
    if (data === null || selectedArtist === null) return false
    return data.artists.some((artist) => artist.artist === selectedArtist)
  }, [data, selectedArtist])

  // 歌手已消失时清除选择，避免刷新后继续展示过期歌手详情
  useEffect(() => {
    if (selectedArtist !== null && !selectedArtistExists) {
      setSelectedArtist(null)
    }
  }, [selectedArtist, selectedArtistExists])

  // 歌手详情曲目：按专辑名升序筛选该歌手的专辑，再按后端曲目顺序拼接
  const artistTracks = useMemo<LibraryTrack[]>(() => {
    if (data === null || selectedArtist === null) return []
    return data.albums
      .filter((album) => album.artist === selectedArtist)
      .sort((a, b) => (a.album < b.album ? -1 : a.album > b.album ? 1 : 0))
      .flatMap((album) => album.tracks)
  }, [data, selectedArtist])

  // 「全部」视图曲目：按后端专辑顺序展开，并按 path 去重；
  // 同一路径只会属于一张专辑，去重主要用于防御异常聚合结果
  const allTracks = useMemo<LibraryTrack[]>(() => {
    if (data === null) return []
    const seen = new Set<string>()
    const tracks: LibraryTrack[] = []
    for (const album of data.albums) {
      for (const track of album.tracks) {
        if (seen.has(track.path)) continue
        seen.add(track.path)
        tracks.push(track)
      }
    }
    return tracks
  }, [data])

  // 搜索关键词（去空白、小写）：本地过滤，避免为搜索新增后端接口；
  // 音乐库接口已一次返回全量曲目，前端过滤对 20000 首上限足够
  const normalizedQuery = query.trim().toLowerCase()

  // 目录树：由全部曲目路径派生，仅在库数据变化时重建
  const dirTree = useMemo(() => buildDirTree(allTracks), [allTracks])

  // 搜索结果：匹配标题/文件名/歌手/专辑，按 path 去重后按专辑名、文件名排序；
  // 排序保证结果顺序稳定，不随接口返回顺序变化
  const searchResults = useMemo<LibraryTrack[]>(() => {
    if (normalizedQuery === '' || data === null) return []
    const seen = new Set<string>()
    const hits: LibraryTrack[] = []
    for (const album of data.albums) {
      for (const track of album.tracks) {
        if (seen.has(track.path)) continue
        const fields = [track.media.title, track.name, track.media.artist, track.media.album]
        if (!fields.some((field) => field.toLowerCase().includes(normalizedQuery))) continue
        seen.add(track.path)
        hits.push(track)
      }
    }
    return hits.sort((a, b) => {
      const albumA = a.media.album || '未知专辑'
      const albumB = b.media.album || '未知专辑'
      if (albumA !== albumB) return albumA < albumB ? -1 : 1
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    })
  }, [data, normalizedQuery])

  // 把一组音乐库曲目转为播放队列并从指定下标起播
  const playTracks = (tracks: LibraryTrack[], start: number) => {
    const queue: Track[] = tracks.map((track) => ({
      path: track.path,
      name: track.name,
      media: track.media,
    }))
    play(queue, start)
  }

  // 播放全部搜索结果：队列即当前结果集，从第一首起播
  const playSearchResults = () => {
    if (searchResults.length > 0) playTracks(searchResults, 0)
  }

  // 切换视图时清空详情选择，保证切换后落在对应列表/网格
  const switchView = (next: View) => {
    setView(next)
    setSelectedAlbumKey(null)
    setSelectedArtist(null)
  }

  // 空库判定：曲目数为 0 或没有任何专辑分组
  const isEmpty = data !== null && (data.trackCount === 0 || data.albums.length === 0)

  return (
    <div className="library-page">
      {/* 顶部：标题、统计与刷新按钮（请求中禁用并显示「刷新中…」） */}
      <header className="library-header">
        <h1 className="library-title">音乐库</h1>
        <div className="library-header-actions">
          {data !== null && (
            <span className="library-stats">
              {data.albums.length} 张专辑 · {data.trackCount} 首歌曲
            </span>
          )}
          {/* 搜索框：输入即本地过滤，不额外请求；数据未就绪时禁用 */}
          <input
            type="search"
            className="library-search-input"
            aria-label="搜索音乐库"
            placeholder="搜索标题、歌手或专辑"
            value={query}
            onChange={(e) => { setQuery(e.target.value) }}
            disabled={data === null}
          />
          {/* 清除入口：仅在有关键词时出现，清空后恢复原视图 */}
          {query !== '' && (
            <Button
              variant="secondary"
              size="sm"
              aria-label="清除搜索"
              onClick={() => { setQuery('') }}
            >
              清除
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            aria-label="刷新音乐库"
            disabled={loading}
            onClick={() => { load(true) }}
          >
            {loading ? '刷新中…' : '刷新'}
          </Button>
        </div>
      </header>

      {/* 错误分支：直接展示后端中文消息，刷新按钮可重试 */}
      {error !== '' && <p className="library-error">{error}</p>}
      {/* 首次加载分支：请求未返回且无错误时提示 */}
      {data === null && loading && <p className="library-loading">音乐库加载中…</p>}

      {/* 数据就绪分支：空库或正常内容 */}
      {data !== null && (
        isEmpty ? (
          <div className="library-empty">
            <p>音乐库里还没有歌曲</p>
            <Link to="/files">前往文件上传</Link>
          </div>
        ) : (
          <>
            {/* 视图切换：搜索期间隐藏，避免与结果视图混淆；aria-pressed 标识当前项 */}
            {normalizedQuery === '' && (
              <div className="library-views">
                <button
                  type="button"
                  className="library-tab"
                  aria-pressed={view === 'all'}
                  onClick={() => { switchView('all') }}
                >
                  全部
                </button>
                <button
                  type="button"
                  className="library-tab"
                  aria-pressed={view === 'albums'}
                  onClick={() => { switchView('albums') }}
                >
                  专辑
                </button>
                <button
                  type="button"
                  className="library-tab"
                  aria-pressed={view === 'artists'}
                  onClick={() => { switchView('artists') }}
                >
                  歌手
                </button>
                <button
                  type="button"
                  className="library-tab"
                  aria-pressed={view === 'folders'}
                  onClick={() => { switchView('folders') }}
                >
                  目录
                </button>
              </div>
            )}

            {normalizedQuery !== '' ? (
              /* 搜索结果视图：平铺命中曲目，显示副标题说明命中原因与结果数量 */
              <div className="library-search-results">
                <div className="library-search-summary">
                  <span>找到 {searchResults.length} 首歌曲</span>
                  {searchResults.length > 0 && (
                    <Button onClick={playSearchResults}>播放全部</Button>
                  )}
                </div>
                {searchResults.length === 0 ? (
                  <p className="library-search-empty">没有匹配的歌曲</p>
                ) : (
                  <TrackList
                    tracks={searchResults}
                    onPlay={(index) => { playTracks(searchResults, index) }}
                    showMeta
                  />
                )}
              </div>
            ) : view === 'all' ? (
              /* 全部歌曲：整库平铺，复用搜索结果列表样式与单行动作 */
              <div className="library-search-results">
                <div className="library-search-summary">
                  <span>共 {allTracks.length} 首歌曲</span>
                  {allTracks.length > 0 && (
                    <Button onClick={() => { playTracks(allTracks, 0) }}>播放全部</Button>
                  )}
                </div>
                <TrackList
                  tracks={allTracks}
                  onPlay={(index) => { playTracks(allTracks, index) }}
                  showMeta
                />
              </div>
            ) : view === 'folders' ? (
              /* 目录视图：单栏树形展开，支持整目录播放与歌单操作 */
              <DirectoryView root={dirTree.root} onPlay={playTracks} />
            ) : view === 'albums' ? (
              selectedAlbum !== null ? (
                /* 专辑详情：返回、封面/信息/播放全部、曲目列表 */
                <div className="library-detail">
                  <button
                    type="button"
                    className="library-back"
                    onClick={() => { setSelectedAlbumKey(null) }}
                  >
                    ← 返回
                  </button>
                  <div className="library-detail-head">
                    <CoverArt path={selectedAlbum.coverPath} coverClass="library-detail-cover" />
                    <div className="library-detail-info">
                      <h2 className="library-detail-name">{selectedAlbum.album}</h2>
                      <p className="library-detail-artist">{selectedAlbum.artist}</p>
                      <p className="library-detail-count">{selectedAlbum.tracks.length} 首</p>
                    </div>
                    {/* 收藏整张专辑：键为专辑名 + 歌手 */}
                    <FavoriteAlbumButton
                      album={selectedAlbum.album}
                      artist={selectedAlbum.artist}
                      className="library-detail-favorite"
                    />
                    {/* 播放全部：整张专辑作为队列，从第一首开始 */}
                    <Button
                      className="library-play-all"
                      onClick={() => { playTracks(selectedAlbum.tracks, 0) }}
                    >
                      播放全部
                    </Button>
                  </div>
                  <TrackList
                    tracks={selectedAlbum.tracks}
                    onPlay={(index) => { playTracks(selectedAlbum.tracks, index) }}
                  />
                </div>
              ) : (
                /* 专辑网格：每张卡片可点击进入详情 */
                <div className="library-grid">
                  {data.albums.map((album) => (
                    <button
                      type="button"
                      className="library-card"
                      key={JSON.stringify([album.album, album.artist])}
                      draggable
                      onDragStart={(e) => {
                        // 拖动专辑卡片：整张专辑的曲目一次性加入歌单（后端按 path 去重）
                        writeDragTracks(e.dataTransfer, album.tracks.map(libraryTrackToItem))
                        e.currentTarget.classList.add('dragging')
                      }}
                      onDragEnd={(e) => {
                        e.currentTarget.classList.remove('dragging')
                      }}
                      onClick={() => { setSelectedAlbumKey({ album: album.album, artist: album.artist }) }}
                    >
                      <CoverArt path={album.coverPath} coverClass="library-card-cover" />
                      <span className="library-card-name">{album.album}</span>
                      <span className="library-card-artist">{album.artist}</span>
                      <span className="library-card-count">{album.tracks.length} 首</span>
                    </button>
                  ))}
                </div>
              )
            ) : (
              selectedArtist !== null && selectedArtistExists ? (
                /* 歌手详情：返回、歌手名/曲目数/播放全部、该歌手全部曲目 */
                <div className="library-detail">
                  <button
                    type="button"
                    className="library-back"
                    onClick={() => { setSelectedArtist(null) }}
                  >
                    ← 返回
                  </button>
                  <div className="library-detail-head">
                    <div className="library-detail-info">
                      <h2 className="library-detail-name">{selectedArtist}</h2>
                      <p className="library-detail-count">{artistTracks.length} 首</p>
                    </div>
                    {/* 收藏该歌手 */}
                    <FavoriteArtistButton
                      artist={selectedArtist}
                      className="library-detail-favorite"
                    />
                    <Button
                      className="library-play-all"
                      onClick={() => { playTracks(artistTracks, 0) }}
                    >
                      播放全部
                    </Button>
                  </div>
                  <TrackList
                    tracks={artistTracks}
                    onPlay={(index) => { playTracks(artistTracks, index) }}
                  />
                </div>
              ) : (
                /* 歌手列表：名称与曲目数两端对齐，点击进入详情 */
                <div className="library-artist-list">
                  {data.artists.map((artist) => (
                    <button
                      type="button"
                      className="library-artist-item"
                      key={artist.artist}
                      onClick={() => { setSelectedArtist(artist.artist) }}
                    >
                      <span className="library-artist-name">{artist.artist}</span>
                      <span className="library-artist-count">{artist.trackCount} 首</span>
                    </button>
                  ))}
                </div>
              )
            )}
          </>
        )
      )}
    </div>
  )
}
