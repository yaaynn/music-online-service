// 登录页交互测试：成功登录跳转 /files；密码错误展示后端中文错误消息
import { describe, expect, it } from 'vitest'
import { http, HttpResponse } from 'msw'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { LoginPage } from './LoginPage'
import { renderWithProviders, getTestLocation } from '../test/helpers'
import { server } from '../test/msw-handlers'

describe('LoginPage', () => {
  it('TestLoginSuccess', async () => {
    const user = userEvent.setup()
    renderWithProviders(<LoginPage />, { route: '/login', user: null })
    // 填入用户名与密码并提交
    await user.type(screen.getByLabelText('用户名'), 'alice')
    await user.type(screen.getByLabelText('密码'), 'test-password')
    await user.click(screen.getByRole('button', { name: '登录' }))
    // 断言内存路由最终落在 /files
    await waitFor(() => {
      expect(getTestLocation()).toBe('/files')
    })
  })

  it('TestLoginBadPassword', async () => {
    // 覆盖登录 handler：密码错误返回 401 与后端中文消息
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json({ error: '用户名或密码错误' }, { status: 401 })),
    )
    const user = userEvent.setup()
    renderWithProviders(<LoginPage />, { route: '/login', user: null })
    await user.type(screen.getByLabelText('用户名'), 'alice')
    await user.type(screen.getByLabelText('密码'), 'wrong-password')
    await user.click(screen.getByRole('button', { name: '登录' }))
    // 页面必须原样展示后端返回的中文错误消息
    expect(await screen.findByText('用户名或密码错误')).toBeInTheDocument()
  })
})
