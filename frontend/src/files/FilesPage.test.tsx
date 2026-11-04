// 目录浏览页测试：条目渲染、URL→请求同步（语义值与原始编码 query）、面包屑导航、
// 特殊字符文件名（引号/空格/前导点）、空目录与错误分支、播放接入（音频入队/视频模态），
// 以及文件操作（新建文件夹/重命名/多选进回收站/批量移动）的请求契约与 UI 反馈
import { describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { streamUrl } from '../api/media'
import { downloadUrl } from '../api/files'
import type { Entry } from '../api/files'
import { FilesPage } from './FilesPage'
import { notifyFilesChanged, useFilesChanged } from './events'
import { PlayerProvider, usePlayer } from '../player/PlayerContext'
import { renderWithProviders, getTestLocation } from '../test/helpers'
import { server } from '../test/msw-handlers'

// 在指定 /files 子路径下以已登录状态渲染文件页（含播放器 Provider，模拟 AppLayout 挂载层级）
// （MemoryRouter 内挂通配路由，让 useParams 能解析出目录相对路径）
function renderFilesPage(route: string, probe = false, watchFiles = false) {
  return renderWithProviders(
    <PlayerProvider>
      {/* 播放接入用例的探针：观察播放队列内容 */}
      {probe && <ProbePlayer />}
      {/* 文件变更广播用例的探针：观察订阅回调次数 */}
      {watchFiles && <ProbeFilesChanged />}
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

// 文件变更事件探针：记录订阅回调次数，供「操作成功后广播」断言
let filesChangedCount = 0
function ProbeFilesChanged() {
  useFilesChanged(() => { filesChangedCount += 1 })
  return null
}

// 构造目录列表响应：后端契约为 {entries, readOnly}；
// readOnly 默认 false（可写目录），只读库用例显式传 true
function fileList(entries: unknown[], readOnly = false) {
  return HttpResponse.json({ entries, readOnly })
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
      return fileList([])
    }),
  )
  return { paths, urls }
}

