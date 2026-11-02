// 歌单页面测试：列表页的新建/重命名/删除，详情页的播放全部与移除曲目。
// 每个用例只覆盖一个交互路径，接口响应经 MSW 按需覆盖，断言 UI 与服务端契约一致。
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { http, HttpResponse } from 'msw'
import { FavoritesProvider } from './FavoritesContext'
import { notifyPlaylistsChanged } from './events'
import { notifyFilesChanged } from '../files/events'
import { PlaylistDetailPage, PlaylistsPage } from './PlaylistsPage'
import { PlayerProvider, usePlayer } from '../player/PlayerContext'
import { server } from '../test/msw-handlers'

// 固定时间戳：减少用例对真实时钟的依赖
const T = '2026-10-22T00:00:00Z'

// 歌单摘要工厂
function summary(id: number, name: string, count = 0) {
  return { id, name, count, createdAt: T, updatedAt: T }
}

// 渲染列表页：MemoryRouter + 播放器 + 收藏上下文（行内按钮依赖后者）
function renderList() {
  render(
    <MemoryRouter initialEntries={['/playlists']}>
      <PlayerProvider>
        <FavoritesProvider>
          <Routes>
            <Route path="/playlists" element={<PlaylistsPage />} />
          </Routes>
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
  )
}

// 渲染详情页：路由 ID 由参数指定
function renderDetail(id: number) {
  render(
    <MemoryRouter initialEntries={[`/playlists/${id}`]}>
      <PlayerProvider>
        <FavoritesProvider>
          <Routes>
            <Route path="/playlists/:id" element={<PlaylistDetailPage />} />
          </Routes>
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
  )
}

// 暴露播放器上下文的探针：验证「播放全部」写入的队列内容
let latestPlayer: ReturnType<typeof usePlayer> | null = null
function Probe() {
  latestPlayer = usePlayer()
  return null
}

describe('歌单列表页', () => {
  it('TestCreatePlaylist', async () => {
    // 列表初始为空 → 展示空态
    renderList()
    expect(await screen.findByText('还没有歌单，点右上角新建')).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '新建歌单' }))
    await user.type(screen.getByLabelText('歌单名称'), '  通勤  ')

    // 覆盖创建响应，并让后续列表返回新建的歌单
    server.use(
      http.post('*/api/playlists', () => HttpResponse.json(summary(7, '通勤'), { status: 201 })),
      http.get('*/api/playlists', () => HttpResponse.json({ playlists: [summary(7, '通勤')] })),
    )
    await user.click(screen.getByRole('button', { name: '创建' }))

    // 新建成功后表单收起并刷新列表
    expect(await screen.findByRole('link', { name: /通勤/ })).toBeInTheDocument()
    expect(screen.queryByLabelText('歌单名称')).toBeNull()
  })

  it('TestCreateDuplicateShowsBackendMessage', async () => {
    renderList()
    await screen.findByText('还没有歌单，点右上角新建')
    const user = userEvent.setup()

    server.use(http.post('*/api/playlists', () =>
      HttpResponse.json({ error: '歌单名称已存在' }, { status: 409 })))
    await user.click(screen.getByRole('button', { name: '新建歌单' }))
    await user.type(screen.getByLabelText('歌单名称'), '通勤')
    await user.click(screen.getByRole('button', { name: '创建' }))

    // 后端中文消息原样展示
    expect(await screen.findByRole('alert')).toHaveTextContent('歌单名称已存在')
  })

  it('TestRenamePlaylist', async () => {
    server.use(http.get('*/api/playlists', () =>
      HttpResponse.json({ playlists: [summary(1, '通勤')] })))
    renderList()
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: '重命名歌单 通勤' }))
    const input = screen.getByLabelText('新歌单名称')
    await user.clear(input)
    await user.type(input, '深夜')
    // 提前覆盖列表响应：保存成功后的重新加载应拿到新名称
    server.use(
      http.patch('*/api/playlists/1', () => HttpResponse.json(summary(1, '深夜'))),
      http.get('*/api/playlists', () => HttpResponse.json({ playlists: [summary(1, '深夜')] })),
    )
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /深夜/ })).toBeInTheDocument()
    })
  })

  it('TestDeletePlaylistNeedsConfirm', async () => {
    server.use(http.get('*/api/playlists', () =>
      HttpResponse.json({ playlists: [summary(1, '通勤')] })))
    renderList()
    const user = userEvent.setup()

    // 第一次点击只展开确认条，不发起删除
    await user.click(await screen.findByRole('button', { name: '删除歌单 通勤' }))
    expect(screen.getByText('确认删除？')).toBeInTheDocument()

    server.use(
      http.delete('*/api/playlists/1', () => HttpResponse.json({ message: '已删除歌单' })),
      http.get('*/api/playlists', () => HttpResponse.json({ playlists: [] })),
    )
    await user.click(screen.getByRole('button', { name: '确认' }))

    expect(await screen.findByText('还没有歌单，点右上角新建')).toBeInTheDocument()
  })

  it('TestListReloadsOnPlaylistsChanged', async () => {
    // 计数初始为 1，事件触发后服务端返回 2
    let count = 1
    server.use(http.get('*/api/playlists', () =>
      HttpResponse.json({ playlists: [summary(1, '通勤', count)] })))
    renderList()

    expect(await screen.findByText('1 首')).toBeInTheDocument()
    count = 2
    // 模拟其他组件加曲成功后的广播
    act(() => { notifyPlaylistsChanged() })

    // 列表页监听事件后自动重拉，计数无需手动刷新
    expect(await screen.findByText('2 首')).toBeInTheDocument()
  })

  it('TestListReloadsOnFilesChanged', async () => {
    // 文件变更（如移动/恢复）后列表页自动重拉
    const urls: string[] = []
    server.use(http.get('*/api/playlists', ({ request }) => {
      urls.push(request.url)
      return HttpResponse.json({ playlists: [summary(1, '通勤')] })
    }))
    renderList()
    await waitFor(() => expect(urls).toHaveLength(1))
    // 模拟其他标签页广播文件变更（模块内 300ms 合并窗口）
    act(() => { notifyFilesChanged() })
    await waitFor(() => expect(urls).toHaveLength(2), { timeout: 2000 })
  })
})

