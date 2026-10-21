// AuthContext 行为测试：启动会话恢复、未登录兜底、登出清理
import { describe, expect, it } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useAuth } from './AuthContext'
import { renderWithProviders } from '../test/helpers'

// 测试探针：把 useAuth 的登录态渲染出来，并提供触发登出的按钮
function AuthProbe() {
  const { user, loading, logout } = useAuth()
  return (
    <div>
      {/* 加载态与用户名分别渲染，便于断言；未登录渲染为 'null' */}
      {loading ? (
        <p data-testid="auth-state">加载中…</p>
      ) : (
        <p data-testid="auth-state">{user ?? 'null'}</p>
      )}
      <button type="button" onClick={() => { void logout() }}>触发登出</button>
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
})