describe('目录浏览页', () => {
  it('TestRendersEntries', async () => {
    // 返回一个目录 + 一个带完整标签的音频
    server.use(
      http.get('*/api/files', () =>
        fileList([
          { name: 'music', isDir: true, size: 0, modTime: '2026-01-01T00:00:00Z', media: null },
          {
            name: 'a.mp3',
            isDir: false,
            size: 1024,
            modTime: '2026-01-01T00:00:00Z',
            media: { title: '标题X', artist: '歌手Y', album: '专辑Z', hasCover: false, duration: 0 },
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
        fileList([
          {
            name: '歌 "曲".mp3',
            isDir: false,
            size: 2048,
            modTime: '2026-01-01T00:00:00Z',
            media: { title: '', artist: '', album: '', hasCover: false, duration: 0 },
          },
          {
            // 前导点文件名（如 .hidden 类隐藏文件）：同样应原样渲染
            name: '.开头的文件.mp3',
            isDir: false,
            size: 2048,
            modTime: '2026-01-01T00:00:00Z',
            media: { title: '', artist: '', album: '', hasCover: false, duration: 0 },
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

  it('TestNetworkErrorShowsChinese', async () => {
    // 断网时 fetch 直接抛 TypeError('Failed to fetch')：页面必须显示统一中文提示
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError('Failed to fetch'))
    try {
      renderFilesPage('/files')
      expect(await screen.findByText('网络异常，请稍后重试')).toBeInTheDocument()
      expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('TestBreadcrumbEncodesSpecialChars', async () => {
    // 面包屑跳转同样必须按 URL path 段编码：目录名含 # 时否则会被解析成 hash 而无法进入
    const { paths, urls } = trackListRequests()
    renderFilesPage(`/files/${encodeURIComponent('a#b')}/c`)
    await waitFor(() => expect(paths).toEqual(['a#b/c']))
    const user = userEvent.setup()
    // 点击面包屑中的 a#b（进入上级目录）
    await user.click(screen.getByRole('button', { name: 'a#b' }))
    // URL 为编码形态（# 被编码为 %23）
    await waitFor(() => expect(getTestLocation()).toBe(`/files/${encodeURIComponent('a#b')}`))
    // API path 保持原始语义值，query 中为编码形态
    await waitFor(() => expect(paths).toEqual(['a#b/c', 'a#b']))
    expect(urls[1]).toContain(`path=${encodeURIComponent('a#b')}`)
  })

  it('TestDirLinkEncodesSpecialChars', async () => {
    // 目录名含 # ? %：路由 path 段必须编码，避免被解析成 hash/query；
    // 点击后列表请求的 path 语义值应还原为原始目录名
    const paths: string[] = []
    server.use(
      http.get('*/api/files', ({ request }) => {
        const path = new URL(request.url).searchParams.get('path') ?? ''
        paths.push(path)
        return fileList(path === ''
          ? [{ name: 'a#b?c%d', isDir: true, size: 0, modTime: '2026-01-01T00:00:00Z', media: null, readOnly: false }]
          : [])
      }),
    )
    renderFilesPage('/files')
    const link = await screen.findByRole('link', { name: 'a#b?c%d' })
    // 链接的 path 段为 percent 编码形态
    expect(link).toHaveAttribute('href', `/files/${encodeURIComponent('a#b?c%d')}`)
    const user = userEvent.setup()
    await user.click(link)
    // 进入目录后请求的 path 语义值为原始名称（useParams 已解码）
    await waitFor(() => expect(paths).toEqual(['', 'a#b?c%d']))
  })
})

describe('目录浏览页 · 播放接入', () => {
  it('TestClickAudioPlays', async () => {
    // 目录内有：音频、无关文件（txt）、另一音频 —— 播放应把全部音频按目录顺序入队（排除 txt）
    server.use(
      http.get('*/api/files', () =>
        fileList([
          { name: 'a.mp3', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z',
            media: { title: 'A', artist: '', album: '', hasCover: false, duration: 0 } },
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
        fileList([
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

  it('TestVideoMissingFileShowsNotice', async () => {
    // 视频文件已被删除或移动：HEAD 探测返回 404
    server.use(
      http.get('*/api/files', () =>
        fileList([
          { name: 'b.mp4', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null },
        ])),
      http.head('*/api/media/stream', () => new HttpResponse(null, { status: 404 })),
    )
    renderFilesPage('/files')
    const user = userEvent.setup()
    // 点视频行的播放按钮 → 打开模态，再模拟浏览器加载失败派发的 error 事件
    const row = (await screen.findByText('b.mp4')).closest('tr')!
    await user.click(within(row).getByRole('button', { name: '播放' }))
    const video = document.querySelector('video')!
    act(() => { video.dispatchEvent(new Event('error')) })
    // 异步探测完成后切换为缺失提示：包含文件名与完整路径
    expect(await screen.findByText(/文件已不存在/)).toBeInTheDocument()
    expect(screen.getByText(/：b\.mp4/)).toBeInTheDocument()
    // 不再误报格式问题，也不提供无效的下载链接
    expect(screen.queryByText(/该格式无法在线播放/)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '下载该文件' })).not.toBeInTheDocument()
    // 失败的 video 元素已移除，不会继续后台加载
    expect(document.querySelector('video')).toBeNull()
  })

  it('TestVideoFormatErrorShowsDownload', async () => {
    // HEAD 探测默认返回 200（文件存在）：按格式不支持处理，沿用下载兜底
    server.use(
      http.get('*/api/files', () =>
        fileList([
          { name: 'b.mp4', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null },
        ])),
    )
    renderFilesPage('/files')
    const user = userEvent.setup()
    const row = (await screen.findByText('b.mp4')).closest('tr')!
    await user.click(within(row).getByRole('button', { name: '播放' }))
    const video = document.querySelector('video')!
    act(() => { video.dispatchEvent(new Event('error')) })
    // 探测结果为文件存在 → 展示格式不支持文案与下载链接
    expect(await screen.findByText(/该格式无法在线播放/)).toBeInTheDocument()
    const link = screen.getByRole('link', { name: '下载该文件' })
    expect(link).toHaveAttribute('href', downloadUrl('b.mp4'))
    expect(screen.queryByText(/文件已不存在/)).not.toBeInTheDocument()
  })

  it('TestVideoPlayPausesAudio', async () => {
    // 目录内同时有音频与视频：音频播放中点视频"播放"必须先暂停音频，避免两路声音叠加
    server.use(
      http.get('*/api/files', () =>
        fileList([
          { name: 'a.mp3', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z',
            media: { title: 'A', artist: '', album: '', hasCover: false, duration: 0 } },
          { name: 'b.mp4', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null },
        ])),
    )
    const view = renderFilesPage('/files', true)
    // 用实例级桩维护 paused 状态（setup 的原型桩不反映真实播放态）
    const audio = document.querySelector('audio')!
    let paused = true
    Object.defineProperty(audio, 'paused', { configurable: true, get: () => paused })
    audio.play = () => { paused = false; return Promise.resolve() }
    audio.pause = () => { paused = true }
    const user = userEvent.setup()
    // 先播放音频
    const audioRow = (await screen.findByText('a.mp3')).closest('tr')!
    await user.click(within(audioRow).getByRole('button', { name: '播放' }))
    await waitFor(() => expect(latestPlayer!.playing).toBe(true))
    expect(audio.paused).toBe(false)
    // 再点视频播放 → 音频被暂停、视频模态打开
    const videoRow = screen.getByText('b.mp4').closest('tr')!
    await user.click(within(videoRow).getByRole('button', { name: '播放' }))
    expect(document.querySelector('video')).not.toBeNull()
    expect(audio.paused).toBe(true)
    view.unmount()
  })
})

describe('目录浏览页 · 文件操作', () => {
  // 构造普通文件条目（media 置 null，大小 1 字节）
  function fileEntry(name: string): Entry {
    return { name, isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null, readOnly: false }
  }

  // 覆盖目录列表接口为固定条目，同时收集每次请求的 path
  // （供"操作成功后重新拉列表"断言；文件操作用例不能复用 trackListRequests，因其固定返回 []）
  function trackEntries(entries: Entry[]): { paths: string[] } {
    const paths: string[] = []
    server.use(
      http.get('*/api/files', ({ request }) => {
        paths.push(new URL(request.url).searchParams.get('path') ?? '')
        return fileList(entries)
      }),
    )
    return { paths }
  }

  it('TestNewFolder', async () => {
    const { paths } = trackEntries([])
    // 收集 mkdir 请求体（默认 200 成功）
    const bodies: unknown[] = []
    server.use(
      http.post('*/api/files/mkdir', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({})
      }),
    )
    renderFilesPage('/files/a')
    await waitFor(() => expect(paths).toEqual(['a']))
    const user = userEvent.setup()
    // 点"新建文件夹" → 输入目录名 → 确定
    await user.click(screen.getByRole('button', { name: '新建文件夹' }))
    await user.type(screen.getByLabelText('目录名'), '新目录')
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 契约断言：当前目录 a 下新建 → body {path:"a/新目录"}
    await waitFor(() => expect(bodies).toEqual([{ path: 'a/新目录' }]))
    // 成功后重新拉列表，且对话框关闭
    await waitFor(() => expect(paths).toEqual(['a', 'a']))
    expect(screen.queryByLabelText('目录名')).not.toBeInTheDocument()
  })

  it('TestMkdirConflict', async () => {
    trackEntries([])
    // 目录已存在 → 409 中文错误
    server.use(
      http.post('*/api/files/mkdir', () =>
        HttpResponse.json({ error: '目录已存在' }, { status: 409 })),
    )
    renderFilesPage('/files/a')
    // 等列表加载完成（工具栏写入口在加载完成后才渲染）
    expect(await screen.findByText('空目录')).toBeInTheDocument()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '新建文件夹' }))
    await user.type(screen.getByLabelText('目录名'), '新目录')
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 错误消息在对话框内就地显示，且对话框不关闭（输入框仍在文档中）
    expect(await screen.findByText('目录已存在')).toBeInTheDocument()
    expect(screen.getByLabelText('目录名')).toBeInTheDocument()
  })

  it('TestDialogNetworkErrorShowsChinese', async () => {
    // 对话框内的接口失败同样走统一中文兜底：断网时不得显示英文 "Failed to fetch"
    renderFilesPage('/files')
    // 先等目录列表正常加载（工具栏写入口在加载完成后才渲染）
    expect(await screen.findByText('空目录')).toBeInTheDocument()
    // 列表加载后再让后续 fetch 全部断网，模拟对话框提交时网络中断
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError('Failed to fetch'))
    try {
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: '新建文件夹' }))
      await user.type(screen.getByLabelText('目录名'), 'x')
      await user.click(screen.getByRole('button', { name: '确定' }))
      // 错误在对话框内就地显示，且为中文网络提示
      const dialog = screen.getByRole('dialog')
      expect(await within(dialog).findByText('网络异常，请稍后重试')).toBeInTheDocument()
      expect(within(dialog).queryByText('Failed to fetch')).not.toBeInTheDocument()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('TestRename', async () => {
    const { paths } = trackEntries([fileEntry('旧.txt')])
    const bodies: unknown[] = []
    server.use(
      http.post('*/api/files/rename', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ path: 'a/新 名.txt' })
      }),
    )
    renderFilesPage('/files/a')
    await screen.findByText('旧.txt')
    const user = userEvent.setup()
    // 行内"重命名"按钮（aria-label 带条目名，避免与工具栏/其他行重名）
    await user.click(screen.getByRole('button', { name: '重命名 旧.txt' }))
    // 对话框预填原名称，改为含空格的新名称
    const input = screen.getByLabelText('新名称')
    expect(input).toHaveValue('旧.txt')
    await user.clear(input)
    await user.type(input, '新 名.txt')
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 契约断言：body {path:"a/旧.txt",newName:"新 名.txt"}，成功后刷新列表
    await waitFor(() => expect(bodies).toEqual([{ path: 'a/旧.txt', newName: '新 名.txt' }]))
    await waitFor(() => expect(paths).toEqual(['a', 'a']))
  })

  it('TestMultiSelectAndTrash', async () => {
    const { paths } = trackEntries([fileEntry('f1.txt'), fileEntry('f2.txt')])
    const bodies: unknown[] = []
    server.use(
      http.post('*/api/files/trash', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json([])
      }),
    )
    renderFilesPage('/files/a')
    await screen.findByText('f1.txt')
    const user = userEvent.setup()
    // 勾选 2 项 → 工具栏"删除" → 确认框确认
    await user.click(screen.getByRole('checkbox', { name: '选择 f1.txt' }))
    await user.click(screen.getByRole('checkbox', { name: '选择 f2.txt' }))
    await user.click(screen.getByRole('button', { name: '删除' }))
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 契约断言：body {paths:["a/f1.txt","a/f2.txt"]}，成功后刷新列表
    await waitFor(() => expect(bodies).toEqual([{ paths: ['a/f1.txt', 'a/f2.txt'] }]))
    await waitFor(() => expect(paths).toEqual(['a', 'a']))
  })

  it('TestTrashPartialFail', async () => {
    const { paths } = trackEntries([fileEntry('f1.txt'), fileEntry('f2.txt')])
    // trash 返回逐项结果：1 项成功、1 项失败
    server.use(
      http.post('*/api/files/trash', () =>
        HttpResponse.json([
          { src: 'a/f1.txt', ok: true, finalPath: '.trash/a/f1.txt' },
          { src: 'a/f2.txt', ok: false, error: '系统找不到指定的路径' },
        ])),
    )
    renderFilesPage('/files/a')
    await screen.findByText('f1.txt')
    const user = userEvent.setup()
    await user.click(screen.getByRole('checkbox', { name: '选择 f1.txt' }))
    await user.click(screen.getByRole('checkbox', { name: '选择 f2.txt' }))
    await user.click(screen.getByRole('button', { name: '删除' }))
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 批量结果汇总提示：成功 n 项 + 失败列表逐条 error 文案
    expect(await screen.findByText('1 项已移入回收站，1 项失败：系统找不到指定的路径')).toBeInTheDocument()
    await waitFor(() => expect(paths).toEqual(['a', 'a']))
  })

  it('TestMoveDialog', async () => {
    trackEntries([fileEntry('f1.txt')])
    const bodies: unknown[] = []
    server.use(
      http.post('*/api/files/move', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json([])
      }),
    )
    renderFilesPage('/files/a')
    await screen.findByText('f1.txt')
    const user = userEvent.setup()
    // 勾选 1 项 → 工具栏"移动" → 输入目标目录 b → 确定
    await user.click(screen.getByRole('checkbox', { name: '选择 f1.txt' }))
    await user.click(screen.getByRole('button', { name: '移动' }))
    await user.type(screen.getByLabelText('目标目录'), 'b')
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 契约断言：body {paths:["a/f1.txt"],destDir:"b"}
    await waitFor(() => expect(bodies).toEqual([{ paths: ['a/f1.txt'], destDir: 'b' }]))
  })

  it('TestRenameFollowsQueue', async () => {
    // 重命名正在播放的曲目：成功后播放队列中的路径必须跟随为新路径
    const { paths } = trackEntries([fileEntry('旧.mp3')])
    server.use(
      http.post('*/api/files/rename', () =>
        HttpResponse.json({ path: 'a/新 名.mp3' })),
    )
    renderFilesPage('/files/a', true)
    await screen.findByText('旧.mp3')
    // 预置队列：命中项之外再放一首，断言只改写命中项
    act(() => {
      latestPlayer!.play([
        { path: 'a/旧.mp3', name: '旧.mp3', media: null },
        { path: 'a/其他.mp3', name: '其他.mp3', media: null },
      ], 0)
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '重命名 旧.mp3' }))
    const input = screen.getByLabelText('新名称')
    await user.clear(input)
    await user.type(input, '新 名.mp3')
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 队列路径跟随新路径（含空格原样保留），未命中的曲目不受影响
    await waitFor(() => expect(latestPlayer!.queue[0].path).toBe('a/新 名.mp3'))
    expect(latestPlayer!.queue[1].path).toBe('a/其他.mp3')
    // 列表照常刷新
    await waitFor(() => expect(paths).toEqual(['a', 'a']))
  })

  it('TestMoveFollowsQueue', async () => {
    // 移动正在播放的曲目：队列路径必须跟随实际落位路径（finalPath）
    trackEntries([fileEntry('f1.mp3')])
    server.use(
      http.post('*/api/files/move', () =>
        HttpResponse.json([{ src: 'a/f1.mp3', ok: true, finalPath: 'b/f1.mp3' }])),
    )
    renderFilesPage('/files/a', true)
    await screen.findByText('f1.mp3')
    act(() => {
      latestPlayer!.play([{ path: 'a/f1.mp3', name: 'f1.mp3', media: null }], 0)
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('checkbox', { name: '选择 f1.mp3' }))
    await user.click(screen.getByRole('button', { name: '移动' }))
    await user.type(screen.getByLabelText('目标目录'), 'b')
    await user.click(screen.getByRole('button', { name: '确定' }))
    await waitFor(() => expect(latestPlayer!.queue[0].path).toBe('b/f1.mp3'))
  })

  it('TestRenameNotifiesFilesChanged', async () => {
    // 重命名成功后广播文件变更：订阅方（其他标签页的音乐库等）据此重拉
    trackEntries([fileEntry('旧.mp3')])
    server.use(
      http.post('*/api/files/rename', () => HttpResponse.json({ path: 'a/新名.mp3' })),
    )
    filesChangedCount = 0
    renderFilesPage('/files/a', false, true)
    await screen.findByText('旧.mp3')
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '重命名 旧.mp3' }))
    const input = screen.getByLabelText('新名称')
    await user.clear(input)
    await user.type(input, '新名.mp3')
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 广播经 300ms 合并窗口后送达订阅方
    await waitFor(() => expect(filesChangedCount).toBe(1), { timeout: 2000 })
  })

  it('TestBatchMoveNotifiesFilesChangedOnce', async () => {
    // 批量移动成功：有成功项时整批只广播一次（不是逐项广播）
    trackEntries([fileEntry('f1.mp3')])
    server.use(
      http.post('*/api/files/move', () =>
        HttpResponse.json([{ src: 'a/f1.mp3', ok: true, finalPath: 'b/f1.mp3' }])),
    )
    filesChangedCount = 0
    renderFilesPage('/files/a', false, true)
    await screen.findByText('f1.mp3')
    const user = userEvent.setup()
    await user.click(screen.getByRole('checkbox', { name: '选择 f1.mp3' }))
    await user.click(screen.getByRole('button', { name: '移动' }))
    await user.type(screen.getByLabelText('目标目录'), 'b')
    await user.click(screen.getByRole('button', { name: '确定' }))
    await waitFor(() => expect(filesChangedCount).toBe(1), { timeout: 2000 })
  })

  it('TestTrashAllFailNotifiesNothing', async () => {
    const { paths } = trackEntries([fileEntry('f1.txt')])
    // 全部失败时没有任何数据变化，不应广播刷新
    server.use(
      http.post('*/api/files/trash', () =>
        HttpResponse.json([{ src: 'a/f1.txt', ok: false, error: '系统找不到指定的路径' }])),
    )
    filesChangedCount = 0
    renderFilesPage('/files/a', false, true)
    await screen.findByText('f1.txt')
    const user = userEvent.setup()
    await user.click(screen.getByRole('checkbox', { name: '选择 f1.txt' }))
    await user.click(screen.getByRole('button', { name: '删除' }))
    await user.click(screen.getByRole('button', { name: '确定' }))
    // 等操作完成并越过 300ms 合并窗口后仍未收到广播
    await waitFor(() => expect(paths).toEqual(['a', 'a']))
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(filesChangedCount).toBe(0)
  })

  it('TestReadOnlyLibraryHidesWriteActions', async () => {
    // 只读库目录：响应 readOnly=true，工具栏写入口与行内写操作全部隐藏，
    // 但播放/下载等只读操作仍然可用
    server.use(
      http.get('*/api/files', () =>
        fileList([
          {
            name: 'song.mp3',
            isDir: false,
            size: 3,
            modTime: '2026-01-01T00:00:00Z',
            media: { title: '歌曲', artist: '', album: '', hasCover: false, duration: 0 },
            readOnly: true,
          },
        ], true)),
    )
    renderFilesPage('/files/Music')

    expect(await screen.findByText('song.mp3')).toBeInTheDocument()
    // 工具栏：只读库不渲染新建文件夹与上传
    expect(screen.queryByRole('button', { name: '新建文件夹' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '上传' })).not.toBeInTheDocument()
    // 行内：不渲染重命名/移动/删除，也不渲染复选框
    expect(screen.queryByRole('button', { name: '重命名 song.mp3' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '移动 song.mp3' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除 song.mp3' })).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: '选择 song.mp3' })).not.toBeInTheDocument()
    // 只读操作保留
    expect(screen.getByRole('button', { name: '播放' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '下载' })).toBeInTheDocument()
  })

  it('TestReadOnlyMountEntryNotSelectable', async () => {
    // 根目录中的只读库挂载条目：不可勾选、无写操作；可写目录的条目行为不变
    server.use(
      http.get('*/api/files', () =>
        fileList([
          { name: 'Music', isDir: true, size: 0, modTime: '2026-01-01T00:00:00Z', media: null, readOnly: true },
          { name: 'local', isDir: true, size: 0, modTime: '2026-01-01T00:00:00Z', media: null, readOnly: false },
        ])),
    )
    renderFilesPage('/files')

    expect(await screen.findByText('Music')).toBeInTheDocument()
    // 只读库挂载条目：无复选框与写按钮
    expect(screen.queryByRole('checkbox', { name: '选择 Music' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重命名 Music' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '移动 Music' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除 Music' })).not.toBeInTheDocument()
    // 可写目录条目：复选框与写操作照常渲染
    expect(screen.getByRole('checkbox', { name: '选择 local' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重命名 local' })).toBeInTheDocument()
    // 根目录本身可写：工具栏写入口保留
    expect(screen.getByRole('button', { name: '新建文件夹' })).toBeInTheDocument()
  })

  it('TestExternalChangeRefreshesListAndClearsSelection', async () => {
    // 其他标签页完成文件操作后，已打开的文件页必须重拉列表；
    // 本页广播被忽略，避免自身操作已刷新后再次请求
    const { paths } = trackEntries([fileEntry('f1.mp3')])
    renderFilesPage('/files/a')
    expect(await screen.findByText('f1.mp3')).toBeInTheDocument()
    // 本页广播：等待越过 300ms 合并窗口后仍无额外请求
    act(() => { notifyFilesChanged() })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(paths).toEqual(['a'])
    // 勾选一项后模拟其他标签页的 storage 广播
    const user = userEvent.setup()
    await user.click(screen.getByRole('checkbox', { name: '选择 f1.mp3' }))
    expect(screen.getByRole('button', { name: '移动' })).toBeInTheDocument()
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:files-changed-at' }))
    })
    // 列表重拉一次，且多选被清空（外部变更后旧路径可能已失效）
    await waitFor(() => expect(paths).toEqual(['a', 'a']), { timeout: 2000 })
    await waitFor(() => expect(screen.queryByRole('button', { name: '移动' })).not.toBeInTheDocument())
  })
})
