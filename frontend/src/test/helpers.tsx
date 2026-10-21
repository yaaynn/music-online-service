// 测试辅助：渲染组件并包上内存路由与全局 AuthProvider
import type { ReactNode } from 'react'
import { render } from '@testing-library/react'
import type { RenderResult } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { AuthProvider } from '../auth/AuthContext'
import { server } from './msw-handlers'

// 记录内存路由的当前路径，供测试断言导航结果
let currentLocation = '/'

// 读取最近一次渲染的路由路径
export function getTestLocation(): string {
  return currentLocation
}

// 位置探针：随路由变化把最新路径写入 currentLocation
function LocationProbe() {
  const location = useLocation()
  currentLocation = location.pathname
  return null
}

// 渲染组件并包上路由与全局 Provider；user 传 'alice' 表示已登录（mock me 200），null 表示未登录
export function renderWithProviders(
  ui: ReactNode,
  opts?: { route?: string; user?: string | null },
): RenderResult {
  const { route = '/', user = null } = opts ?? {}
  // 按登录态定制 /api/auth/me 的返回：null → 401 未登录；否则返回该用户名
  server.use(
    user === null
      ? http.get('*/api/auth/me', () =>
          HttpResponse.json({ error: '未登录' }, { status: 401 }))
      : http.get('*/api/auth/me', () =>
          HttpResponse.json({ username: user })),
  )
  return render(
    <MemoryRouter initialEntries={[route]}>
      <LocationProbe />
      <AuthProvider>{ui}</AuthProvider>
    </MemoryRouter>,
  )
}
