// 主布局：左侧导航栏（品牌、音乐库/歌单/收藏/文件/回收站/正在播放入口、当前用户与登出）+ 右侧内容区 + 底部播放条 + 当前播放抽屉；
// 播放器 Provider 包住整个布局，让各页面与底栏共享同一播放器实例；收藏 Provider 向内提供三类收藏状态
import { NavLink, Outlet } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { FavoritesProvider } from '../collection/FavoritesContext'
import { PlaylistSidebar } from '../collection/PlaylistSidebar'
import { PlayerProvider, usePlayer } from '../player/PlayerContext'
import { PlayerBar } from '../player/PlayerBar'
import { QueuePanel } from '../player/QueuePanel'
import { EqualizerProvider } from '../player/EqualizerContext'
import { EqualizerPanel } from '../player/EqualizerPanel'
import { useDesktopBridge } from '../player/desktop'
import { useMediaSession } from '../player/mediaSession'

// 侧栏入参：用户与登出动作由 AppLayout 传入，避免侧栏直接依赖认证上下文
interface SidebarProps {
  user: string | null
  logout: () => Promise<void>
}

// 侧栏子组件：必须在 PlayerProvider 内部渲染，才能读取当前曲目做导航指示
function Sidebar({ user, logout }: SidebarProps) {
  // 当前曲目：仅用于「正在播放」入口内的曲名提示，无曲目时不做指示
  const { current } = usePlayer()
  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        {/* 品牌标识：与 favicon 同一份 SVG，避免两处图形走样 */}
        <img className="sidebar-brand-logo" src="/logo.svg" alt="" aria-hidden="true" />
        <span>家庭云音乐</span>
      </div>
      {/* 歌单快捷列表：位于「音乐库」菜单项上方，曲目行/专辑卡片可直接拖入加入 */}
      <PlaylistSidebar />
      <nav className="sidebar-nav">
        {/* NavLink 自动为当前路径对应的导航项附加 active 类 */}
        {/* 音乐库入口放在文件之前，作为浏览音乐的主入口 */}
        <NavLink to="/library" className="sidebar-link">音乐库</NavLink>
        {/* 歌单：用户自建列表；收藏：歌曲/专辑/歌手三类收藏 */}
        <NavLink to="/playlists" className="sidebar-link">歌单</NavLink>
        <NavLink to="/favorites" className="sidebar-link">收藏</NavLink>
        <NavLink to="/files" className="sidebar-link">文件</NavLink>
        <NavLink to="/trash" className="sidebar-link">回收站</NavLink>
        {/* 标签修复工具入口：修复老 CD 拷贝文件的乱码标签 */}
        <NavLink to="/tools/tagfix" className="sidebar-link">标签修复</NavLink>
        {/* 插件入口：管理 WASM 插件与打开插件自定义页面 */}
        <NavLink to="/plugins" className="sidebar-link">插件</NavLink>
        {/* 全屏播放页入口：有当前曲目时在链接内追加曲名指示 */}
        <NavLink to="/playing" className="sidebar-link">
          正在播放
          {current !== null && (
            <span className="sidebar-now-title">{current.media?.title || current.name}</span>
          )}
        </NavLink>
        {/* 应用设置：离线模式、自动加载歌词等运行时开关 */}
        <NavLink to="/settings" className="sidebar-link">设置</NavLink>
      </nav>
      <div className="sidebar-footer">
        {user !== null && <span className="sidebar-user">{user}</span>}
        {/* 登出后 user 变为 null，外层 RequireAuth 会自动跳转登录页 */}
        <button type="button" className="btn-logout" onClick={() => { void logout() }}>
          登出
        </button>
      </div>
    </aside>
  )
}

// 桌面桥接占位组件：只调用桥接 hook，不渲染任何内容；
// Web 端 hook 内部直接空转，不产生请求或定时器
function DesktopBridge() {
  useDesktopBridge()
  return null
}

// 系统媒体会话占位组件：只调用媒体会话 hook，不渲染任何内容；
// 让系统媒体键（播放/暂停/上一曲/下一曲/停止）作用于同一播放器实例
function MediaSessionBridge() {
  useMediaSession()
  return null
}

export function AppLayout() {
  const { user, logout } = useAuth()
  return (
    // 播放器 Provider：向布局内所有页面与底栏提供播放状态与动作
    <PlayerProvider>
      {/* 收藏 Provider：加载三类收藏并向页面、播放条提供收藏状态 */}
      <FavoritesProvider>
        {/* 均衡器 Provider：在播放器内部挂接 Web Audio 图，向底栏与面板提供设置 */}
        <EqualizerProvider>
          <div className="app-layout">
            {/* 侧栏放在 Provider 内部：其内部的 usePlayer 才能读到当前曲目 */}
            <Sidebar user={user} logout={logout} />
            <main className="app-main">
              {/* 子路由内容区（音乐库/歌单/收藏/文件/回收站/全屏播放页） */}
              <Outlet />
            </main>
            {/* 底部播放条：无播放内容时内部自行不渲染 */}
            <PlayerBar />
            {/* 桌面桥接：仅 Electron 壳内向主进程推送曲目/歌词，Web 端无任何行为 */}
            <DesktopBridge />
            {/* 媒体会话桥接：响应系统媒体键并同步曲目信息到系统媒体面板 */}
            <MediaSessionBridge />
            {/* 当前播放抽屉：全应用唯一实例，由底栏与全屏播放页的按钮共同控制 */}
            <QueuePanel />
            {/* 均衡器面板：全应用唯一实例，由底栏按钮打开 */}
            <EqualizerPanel />
          </div>
        </EqualizerProvider>
      </FavoritesProvider>
    </PlayerProvider>
  )
}
