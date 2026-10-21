// 目录浏览页测试：条目渲染、URL→请求同步（语义值与原始编码 query）、面包屑导航、
// 特殊字符文件名（引号/空格/前导点）、空目录与错误分支，以及播放接入（音频入队/视频模态）
import { describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { streamUrl } from '../api/media'
import { FilesPage } from './FilesPage'
import { PlayerProvider, usePlayer } from '../player/PlayerContext'
import { renderWithProviders, getTestLocation } from '../test/helpers'
import { server } from '../test/msw-handlers'

// 在指定 /files 子路径下以已登录状态渲染文件页（含播放器 Provider，模拟 AppLayout 挂载层级）
// （MemoryRouter 内挂通配路由，让 useParams 能解析出目录相对路径）
function renderFilesPage(route: string, probe = false) {
  return renderWithProviders(
    <PlayerProvider>
      {/* 播放接入用例的探针：观察播放队列内容 */}
      {probe && <ProbePlayer />}
      <Routes>
        <Route path="/files/*" element={<FilesPage />} />
      </Routes>
    </PlayerProvider>,
    { route, user: 'alice' },
  )
}

// 播放器探针：把最新上下文值写入外部变量（与 helpers.tsx 的 LocationProbe 同一模式）
let latestPlayer: ReturnType<typeof usePlayer> | null = null
function ProbePlayer() {
  latestPlayer = usePlayer()
  return null
}

// 覆盖目录列表接口，同时收集每次请求的两组信息（供 URL 同步与编码契约断言）：
// - paths：searchParams 自动百分号解码后的语义路径值
// - urls：request.url 序列化出的原始完整 URL，query 保留 percent 编码形态
function trackListRequests(): { paths: string[]; urls: string[] } {
  const paths: string[] = []
  const urls: string[] = []
  server.use(
    http.get('*/api/files', ({ request }) => {
      paths.push(new URL(request.url).searchParams.get('path') ?? '')
      urls.push(request.url)
      return HttpResponse.json([])
    }),
  )
  return { paths, urls }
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
    const { paths, urls } = trackListRequests()
    renderFilesPage('/files/a/b')
    await waitFor(() => {
      // 语义值断言：解码后的路径等于 a/b
      expect(paths).toEqual(['a/b'])
      // 编码契约断言：原始 query 串必须保留 encodeURIComponent('a/b') 的形态 a%2Fb。
      // 若实现漏掉 encodeURIComponent，'/' 不会在 query 中被编码（URL 解析器不编码子分隔符），
      // request.url 将出现裸 'path=a/b'，此断言即失败，可钉住编码契约
      expect(urls[0]).toContain('path=a%2Fb')
    })
  })

  it('TestUrlSyncEncodedChars', async () => {
    // 含中文与空格的路径：原始 query 串必须是 URL 编码形态（空格为 %20、中文为 percent 编码，
    // 期望值直接由 encodeURIComponent 计算得到），不出现裸中文或裸空格
    const { urls } = trackListRequests()
    renderFilesPage('/files/歌 曲')
    await waitFor(() =>
      expect(urls[0]).toContain(`path=${encodeURIComponent('歌 曲')}`),
    )
  })

  it('TestBreadcrumbNavigation', async () => {
    const { paths } = trackListRequests()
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
    // 文件名含引号、空格与前导点：应原样渲染且页面无异常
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
          {
            // 前导点文件名（如 .hidden 类隐藏文件）：同样应原样渲染
            name: '.开头的文件.mp3',
            isDir: false,
            size: 2048,
            modTime: '2026-01-01T00:00:00Z',
            media: { title: '', artist: '', album: '', hasCover: false },
          },
        ])),
    )
    renderFilesPage('/files')
    expect(await screen.findByText('歌 "曲".mp3')).toBeInTheDocument()
    expect(await screen.findByText('.开头的文件.mp3')).toBeInTheDocument()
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

describe('目录浏览页 · 播放接入', () => {
  it('TestClickAudioPlays', async () => {
    // 目录内有：音频、无关文件（txt）、另一音频 —— 播放应把全部音频按目录顺序入队（排除 txt）
    server.use(
      http.get('*/api/files', () =>
        HttpResponse.json([
          { name: 'a.mp3', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z',
            media: { title: 'A', artist: '', album: '', hasCover: false } },
          { name: 'note.txt', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null },
          { name: 'b.flac', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null },
        ])),
    )
    renderFilesPage('/files', true)
    const user = userEvent.setup()
    // 点击 a.mp3 行的播放按钮（行经文件名文本定位）
    const row = (await screen.findByText('a.mp3')).closest('tr')!
    await user.click(within(row).getByRole('button', { name: '播放' }))
    // 探针观察：队列长度为 2（仅音频）、目录顺序、起始项为 a.mp3
    await waitFor(() => expect(latestPlayer!.queue).toHaveLength(2))
    expect(latestPlayer!.queue[0].path).toBe('a.mp3')
    expect(latestPlayer!.queue[1].path).toBe('b.flac')
    expect(latestPlayer!.current?.path).toBe('a.mp3')
  })

  it('TestClickVideoOpensModal', async () => {
    server.use(
      http.get('*/api/files', () =>
        HttpResponse.json([
          { name: 'b.mp4', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null },
        ])),
    )
    renderFilesPage('/files')
    const user = userEvent.setup()
    // 点击视频行的播放按钮 → 打开视频模态
    const row = (await screen.findByText('b.mp4')).closest('tr')!
    await user.click(within(row).getByRole('button', { name: '播放' }))
    // 出现 <video> 元素且源为该视频的流地址
    const video = document.querySelector('video')
    expect(video).not.toBeNull()
    expect(video!.getAttribute('src')).toBe(streamUrl('b.mp4'))
    // 点击关闭按钮 → 模态卸载，video 元素移除（停止播放）
    await user.click(screen.getByRole('button', { name: '关闭' }))
    expect(document.querySelector('video')).toBeNull()
  })
})