describe('歌单详情页', () => {
  // 两首曲目的详情样例
  const detail = {
    ...summary(3, '通勤', 2),
    items: [
      { id: 11, path: 'a/1.mp3', name: '1.mp3', title: '第一首', artist: '歌手甲', album: '专辑A' },
      { id: 12, path: 'a/2.mp3', name: '2.mp3', title: '', artist: '', album: '' },
    ],
  }

  it('TestPlayAllUsesSnapshotMetadata', async () => {
    server.use(http.get('*/api/playlists/3', () => HttpResponse.json(detail)))
    render(
      <MemoryRouter initialEntries={['/playlists/3']}>
        <PlayerProvider>
          <FavoritesProvider>
            <Probe />
            <Routes>
              <Route path="/playlists/:id" element={<PlaylistDetailPage />} />
            </Routes>
          </FavoritesProvider>
        </PlayerProvider>
      </MemoryRouter>,
    )

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '播放全部' }))

    // 队列按加入顺序、元数据来自快照；第二首缺标签时回退文件名
    expect(latestPlayer?.queue).toHaveLength(2)
    expect(latestPlayer?.current?.path).toBe('a/1.mp3')
    expect(latestPlayer?.current?.media?.title).toBe('第一首')
    expect(latestPlayer?.queue[1].name).toBe('2.mp3')
  })

  it('TestRemoveItemReturnsLatestDetail', async () => {
    server.use(http.get('*/api/playlists/3', () => HttpResponse.json(detail)))
    renderDetail(3)

    const user = userEvent.setup()
    const firstRow = (await screen.findByText('第一首')).closest('.playlist-track') as HTMLElement
    server.use(http.delete('*/api/playlists/3/items/11', () =>
      HttpResponse.json({ ...summary(3, '通勤', 1), items: [detail.items[1]] })))
    await user.click(within(firstRow).getByRole('button', { name: '从歌单移除 第一首' }))

    // 移除后按后端返回的最新详情渲染
    await waitFor(() => {
      expect(screen.queryByText('第一首')).toBeNull()
    })
    expect(screen.getByText('2.mp3')).toBeInTheDocument()
    expect(screen.getByText('共 1 首')).toBeInTheDocument()
  })

  it('TestAddToPlaylistRefreshesDetailAndCounts', async () => {
    // 加入前详情 1 首；POST 成功后服务端返回 2 首
    const addedItem = { id: 13, path: 'a/3.mp3', name: '3.mp3', title: '第三首', artist: '歌手甲', album: '专辑A' }
    const before = { ...summary(3, '通勤', 1), items: [detail.items[0]] }
    const after = { ...summary(3, '通勤', 2), items: [detail.items[0], addedItem] }
    let added = false
    server.use(
      // 详情与列表都按 added 返回最新数据，模拟服务端真实状态
      http.get('*/api/playlists/3', () => HttpResponse.json(added ? after : before)),
      http.get('*/api/playlists', () => HttpResponse.json({
        playlists: [summary(3, '通勤', added ? 2 : 1)],
      })),
      http.post('*/api/playlists/3/items', () => {
        added = true
        return HttpResponse.json(after)
      }),
    )
    renderDetail(3)
    const user = userEvent.setup()

    // 从第一首的 ⋯ 打开浮层：浮层先展示加入前的计数
    const row = (await screen.findByText('第一首')).closest('.playlist-track') as HTMLElement
    await user.click(within(row).getByRole('button', { name: '添加到歌单' }))
    expect(await screen.findByText('1 首')).toBeInTheDocument()

    // 加入当前歌单：页面监听变更事件后自动重拉，条目与计数即时更新
    await user.click(screen.getByRole('button', { name: /通勤/ }))
    expect(await screen.findByText('第三首')).toBeInTheDocument()
    expect(screen.getByText('共 2 首')).toBeInTheDocument()
    // 浮层自身的歌单计数也刷新为 2 首，无需关闭重开
    expect(await screen.findByText('2 首')).toBeInTheDocument()
  })

  it('TestMissingPlaylistShowsError', async () => {
    server.use(http.get('*/api/playlists/99', () =>
      HttpResponse.json({ error: '歌单不存在' }, { status: 404 })))
    renderDetail(99)

    expect(await screen.findByRole('alert')).toHaveTextContent('歌单不存在')
  })

  it('TestDetailReloadsOnFilesChanged', async () => {
    // 文件变更后详情页自动重拉：条目路径可能已被后端按新落位路径改写
    const urls: string[] = []
    server.use(http.get('*/api/playlists/3', ({ request }) => {
      urls.push(request.url)
      return HttpResponse.json(detail)
    }))
    renderDetail(3)
    await waitFor(() => expect(urls).toHaveLength(1))
    expect(await screen.findByText('第一首')).toBeInTheDocument()
    // 模拟其他标签页广播文件变更（模块内 300ms 合并窗口）
    act(() => { notifyFilesChanged() })
    await waitFor(() => expect(urls).toHaveLength(2), { timeout: 2000 })
  })

  it('TestCreateWritesBeaconWithoutLocalReload', async () => {
    // 创建成功：写跨标签页信标供其他标签页/设备刷新；
    // skipLocal 保证本页只保留「创建后立即 load」这一次请求
    localStorage.clear()
    let calls = 0
    server.use(
      http.post('*/api/playlists', () => HttpResponse.json(summary(7, '通勤'), { status: 201 })),
      http.get('*/api/playlists', () => {
        calls += 1
        return HttpResponse.json({ playlists: [summary(7, '通勤')] })
      }),
    )
    renderList()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '新建歌单' }))
    await user.type(screen.getByLabelText('歌单名称'), '通勤')
    await user.click(screen.getByRole('button', { name: '创建' }))
    await screen.findByRole('link', { name: /通勤/ })

    expect(localStorage.getItem('mos:playlists-changed-at')).not.toBeNull()
    // 初始加载 1 次 + 创建后立即 load 1 次；skipLocal 不应产生第三次
    expect(calls).toBe(2)
  })

  it('TestCrossTabStorageReloadsList', async () => {
    // 其他标签页写入歌单信标：当前列表应自动重拉（模块内 300ms 合并窗口）
    let calls = 0
    server.use(http.get('*/api/playlists', () => {
      calls += 1
      return HttpResponse.json({ playlists: [summary(1, '通勤')] })
    }))
    renderList()
    await screen.findByRole('link', { name: /通勤/ })
    expect(calls).toBe(1)

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:playlists-changed-at' }))
    })
    await waitFor(() => expect(calls).toBe(2), { timeout: 2000 })
  })
})
