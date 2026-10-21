// 主布局：左侧导航栏（品牌、文件/回收站入口、当前用户与登出）+ 右侧内容区
import { NavLink, Outlet } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'

export function AppLayout() {
  const { user, logout } = useAuth()
  return (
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
    </div>
  )
}
