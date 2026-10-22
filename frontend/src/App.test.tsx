// 应用路由骨架测试：未登录访问受保护路径重定向 /login；已登录进入主布局
import { describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'
import App from './App'
import { renderWithProviders, getTestLocation } from './test/helpers'

describe('App 路由骨架', () => {
  it('TestRedirectWhenUnauthenticated', async () => {
    // 未登录访问 /files/x → 最终落在 /login
    renderWithProviders(<App />, { route: '/files/x', user: null })
    // 等待重定向完成后登录表单出现
    await screen.findByLabelText('用户名')
    expect(getTestLocation()).toBe('/login')
  })

  it('TestEnterAppWhenAuthed', async () => {
    // 已登录 → 侧栏出现 音乐库/文件/回收站/正在播放/登出
    renderWithProviders(<App />, { route: '/files', user: 'alice' })
    // 等待会话恢复完成后侧栏渲染（链接角色避免与页面占位文本混淆）
    expect(await screen.findByRole('link', { name: '文件' })).toBeInTheDocument()
    // 音乐库入口位于文件之前，且文案固定
    expect(screen.getByRole('link', { name: '音乐库' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '回收站' })).toBeInTheDocument()
    // 侧栏新增全屏播放入口；无当前曲目时链接名仅为基础文案
    expect(screen.getByRole('link', { name: '正在播放' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '登出' })).toBeInTheDocument()
  })
})
