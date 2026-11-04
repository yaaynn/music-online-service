// 回收站页测试：列表渲染（条目/恢复按钮/顶部固定提示）、恢复请求契约（根级与嵌套的
// move body）、恢复失败时展示后端中文错误、空站提示
import { describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import type { Entry } from '../api/files'
import { TrashPage } from './TrashPage'
import { useFilesChanged } from '../files/events'
import { PlayerProvider, usePlayer } from '../player/PlayerContext'
import { renderWithProviders } from '../test/helpers'
import { server } from '../test/msw-handlers'

// 在指定 /trash 子路径下以已登录状态渲染回收站页
// （MemoryRouter 内挂通配路由，让 useParams 能解析出回收站相对路径；
//  TrashPage 依赖播放器上下文，须与 AppLayout 一致包上 PlayerProvider）
function renderTrashPage(route: string, probe = false, watchFiles = false) {
  return renderWithProviders(
    <PlayerProvider>
      {/* 队列路径跟随用例的探针：观察播放队列内容 */}
      {probe && <ProbePlayer />}
      {/* 文件变更广播用例的探针：观察订阅回调次数 */}
      {watchFiles && <ProbeFilesChanged />}
      <Routes>
        <Route path="/trash/*" element={<TrashPage />} />
      </Routes>
    </PlayerProvider>,
    { route, user: 'alice' },
  )
}

// 播放器探针：把最新上下文值写入外部变量（与 FilesPage.test 的同一模式）
let latestPlayer: ReturnType<typeof usePlayer> | null = null
function ProbePlayer() {
  latestPlayer = usePlayer()
  return null
}

// 文件变更事件探针：记录订阅回调次数，供「恢复成功后广播」断言
let filesChangedCount = 0
function ProbeFilesChanged() {
  useFilesChanged(() => { filesChangedCount += 1 })
  return null
}

// 构造回收站文件条目（media 置 null，大小 1 字节）
function trashEntry(name: string): Entry {
  return { name, isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null, readOnly: false }
}

// 覆盖回收站列表接口为固定条目，同时收集每次请求的 path
// （供"恢复成功后重新拉列表"断言）
function trackTrashList(entries: Entry[]): { paths: string[] } {
  const paths: string[] = []
  server.use(
    http.get('*/api/trash', ({ request }) => {
      paths.push(new URL(request.url).searchParams.get('path') ?? '')
      return HttpResponse.json(entries)
    }),
  )
  return { paths }
}

describe('回收站页', () => {
  it('TestTrashList', async () => {
    server.use(
      http.get('*/api/trash', () =>
        HttpResponse.json([
          { name: 'a.mp3', isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null },
        ])),
    )
    renderTrashPage('/trash')
    // 条目渲染（名称与"原路径"列都会出现 a.mp3，故用 findAllByText 断言至少出现一次）
    const cells = await screen.findAllByText('a.mp3')
    expect(cells.length).toBeGreaterThan(0)
    // 条目行内有"恢复"按钮
    expect(screen.getByRole('button', { name: '恢复 a.mp3' })).toBeInTheDocument()
    // 页面顶部固定提示
    expect(screen.getByText('删除即移入回收站，不提供真删除')).toBeInTheDocument()
  })

  it('TestRestoreRootItem', async () => {
    const { paths } = trackTrashList([trashEntry('a.mp3')])
    // 收集 move 请求体（恢复即调用 /api/files/move）
    const bodies: unknown[] = []
    server.use(
      http.post('*/api/files/move', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json([{ src: '.trash/a.mp3', ok: true, finalPath: 'a.mp3' }])
      }),
    )
    renderTrashPage('/trash')
    const user = userEvent.setup()
    // 点击 a.mp3 行的"恢复"按钮
    await user.click(await screen.findByRole('button', { name: '恢复 a.mp3' }))
    // 契约断言：根级条目恢复 → body {paths:[".trash/a.mp3"],destDir:""}
    await waitFor(() => expect(bodies).toEqual([{ paths: ['.trash/a.mp3'], destDir: '' }]))
    // 恢复成功后重新拉取回收站列表
    await waitFor(() => expect(paths).toEqual(['', '']))
  })

  it('TestRestoreNested', async () => {
    trackTrashList([trashEntry('a.mp3')])
    const bodies: unknown[] = []
    server.use(
      http.post('*/api/files/move', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json([{ src: '.trash/music/a.mp3', ok: true, finalPath: 'music/a.mp3' }])
      }),
    )
    // 直接以嵌套路径进入回收站子目录
    renderTrashPage('/trash/music')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '恢复 a.mp3' }))
    // 契约断言：嵌套条目恢复 → body {paths:[".trash/music/a.mp3"],destDir:"music"}
    await waitFor(() => expect(bodies).toEqual([{ paths: ['.trash/music/a.mp3'], destDir: 'music' }]))
  })

  it('TestRestoreError', async () => {
    trackTrashList([trashEntry('a.mp3')])
    // move 返回逐项结果：该项失败并携带中文 error
    server.use(
      http.post('*/api/files/move', () =>
        HttpResponse.json([{ src: '.trash/a.mp3', ok: false, error: '目标目录不存在' }])),
    )
    renderTrashPage('/trash')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '恢复 a.mp3' }))
    // 页面直接展示该中文错误消息，不吞错
    expect(await screen.findByText('目标目录不存在')).toBeInTheDocument()
  })

  it('TestRestoreFollowsRenamedPath', async () => {
    // 恢复时原位置已有同名文件，后端落位为改名后的路径：播放队列必须跟随 finalPath
    trackTrashList([trashEntry('a.mp3')])
    server.use(
      http.post('*/api/files/move', () =>
        HttpResponse.json([{ src: '.trash/a.mp3', ok: true, finalPath: 'a (1).mp3' }])),
    )
    renderTrashPage('/trash', true)
    await screen.findByRole('button', { name: '恢复 a.mp3' })
    // 预置队列：正在播放/暂停的该曲目原路径为 a.mp3
    act(() => {
      latestPlayer!.play([{ path: 'a.mp3', name: 'a.mp3', media: null }], 0)
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '恢复 a.mp3' }))
    // 队列路径改写为实际落位路径，避免恢复后仍指向旧路径而判为缺失
    await waitFor(() => expect(latestPlayer!.queue[0].path).toBe('a (1).mp3'))
  })

  it('TestRestoreNotifiesFilesChanged', async () => {
    // 恢复成功后广播文件变更：其他标签页/页面的音乐库、收藏与歌单需要重新拉取
    trackTrashList([trashEntry('a.mp3')])
    server.use(
      http.post('*/api/files/move', () =>
        HttpResponse.json([{ src: '.trash/a.mp3', ok: true, finalPath: 'a.mp3' }])),
    )
    filesChangedCount = 0
    renderTrashPage('/trash', false, true)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '恢复 a.mp3' }))
    // 广播经 300ms 合并窗口后送达订阅方
    await waitFor(() => expect(filesChangedCount).toBe(1), { timeout: 2000 })
  })

  it('TestBreadcrumbEncodesSpecialChars', async () => {
    // 面包屑跳转按 path 段编码：目录名含 # 时 URL 应为编码形态，请求 path 为原始名称
    const { paths } = trackTrashList([])
    renderTrashPage(`/trash/${encodeURIComponent('a#b')}/c`)
    await waitFor(() => expect(paths).toEqual(['a#b/c']))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'a#b' }))
    await waitFor(() => expect(paths).toEqual(['a#b/c', 'a#b']))
  })

  it('TestTrashEmpty', async () => {
    // 默认 handler 即返回 []：页面应显示"回收站是空的"
    renderTrashPage('/trash')
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
  })

  it('TestNetworkErrorShowsChinese', async () => {
    // 断网时 fetch 直接抛 TypeError('Failed to fetch')：页面必须显示统一中文提示
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError('Failed to fetch'))
    try {
      renderTrashPage('/trash')
      expect(await screen.findByText('网络异常，请稍后重试')).toBeInTheDocument()
      expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('TestExternalChangeRefreshesTrash', async () => {
    // 其他标签页删除/恢复文件后，已打开的回收站列表自动重拉
    const { paths } = trackTrashList([trashEntry('a.mp3')])
    renderTrashPage('/trash')
    expect(await screen.findByRole('button', { name: '恢复 a.mp3' })).toBeInTheDocument()
    expect(paths).toEqual([''])
    // 模拟其他标签页的 storage 广播（300ms 合并窗口后触发重拉）
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:files-changed-at' }))
    })
    await waitFor(() => expect(paths).toEqual(['', '']), { timeout: 2000 })
  })
})
