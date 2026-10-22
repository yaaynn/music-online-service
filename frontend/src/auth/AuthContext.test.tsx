// AuthContext 行为测试：启动会话恢复、未登录兜底、登出清理、启动 me() 迟到 401 的竞态
import { describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { AuthProvider, useAuth } from './AuthContext'
import { renderWithProviders } from '../test/helpers'
import { server } from '../test/msw-handlers'

// 测试探针：把 useAuth 的登录态渲染出来，并提供触发登录/登出的按钮
function AuthProbe() {
  const { user, loading, login, logout } = useAuth()
  return (
    <div>
      {/* 加载态与用户名分别渲染，便于断言；未登录渲染为 'null' */}
      {loading ? (
        <p data-testid="auth-state">加载中…</p>
      ) : (
        <p data-testid="auth-state">{user ?? 'null'}</p>
      )}
      {/* 单独暴露用户名：加载中也能观察登录动作是否已写入用户 */}
      <p data-testid="auth-user">{user ?? 'null'}</p>
      <button type="button" onClick={() => { void logout() }}>触发登出</button>
      <button type="button" onClick={() => { void login('alice', 'pw') }}>触发登录</button>
    </div>
  )
}

describe('AuthContext', () => {
  it('TestMeRestore', async () => {
    // me() 返回 200 {username:'alice'} → 启动后登录态恢复为 alice
    renderWithProviders(<AuthProbe />, { user: 'alice' })
    await waitFor(() => {
      expect(screen.getByTestId('auth-state')).toHaveTextContent('alice')
    })
  })

  it('TestStartupRefreshesSession', async () => {
    // 每次启动先调用刷新接口轮换双令牌，再通过 me() 确认登录态
    let refreshCalls = 0
    server.use(
      http.post('*/api/auth/refresh', () => {
        refreshCalls += 1
        return HttpResponse.json({ username: 'alice' })
      }),
    )
    renderWithProviders(<AuthProbe />, { user: 'alice' })
    await waitFor(() => {
      expect(screen.getByTestId('auth-state')).toHaveTextContent('alice')
    })
    expect(refreshCalls).toBe(1)
  })

  it('TestMeFailLoggedOut', async () => {
    // me() 返回 401 → 登录态为 null
    renderWithProviders(<AuthProbe />, { user: null })
    await waitFor(() => {
      expect(screen.getByTestId('auth-state')).toHaveTextContent('null')
    })
  })

  it('TestLogoutClears', async () => {
    // 已登录态下触发登出 → 登录态清空为 null
    renderWithProviders(<AuthProbe />, { user: 'alice' })
    await waitFor(() => {
      expect(screen.getByTestId('auth-state')).toHaveTextContent('alice')
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '触发登出' }))
    await waitFor(() => {
      expect(screen.getByTestId('auth-state')).toHaveTextContent('null')
    })
  })

  it('TestLateMeDoesNotClearFreshLogin', async () => {
    // 启动 me() 挂起：先返回一个受控 Promise，测试稍后自行放行 401
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    server.use(
      http.get('*/api/auth/me', async () => {
        await gate
        return HttpResponse.json({ error: '未登录' }, { status: 401 })
      }),
    )
    // 本用例需在渲染前安装挂起 handler：直接手搭 MemoryRouter + AuthProvider，
    // 避开 renderWithProviders 追加的 me 200 handler 覆盖
    render(
      <MemoryRouter>
        <AuthProvider>
          <AuthProbe />
        </AuthProvider>
      </MemoryRouter>,
    )
    const user = userEvent.setup()
    // me() 挂起期间完成登录：登录态写入 alice（此时 loading 仍为 true）
    await user.click(screen.getByRole('button', { name: '触发登录' }))
    await waitFor(() => {
      expect(screen.getByTestId('auth-user')).toHaveTextContent('alice')
    })
    // 放行启动 me() 的迟到 401：必须忽略该旧请求，不得清除刚登录的会话
    release()
    await waitFor(() => {
      expect(screen.getByTestId('auth-state')).toHaveTextContent('alice')
    })
  })
})
