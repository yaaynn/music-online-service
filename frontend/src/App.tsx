// 应用路由骨架：登录页 + 受保护的主布局（文件/回收站占位页）
import { Navigate, Route, Routes } from 'react-router-dom'
import { AuthProvider, RequireAuth } from './auth/AuthContext'
import { LoginPage } from './auth/LoginPage'
import { AppLayout } from './layout/AppLayout'

// 文件页占位组件：只显示页面名的最小实现，后续任务替换为真实组件
function FilesPlaceholder() {
  return <div className="page-placeholder">文件</div>
}

// 回收站页占位组件：只显示页面名的最小实现，后续任务替换为真实组件
function TrashPlaceholder() {
  return <div className="page-placeholder">回收站</div>
}

export default function App() {
  return (
    // 全局认证 Provider：向整棵路由树提供登录态
    <AuthProvider>
      <Routes>
        {/* 登录页：无需登录即可访问 */}
        <Route path="/login" element={<LoginPage />} />
        {/* 受保护区域：需登录，统一套用带侧栏的布局 */}
        <Route element={<RequireAuth><AppLayout /></RequireAuth>}>
          <Route path="/files/*" element={<FilesPlaceholder />} />
          <Route path="/trash/*" element={<TrashPlaceholder />} />
        </Route>
        {/* 其余路径一律回到文件页 */}
        <Route path="*" element={<Navigate to="/files" replace />} />
      </Routes>
    </AuthProvider>
  )
}
