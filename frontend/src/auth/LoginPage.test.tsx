// 登录页交互测试：成功登录跳转 /files；密码错误展示后端中文错误消息；
// 桌面端可在登录前通过折叠面板切换服务器地址。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { LoginPage } from './LoginPage'
import { renderWithProviders, getTestLocation } from '../test/helpers'
import { server } from '../test/msw-handlers'
import type { MosDesktopApi } from '../player/desktop'

// 每个用例结束后移除桌面桥接桩，避免影响其他用例对浏览器环境的判定
afterEach(() => {
  delete window.mosDesktop
})

// 构造最小桌面桥接：只填登录页服务器设置用到的字段
function desktopWith(overrides: Partial<MosDesktopApi>): MosDesktopApi {
  return {
    isDesktop: true,
    updateLyrics: vi.fn(),
    toggleLyricsWindow: vi.fn(),
    ...overrides,
  } as MosDesktopApi
}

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

  it('TestServerSettingsHiddenInBrowser', () => {
    // 浏览器环境的服务地址由访问地址决定，登录页不显示修改入口
    renderWithProviders(<LoginPage />, { route: '/login', user: null })
    expect(screen.queryByText('服务器设置')).toBeNull()
    expect(screen.queryByRole('textbox', { name: '服务器地址' })).toBeNull()
  })

  it('TestServerSettingsSavesInDesktop', async () => {
    // 桌面端回填当前地址，展开后可测试并保存新地址
    const getServerUrl = vi.fn().mockResolvedValue('http://localhost:8080')
    const testServerUrl = vi.fn().mockResolvedValue({ ok: true, message: '连接成功' })
    const setServerUrl = vi.fn().mockResolvedValue({
      ok: true,
      url: 'http://192.168.1.10:8080',
    })
    window.mosDesktop = desktopWith({ getServerUrl, testServerUrl, setServerUrl })

    const user = userEvent.setup()
    renderWithProviders(<LoginPage />, { route: '/login', user: null })

    // 摘要展示主进程持有的真实服务器地址（不是内置页面的回环来源），点击后展开桌面端服务器设置
    expect(await screen.findByText('http://localhost:8080')).toBeInTheDocument()
    expect(screen.queryByText(window.location.origin)).toBeNull()
    await user.click(screen.getByText('服务器设置'))

    const input = await screen.findByRole('textbox', { name: '服务器地址' })
    await waitFor(() => { expect(input).toHaveValue('http://localhost:8080') })

    // 测试连接只探测、不保存
    await user.click(screen.getByRole('button', { name: '测试连接' }))
    await waitFor(() => { expect(testServerUrl).toHaveBeenCalledWith('http://localhost:8080') })
    expect(await screen.findByText('连接成功')).toBeInTheDocument()

    // 保存时去除首尾空白，并展示主进程归一化后的地址
    await user.clear(input)
    await user.type(input, ' http://192.168.1.10:8080 ')
    await user.click(screen.getByRole('button', { name: '保存并连接' }))

    await waitFor(() => {
      expect(setServerUrl).toHaveBeenCalledWith('http://192.168.1.10:8080')
    })
    expect(await screen.findByText('已保存，正在连接新地址…')).toBeInTheDocument()
    expect(input).toHaveValue('http://192.168.1.10:8080')
  })
})
