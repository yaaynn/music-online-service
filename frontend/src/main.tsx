// 应用入口：挂载 React 根组件，接通浏览器路由与全局样式
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import './styles/global.css'

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    {/* 浏览器历史路由：生产环境由后端静态托管回退 index.html 支持刷新 */}
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
