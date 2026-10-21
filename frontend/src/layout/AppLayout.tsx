// 主布局：左侧导航栏（品牌、文件/回收站入口、当前用户与登出）+ 右侧内容区 + 底部播放条；
// 播放器 Provider 包住整个布局，让文件页与底栏共享同一播放器实例
import { NavLink, Outlet } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { PlayerProvider } from '../player/PlayerContext'
import { PlayerBar } from '../player/PlayerBar'

export function AppLayout() {
  const { user, logout } = useAuth()
  return (
    // 播放器 Provider：向布局内所有页面与底栏提供播放状态与动作
    <PlayerProvider>
      <div className="app-layout">
        <aside className="sidebar">
          <div className="sidebar-brand">家庭云音乐</div>
          <nav className="sidebar-nav">
            {/* NavLink 自动为当前路径对应的导航项附加 active 类 */}
            <NavLink to="/files" className="sidebar-link">文件</NavLink>
            <NavLink to="/trash" className="sidebar-link">回收站</NavLink>
          </nav>
          <div className="sidebar-footer">
            {user !== null && <span className="sidebar-user">{user}</span>}
            {/* 登出后 user 变为 null，外层 RequireAuth 会自动跳转登录页 */}
            <button type="button" className="btn-logout" onClick={() => { void logout() }}>
              登出
            </button>
          </div>
        </aside>
        <main className="app-main">
          {/* 子路由内容区（文件页/回收站页） */}
          <Outlet />
        </main>
        {/* 底部播放条：无播放内容时内部自行不渲染 */}
        <PlayerBar />
      </div>
    </PlayerProvider>
  )
}
