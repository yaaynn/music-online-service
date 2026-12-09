// 插件列表页测试：列表渲染、启停提交、配置保存。
import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { PluginsPage } from './PluginsPage'
import { server } from '../test/msw-handlers'
import type { PluginInfo } from '../api/plugins'

// 测试用插件信息：一个字符串配置 + 一个动作 + 自定义页面
function demoPlugin(overrides?: Partial<PluginInfo>): PluginInfo {
  return {
    id: 'demo',
    name: '演示插件',
    version: '0.1.0',
    description: '用于测试的插件',
    author: '测试',
    enabled: false,
    permissions: ['http', 'import'],
    allowedHosts: ['*'],
    hasUI: true,
    actions: [{ id: 'run', name: '运行', description: '执行一次' }],
    config: [
      {
        key: 'dir',
        label: '保存目录',
        type: 'string',
        description: '相对存储根',
        default: 'Downloads',
        value: 'Downloads',
      },
    ],
    ...overrides,
  }
}

// 渲染页面并包上路由（卡片内部使用 Link）
function renderPage() {
  return render(
    <MemoryRouter>
      <PluginsPage />
    </MemoryRouter>,
  )
}

describe('插件列表页', () => {
  it('TestListsPluginAndTogglesEnabled', async () => {
    let enabledBody = ''
    server.use(
      http.get('*/api/plugins', () => HttpResponse.json({ plugins: [demoPlugin()] })),
      http.post('*/api/plugins/demo/enable', () => {
        enabledBody = 'enable'
        return HttpResponse.json(demoPlugin({ enabled: true }))
      }),
    )
    renderPage()

    expect(await screen.findByRole('heading', { name: '演示插件' })).toBeInTheDocument()
    // 权限以中文徽标展示
    expect(screen.getByText('网络下载')).toBeInTheDocument()
    expect(screen.getByText('导入文件')).toBeInTheDocument()

    const toggle = screen.getByRole('switch', { name: '启用 演示插件' })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)

    await waitFor(() => { expect(enabledBody).toBe('enable') })
    await waitFor(() => { expect(toggle).toBeChecked() })
    // 启用后卡片提供进入自定义页面的入口
    expect(screen.getByRole('link', { name: '打开插件页面' })).toBeInTheDocument()
  })

  it('TestSavesConfig', async () => {
    let saved: Record<string, unknown> | null = null
    server.use(
      http.get('*/api/plugins', () => HttpResponse.json({ plugins: [demoPlugin()] })),
      http.put('*/api/plugins/demo/config', async ({ request }) => {
        const body = await request.json() as { values: Record<string, unknown> }
        saved = body.values
        return HttpResponse.json(demoPlugin())
      }),
    )
    renderPage()

    const input = await screen.findByRole('textbox', { name: '保存目录' })
    fireEvent.change(input, { target: { value: 'Music/New' } })
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))

    await waitFor(() => { expect(saved).toEqual({ dir: 'Music/New' }) })
    expect(await screen.findByText('配置已保存')).toBeInTheDocument()
  })
})
