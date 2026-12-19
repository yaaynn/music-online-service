// 应用设置页测试：读取回填、切换开关提交完整设置对象、服务器地址的桌面/浏览器两种形态。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { SettingsPage } from './SettingsPage'
import type { MosDesktopApi, ServerUrlResult } from '../player/desktop'
import { server } from '../test/msw-handlers'

// 每个用例结束后移除桌面桥接桩，避免影响其他用例对浏览器的判定
afterEach(() => {
  delete window.mosDesktop
})

// 构造最小桌面桥接：只填设置页用到的字段，其余能力按可选类型省略
function desktopWith(overrides: Partial<MosDesktopApi>): MosDesktopApi {
  return {
    isDesktop: true,
    updateLyrics: vi.fn(),
    toggleLyricsWindow: vi.fn(),
    ...overrides,
  } as MosDesktopApi
}

describe('应用设置页', () => {
  it('TestLoadsAndSavesSettings', async () => {
    // 记录 PUT 请求体，验证提交的是完整设置对象
    let saved: { offlineMode: boolean; autoLoadLyrics: boolean } | null = null
    server.use(
      http.get('*/api/settings', () => HttpResponse.json({ offlineMode: false, autoLoadLyrics: true })),
      http.put('*/api/settings', async ({ request }) => {
        const body = await request.json() as { offlineMode: boolean; autoLoadLyrics: boolean }
        saved = body
        return HttpResponse.json(body)
      }),
    )
    render(<SettingsPage />)

    const offline = await screen.findByRole('switch', { name: '离线模式' })
    expect(offline).not.toBeChecked()
    expect(screen.getByRole('switch', { name: '自动加载歌词' })).toBeChecked()

    fireEvent.click(offline)
    await waitFor(() => {
      expect(saved).toEqual({ offlineMode: true, autoLoadLyrics: true })
    })
    expect(offline).toBeChecked()
  })

  it('TestAutoSkipToggleDefaultsOffAndPersistsLocally', async () => {
    render(<SettingsPage />)
    const autoSkip = await screen.findByRole('switch', { name: '无法播放时自动切换下一首' })
    // 默认关闭，开启后写入本地存储且不影响服务端设置
    expect(autoSkip).not.toBeChecked()
    fireEvent.click(autoSkip)
    expect(autoSkip).toBeChecked()
    expect(localStorage.getItem('music-online-auto-skip-unplayable')).toBe('1')
    fireEvent.click(autoSkip)
    expect(autoSkip).not.toBeChecked()
    expect(localStorage.getItem('music-online-auto-skip-unplayable')).toBe('0')
  })

  it('TestServerAddressReadOnlyInBrowser', async () => {
    // 浏览器环境没有桌面桥接：只展示当前来源，不提供输入框与按钮
    render(<SettingsPage />)
    expect(await screen.findByText(window.location.origin)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: '服务器地址' })).toBeNull()
    expect(screen.queryByRole('button', { name: '保存并连接' })).toBeNull()
  })

  it('TestServerAddressSavesInDesktop', async () => {
    // 主进程回填当前地址；保存时提交去除首尾空白的输入值
    const getServerUrl = vi.fn().mockResolvedValue('http://localhost:8080')
    const setServerUrl = vi.fn().mockResolvedValue({
      ok: true,
      url: 'http://192.168.1.10:8080',
    } satisfies ServerUrlResult)
    window.mosDesktop = desktopWith({ getServerUrl, setServerUrl })

    render(<SettingsPage />)

    const input = await screen.findByRole('textbox', { name: '服务器地址' })
    await waitFor(() => { expect(input).toHaveValue('http://localhost:8080') })

    fireEvent.change(input, { target: { value: ' http://192.168.1.10:8080 ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并连接' }))

    await waitFor(() => {
      expect(setServerUrl).toHaveBeenCalledWith('http://192.168.1.10:8080')
    })
    // 成功后展示生效地址与重连提示（页面随后会被主进程重载）
    expect(await screen.findByText('已保存，正在连接新地址…')).toBeInTheDocument()
    expect(input).toHaveValue('http://192.168.1.10:8080')
  })

  it('TestServerAddressShowsValidationError', async () => {
    // 主进程拒绝非法地址时：展示返回的错误文案，输入内容保留便于修正
    const setServerUrl = vi.fn().mockResolvedValue({
      ok: false,
      error: '请输入有效地址，例如 http://192.168.1.10:8080',
    } satisfies ServerUrlResult)
    window.mosDesktop = desktopWith({
      getServerUrl: vi.fn().mockResolvedValue('http://localhost:8080'),
      setServerUrl,
    })

    render(<SettingsPage />)

    const input = await screen.findByRole('textbox', { name: '服务器地址' })
    fireEvent.change(input, { target: { value: 'not-an-address' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并连接' }))

    expect(await screen.findByText('请输入有效地址，例如 http://192.168.1.10:8080')).toBeInTheDocument()
    expect(input).toHaveValue('not-an-address')
  })

  it('TestConnectionTestOnlyProbesWithoutSaving', async () => {
    // 测试连接只探测输入地址，不调用保存；成功后展示结论
    const testServerUrl = vi.fn().mockResolvedValue({
      ok: true,
      message: '连接成功（服务在线，当前未登录）',
    })
    const setServerUrl = vi.fn()
    window.mosDesktop = desktopWith({
      getServerUrl: vi.fn().mockResolvedValue('http://localhost:8080'),
      testServerUrl,
      setServerUrl,
    })

    render(<SettingsPage />)

    const input = await screen.findByRole('textbox', { name: '服务器地址' })
    await waitFor(() => { expect(input).toHaveValue('http://localhost:8080') })
    fireEvent.change(input, { target: { value: ' http://192.168.1.10:8080 ' } })
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))

    expect(await screen.findByText('连接成功（服务在线，当前未登录）')).toBeInTheDocument()
    expect(testServerUrl).toHaveBeenCalledWith('http://192.168.1.10:8080')
    expect(setServerUrl).not.toHaveBeenCalled()
  })

  it('TestConnectionFailureDoesNotBlockSaving', async () => {
    // 测试失败只提示不可达；「保存并连接」仍可用并能提交地址
    const testServerUrl = vi.fn().mockResolvedValue({
      ok: false,
      message: '无法连接：连接被拒绝，服务可能未启动',
    })
    const setServerUrl = vi.fn().mockResolvedValue({
      ok: true,
      url: 'http://127.0.0.1:9999',
    } satisfies ServerUrlResult)
    window.mosDesktop = desktopWith({
      getServerUrl: vi.fn().mockResolvedValue('http://localhost:8080'),
      testServerUrl,
      setServerUrl,
    })

    render(<SettingsPage />)

    const input = await screen.findByRole('textbox', { name: '服务器地址' })
    fireEvent.change(input, { target: { value: 'http://127.0.0.1:9999' } })
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect(await screen.findByText('无法连接：连接被拒绝，服务可能未启动')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '保存并连接' }))
    await waitFor(() => {
      expect(setServerUrl).toHaveBeenCalledWith('http://127.0.0.1:9999')
    })
  })

  it('TestTrustedCertificatesListAndRevoke', async () => {
    // 设置页展示应用内已信任的证书；撤销后立即从列表移除
    const origin = 'https://192.168.1.10:50700'
    const listTrustedCertificates = vi.fn().mockResolvedValue([{
      origin,
      fingerprint: 'AA:BB:CC:DD',
      subject: 'music-online-service',
      issuer: 'music-online-service',
      addedAt: '2026-12-12T08:00:00.000Z',
      expiresAt: 2000000000,
    }])
    const revokeTrustedCertificate = vi.fn().mockResolvedValue({ ok: true })
    window.mosDesktop = desktopWith({
      getServerUrl: vi.fn().mockResolvedValue(origin),
      listTrustedCertificates,
      revokeTrustedCertificate,
    })

    render(<SettingsPage />)

    expect(await screen.findByText(origin)).toBeInTheDocument()
    expect(screen.getByText('AA:BB:CC:DD')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))

    await waitFor(() => {
      expect(revokeTrustedCertificate).toHaveBeenCalledWith(origin)
    })
    await waitFor(() => {
      expect(screen.queryByText(origin)).toBeNull()
    })
  })
})
