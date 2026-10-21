// 目录浏览页测试：条目渲染、URL→请求同步、面包屑导航、特殊字符文件名、空目录与错误分支
import { describe, expect, it } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { FilesPage } from './FilesPage'
import { renderWithProviders, getTestLocation } from '../test/helpers'
import { server } from '../test/msw-handlers'

// 在指定 /files 子路径下以已登录状态渲染文件页
// （MemoryRouter 内挂通配路由，让 useParams 能解析出目录相对路径）
function renderFilesPage(route: string) {
  return renderWithProviders(
    <Routes>
      <Route path="/files/*" element={<FilesPage />} />
    </Routes>,
    { route, user: 'alice' },
  )
}

// 覆盖目录列表接口，并把每次请求携带的 path query 收集进数组（供 URL 同步断言）
function trackListPaths(): string[] {
  const paths: string[] = []
  server.use(
    http.get('*/api/files', ({ request }) => {
      // searchParams 自动完成百分号解码，断言的是语义上的路径值
      paths.push(new URL(request.url).searchParams.get('path') ?? '')
      return HttpResponse.json([])
    }),
  )
  return paths
}

describe('目录浏览页', () => {
  it('TestRendersEntries', async () => {
    // 返回一个目录 + 一个带完整标签的音频
    server.use(
      http.get('*/api/files', () =>
        HttpResponse.json([
          { name: 'music', isDir: true, size: 0, modTime: '2026-01-01T00:00:00Z', media: null },
          {
            name: 'a.mp3',
            isDir: false,
            size: 1024,
            modTime: '2026-01-01T00:00:00Z',
            media: { title: '标题X', artist: '歌手Y', album: '专辑Z', hasCover: false },
          },
        ])),
    )
    renderFilesPage('/files')
    // 目录名、文件名、标签信息（标题 - 歌手 · 专辑）与人类可读大小都应出现在列表中
    expect(await screen.findByText('music')).toBeInTheDocument()
    expect(screen.getByText('a.mp3')).toBeInTheDocument()
    expect(screen.getByText('标题X - 歌手Y · 专辑Z')).toBeInTheDocument()
    expect(screen.getByText('1.0 KB')).toBeInTheDocument()
  })

  it('TestUrlSyncDirect', async () => {
    // 直接以深层路径进入：列表请求的 path query 必须等于 URL 通配段 a/b
    const paths = trackListPaths()
    renderFilesPage('/files/a/b')
    await waitFor(() => expect(paths).toEqual(['a/b']))
  })

  it('TestBreadcrumbNavigation', async () => {
    const paths = trackListPaths()
    renderFilesPage('/files/a/b')
    // 等首次请求完成后，点击面包屑中的 a
    await waitFor(() => expect(paths).toEqual(['a/b']))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'a' }))
    // 路由变为 /files/a，并以 path=a 重新请求列表
    await waitFor(() => expect(getTestLocation()).toBe('/files/a'))
    await waitFor(() => expect(paths).toEqual(['a/b', 'a']))
  })

  it('TestSpecialCharsName', async () => {
    // 文件名含引号与空格：应原样渲染且页面无异常
    server.use(
      http.get('*/api/files', () =>
        HttpResponse.json([
          {
            name: '歌 "曲".mp3',
            isDir: false,
            size: 2048,
            modTime: '2026-01-01T00:00:00Z',
            media: { title: '', artist: '', album: '', hasCover: false },
          },
        ])),
    )
    renderFilesPage('/files')
    expect(await screen.findByText('歌 "曲".mp3')).toBeInTheDocument()
  })

  it('TestEmptyDir', async () => {
    // 默认 handler 即返回 []：页面应显示"空目录"提示
    renderFilesPage('/files')
    expect(await screen.findByText('空目录')).toBeInTheDocument()
  })

  it('TestListError', async () => {
    // 列表接口 500：直接展示后端返回的中文错误消息，不吞错
    server.use(
      http.get('*/api/files', () =>
        HttpResponse.json({ error: '读取目录失败' }, { status: 500 })),
    )
    renderFilesPage('/files')
    expect(await screen.findByText('读取目录失败')).toBeInTheDocument()
  })
})
