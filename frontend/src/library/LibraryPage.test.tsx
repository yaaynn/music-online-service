// 音乐库页测试：默认全部视图、专辑聚合渲染、专辑详情进入/返回、播放全部队列、
// 歌手视图与歌手详情播放、空库引导链接、刷新请求携带 refresh=1
import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import type { LibraryResult } from '../api/library'
import type { PlaylistItemInput } from '../api/collection'
import { DRAG_TRACKS_MIME } from '../collection/dragTracks'
import { FavoritesProvider } from '../collection/FavoritesContext'
import { PlayerProvider, usePlayer } from '../player/PlayerContext'
import { LibraryPage } from './LibraryPage'
import { notifyFilesChanged } from '../files/events'
import { server } from '../test/msw-handlers'

// 聚合样例：专辑 A（歌手甲，2 首）、专辑 B（歌手乙，1 首带封面）
const sampleLibrary: LibraryResult = {
  scannedAt: '2026-10-22T00:00:00Z',
  trackCount: 3,
  albums: [
    {
      album: '专辑A',
      artist: '歌手甲',
      coverPath: null,
      tracks: [
        {
          path: 'a/1.mp3',
          name: '1.mp3',
          media: { title: '第一首', artist: '歌手甲', album: '专辑A', hasCover: false, duration: 10 },
        },
        {
          path: 'a/2.mp3',
          name: '2.mp3',
          media: { title: '第二首', artist: '歌手甲', album: '专辑A', hasCover: false, duration: 20 },
        },
      ],
    },
    {
      album: '专辑B',
      artist: '歌手乙',
      coverPath: 'b/1.flac',
      tracks: [
        {
          path: 'b/1.flac',
          name: '1.flac',
          media: { title: '', artist: '歌手乙', album: '专辑B', hasCover: true, duration: 5 },
        },
      ],
    },
  ],
  artists: [
    { artist: '歌手甲', trackCount: 2 },
    { artist: '歌手乙', trackCount: 1 },
  ],
}

// 空库样例：供刷新用例的 handler 复用
const emptyLibrary: LibraryResult = {
  scannedAt: '2026-10-22T00:00:00Z',
  trackCount: 0,
  albums: [],
  artists: [],
}

// 目录视图样例：dir 下两首直属歌曲（数字文件名验证自然排序）与子目录 sub
const dirLibrary: LibraryResult = {
  scannedAt: '2026-10-22T00:00:00Z',
  trackCount: 4,
  albums: [
    {
      album: '专辑D',
      artist: '歌手D',
      coverPath: null,
      tracks: [
        {
          path: 'dir/10.mp3',
          name: '10.mp3',
          media: { title: '第十首', artist: '歌手D', album: '专辑D', hasCover: false, duration: 10 },
        },
        {
          path: 'dir/2.mp3',
          name: '2.mp3',
          media: { title: '第二首', artist: '歌手D', album: '专辑D', hasCover: false, duration: 20 },
        },
        {
          path: 'dir/sub/1.mp3',
          name: '1.mp3',
          media: { title: '子目录第一首', artist: '歌手D', album: '专辑D', hasCover: false, duration: 30 },
        },
        {
          path: 'other/1.mp3',
          name: '1.mp3',
          media: { title: '其他目录第一首', artist: '歌手D', album: '专辑D', hasCover: false, duration: 40 },
        },
      ],
    },
  ],
  artists: [{ artist: '歌手D', trackCount: 4 }],
}

// 播放器探针：把最新上下文值写入外部变量（同 FilesPage 测试的探针模式）
let latestPlayer: ReturnType<typeof usePlayer> | null = null
function ProbePlayer() {
  latestPlayer = usePlayer()
  return null
}

// 渲染音乐库页：MemoryRouter + PlayerProvider + FavoritesProvider + 可选探针 + LibraryPage
function renderLibrary(probe = false) {
  render(
    <MemoryRouter initialEntries={['/library']}>
      <PlayerProvider>
        {/* 曲目行与详情头部的收藏按钮依赖收藏上下文 */}
        <FavoritesProvider>
          {probe && <ProbePlayer />}
          <LibraryPage />
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
  )
}

// 覆盖音乐库接口为指定聚合结果
function useLibrary(result: LibraryResult): void {
  server.use(http.get('*/api/library', () => HttpResponse.json(result)))
}

// 捕获拖拽载荷：记录 setData 写入的自定义 MIME 内容，供断言拖动源携带的数据
function captureTransfer(): { dataTransfer: DataTransfer; payload: () => PlaylistItemInput[] | null } {
  const store = new Map<string, string>()
  const types: string[] = []
  const dataTransfer = {
    types,
    setData: (type: string, value: string) => {
      store.set(type, value)
      if (!types.includes(type)) types.push(type)
    },
    getData: (type: string) => store.get(type) ?? '',
    effectAllowed: 'none',
  } as unknown as DataTransfer
  return {
    dataTransfer,
    // 读取载荷：未写入自定义 MIME 时返回 null
    payload: () => {
      const raw = store.get(DRAG_TRACKS_MIME)
      return raw === undefined ? null : JSON.parse(raw) as PlaylistItemInput[]
    },
  }
}

describe('音乐库页', () => {
  it('TestAllViewListsEverythingAndPlaysAll', async () => {
    useLibrary(sampleLibrary)
    renderLibrary(true)
    const user = userEvent.setup()
    // 默认全部：三首曲目平铺，标签「全部」处于选中态
    const allTab = await screen.findByRole('button', { name: '全部' })
    expect(allTab).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelectorAll('.library-track')).toHaveLength(3)
    expect(screen.getByText('共 3 首歌曲')).toBeInTheDocument()
    // 播放全部：整库作为队列，从第一首开始
    await user.click(screen.getByRole('button', { name: '播放全部' }))
    await waitFor(() => expect(latestPlayer!.queue).toHaveLength(3))
    expect(latestPlayer!.queue.map((track) => track.path)).toEqual(['a/1.mp3', 'a/2.mp3', 'b/1.flac'])
    expect(latestPlayer!.current?.path).toBe('a/1.mp3')
  })

  it('TestAlbumAggregation', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    // 默认全部视图，切到专辑查看聚合卡片
    await user.click(await screen.findByRole('button', { name: '专辑' }))
    // 两张专辑卡片：名称、歌手与曲目数均按聚合结果展示
    expect(await screen.findByText('专辑A')).toBeInTheDocument()
    expect(screen.getByText('专辑B')).toBeInTheDocument()
    expect(document.querySelectorAll('.library-card')).toHaveLength(2)
    expect(screen.getByText('歌手甲')).toBeInTheDocument()
    expect(screen.getByText('歌手乙')).toBeInTheDocument()
    expect(screen.getByText('2 首')).toBeInTheDocument()
    expect(screen.getByText('1 首')).toBeInTheDocument()
    // 顶部统计：专辑数 · 曲目总数
    expect(screen.getByText('2 张专辑 · 3 首歌曲')).toBeInTheDocument()
  })

  it('TestOpenAlbumDetailAndBack', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    // 先切到专辑视图，再点击专辑卡片进入详情
    await user.click(await screen.findByRole('button', { name: '专辑' }))
    await user.click(await screen.findByRole('button', { name: /专辑A/ }))
    expect(screen.getByRole('heading', { name: '专辑A' })).toBeInTheDocument()
    expect(screen.getByText('第一首')).toBeInTheDocument()
    expect(screen.getByText('第二首')).toBeInTheDocument()
    expect(document.querySelectorAll('.library-track')).toHaveLength(2)
    // 后端已提供时长：按 mm:ss 展示，未知时长才显示占位符
    expect(screen.getByText('00:10')).toBeInTheDocument()
    expect(screen.getByText('00:20')).toBeInTheDocument()
    // 「← 返回」清除选择，回到专辑网格
    await user.click(screen.getByRole('button', { name: '← 返回' }))
    expect(screen.queryByText('第一首')).not.toBeInTheDocument()
    expect(screen.getByText('专辑B')).toBeInTheDocument()
    expect(document.querySelectorAll('.library-card')).toHaveLength(2)
  })

  it('TestPlayAllAlbumQueue', async () => {
    useLibrary(sampleLibrary)
    renderLibrary(true)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '专辑' }))
    await user.click(await screen.findByRole('button', { name: /专辑A/ }))
    // 播放全部：整张专辑作为队列，从第一首开始
    await user.click(screen.getByRole('button', { name: '播放全部' }))
    await waitFor(() => expect(latestPlayer!.queue).toHaveLength(2))
    expect(latestPlayer!.queue.map((track) => track.path)).toEqual(['a/1.mp3', 'a/2.mp3'])
    expect(latestPlayer!.current?.path).toBe('a/1.mp3')
    expect(latestPlayer!.playing).toBe(true)
  })

  it('TestArtistViewAndPlay', async () => {
    useLibrary(sampleLibrary)
    renderLibrary(true)
    const user = userEvent.setup()
    await screen.findByRole('button', { name: '歌手' })
    // 切到歌手视图：显示歌手与曲目数
    await user.click(screen.getByRole('button', { name: '歌手' }))
    expect(screen.getByText('歌手甲')).toBeInTheDocument()
    expect(screen.getByText('歌手乙')).toBeInTheDocument()
    expect(document.querySelectorAll('.library-artist-item')).toHaveLength(2)
    // 点击歌手进入详情：其全部曲目出现
    await user.click(screen.getByRole('button', { name: /歌手甲/ }))
    expect(screen.getByRole('heading', { name: '歌手甲' })).toBeInTheDocument()
    expect(screen.getByText('第一首')).toBeInTheDocument()
    expect(screen.getByText('第二首')).toBeInTheDocument()
    // 播放全部：以该歌手全部曲目为队列
    await user.click(screen.getByRole('button', { name: '播放全部' }))
    await waitFor(() => expect(latestPlayer!.queue).toHaveLength(2))
    expect(latestPlayer!.queue.map((track) => track.path)).toEqual(['a/1.mp3', 'a/2.mp3'])
    expect(latestPlayer!.current?.path).toBe('a/1.mp3')
  })

  it('TestEmptyLibrary', async () => {
    // 默认 handler 即空库：展示空态文案与文件页上传入口
    renderLibrary()
    expect(await screen.findByText('音乐库里还没有歌曲')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '前往文件上传' })).toHaveAttribute('href', '/files')
    // 空库仍保留顶部标题与刷新按钮
    expect(screen.getByRole('heading', { name: '音乐库' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新音乐库' })).toBeInTheDocument()
  })

  it('TestRefreshDropsMissingAlbumDetail', async () => {
    // 刷新后的数据只保留专辑B：此前打开的专辑A详情必须消失并回到网格，
    // 验证详情从最新 data 派生而非持有旧专辑对象引用
    const updated: LibraryResult = {
      scannedAt: '2026-10-22T00:00:01Z',
      trackCount: 1,
      albums: [sampleLibrary.albums[1]],
      artists: [{ artist: '歌手乙', trackCount: 1 }],
    }
    let requests = 0
    server.use(
      http.get('*/api/library', ({ request }) => {
        requests += 1
        // 首次请求返回完整样例；刷新请求（refresh=1）返回去掉专辑A后的结果
        const refresh = new URL(request.url).searchParams.get('refresh') === '1'
        return HttpResponse.json(refresh ? updated : sampleLibrary)
      }),
    )
    renderLibrary()
    const user = userEvent.setup()
    // 进入专辑A详情前先切到专辑视图
    await user.click(await screen.findByRole('button', { name: '专辑' }))
    await user.click(await screen.findByRole('button', { name: /专辑A/ }))
    expect(screen.getByRole('heading', { name: '专辑A' })).toBeInTheDocument()
    // 刷新后专辑A已不存在：详情与旧曲目消失，回到只剩专辑B的网格
    await user.click(screen.getByRole('button', { name: '刷新音乐库' }))
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '专辑A' })).not.toBeInTheDocument()
    })
    expect(screen.queryByText('第一首')).not.toBeInTheDocument()
    expect(document.querySelectorAll('.library-card')).toHaveLength(1)
    expect(screen.getByText('专辑B')).toBeInTheDocument()
    expect(requests).toBe(2)
  })

  it('TestRefreshSendsRefreshParam', async () => {
    // 记录每次请求的完整 URL，断言刷新请求携带 refresh=1
    const urls: string[] = []
    server.use(
      http.get('*/api/library', ({ request }) => {
        urls.push(request.url)
        return HttpResponse.json(emptyLibrary)
      }),
    )
    renderLibrary()
    // 首次加载：不带 refresh
    await waitFor(() => expect(urls).toHaveLength(1))
    expect(urls[0]).not.toContain('refresh=1')
    // 等空态出现（首次请求完成、刷新按钮恢复可用）后点击刷新
    await screen.findByText('音乐库里还没有歌曲')
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '刷新音乐库' }))
    await waitFor(() => expect(urls).toHaveLength(2))
    expect(urls[1]).toContain('refresh=1')
  })

  it('TestReloadsOnFilesChanged', async () => {
    // 其他标签页/设备完成文件操作后：音乐库自动重拉，且不带 refresh=1
    // （后端已在文件变化时失效缓存，无需强制刷新参数）
    const urls: string[] = []
    server.use(
      http.get('*/api/library', ({ request }) => {
        urls.push(request.url)
        return HttpResponse.json(sampleLibrary)
      }),
    )
    renderLibrary()
    await waitFor(() => expect(urls).toHaveLength(1))
    expect(await screen.findByText('第一首')).toBeInTheDocument()
    // 模拟其他标签页广播文件变更（模块内 300ms 合并窗口）
    act(() => { notifyFilesChanged() })
    await waitFor(() => expect(urls).toHaveLength(2), { timeout: 2000 })
    expect(urls[1]).not.toContain('refresh=1')
  })

  it('TestSearchByTitleArtistAndAlbum', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    // 搜索前先切到专辑视图，清空后应回到同一视图
    await user.click(await screen.findByRole('button', { name: '专辑' }))
    const input = screen.getByRole('searchbox', { name: '搜索音乐库' })

    // 标题搜索：只保留命中曲目，视图切换隐藏，副标题说明歌手与专辑
    await user.type(input, '第一首')
    expect(screen.getByText('找到 1 首歌曲')).toBeInTheDocument()
    expect(screen.getByText('第一首')).toBeInTheDocument()
    expect(screen.queryByText('第二首')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '专辑' })).not.toBeInTheDocument()
    expect(screen.getByText('歌手甲 · 专辑A')).toBeInTheDocument()

    // 歌手搜索：命中该歌手全部曲目
    await user.clear(input)
    await user.type(input, '歌手甲')
    expect(screen.getByText('找到 2 首歌曲')).toBeInTheDocument()
    expect(screen.getByText('第一首')).toBeInTheDocument()
    expect(screen.getByText('第二首')).toBeInTheDocument()

    // 专辑搜索：命中该专辑全部曲目（无标题曲目回退文件名）
    await user.clear(input)
    await user.type(input, '专辑B')
    expect(screen.getByText('找到 1 首歌曲')).toBeInTheDocument()
    expect(screen.getByText('1.flac')).toBeInTheDocument()

    // 清除后恢复专辑网格与视图切换
    await user.click(screen.getByRole('button', { name: '清除搜索' }))
    expect(screen.getByText('专辑A')).toBeInTheDocument()
    expect(screen.getByText('专辑B')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '专辑' })).toBeInTheDocument()
  })

  it('TestSearchNoResult', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    await screen.findByRole('button', { name: '全部' })
    await user.type(screen.getByRole('searchbox', { name: '搜索音乐库' }), '不存在的歌')
    expect(screen.getByText('找到 0 首歌曲')).toBeInTheDocument()
    expect(screen.getByText('没有匹配的歌曲')).toBeInTheDocument()
    // 无结果时不展示「播放全部」
    expect(screen.queryByRole('button', { name: '播放全部' })).not.toBeInTheDocument()
  })

  it('TestSearchPlayAll', async () => {
    useLibrary(sampleLibrary)
    renderLibrary(true)
    const user = userEvent.setup()
    await screen.findByRole('button', { name: '全部' })
    await user.type(screen.getByRole('searchbox', { name: '搜索音乐库' }), '专辑A')
    // 播放全部：队列即搜索结果，从第一首起播
    await user.click(screen.getByRole('button', { name: '播放全部' }))
    await waitFor(() => expect(latestPlayer!.queue).toHaveLength(2))
    expect(latestPlayer!.queue.map((track) => track.path)).toEqual(['a/1.mp3', 'a/2.mp3'])
    expect(latestPlayer!.current?.path).toBe('a/1.mp3')
  })

  it('TestClearSearchRestoresAlbumDetail', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    // 先进入专辑详情，再搜索，最后清空：应回到原来的专辑详情而非网格
    await user.click(await screen.findByRole('button', { name: '专辑' }))
    await user.click(await screen.findByRole('button', { name: /专辑A/ }))
    expect(screen.getByRole('heading', { name: '专辑A' })).toBeInTheDocument()
    const input = screen.getByRole('searchbox', { name: '搜索音乐库' })
    await user.type(input, '第二首')
    expect(screen.getByText('找到 1 首歌曲')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '清除搜索' }))
    expect(screen.getByRole('heading', { name: '专辑A' })).toBeInTheDocument()
    expect(screen.getByText('第一首')).toBeInTheDocument()
  })

  it('TestFolderTreeExpandsWithNaturalSort', async () => {
    useLibrary(dirLibrary)
    renderLibrary()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '目录' }))

    // 树顶部统计：整库曲目数；顶层目录按名称排序
    expect(screen.getByText('共 4 首歌曲')).toBeInTheDocument()
    const topNames = Array.from(document.querySelectorAll('.library-tree-name'))
      .map((element) => element.textContent)
    expect(topNames).toEqual(['dir', 'other'])

    // 目录行的曲目数包含全部子目录
    const dirRow = screen.getByRole('button', { name: 'dir' }).closest('.library-tree-row')!
    expect(dirRow).toHaveTextContent('3 首')
    const otherRow = screen.getByRole('button', { name: 'other' }).closest('.library-tree-row')!
    expect(otherRow).toHaveTextContent('1 首')

    // 展开 dir：先出现子目录 sub，再出现直属歌曲；数字文件名按自然顺序（2 在 10 前）
    await user.click(screen.getByRole('button', { name: '展开 dir' }))
    const subRow = screen.getByRole('button', { name: 'sub' }).closest('.library-tree-row')!
    expect(subRow).toHaveTextContent('1 首')
    const names = Array.from(document.querySelectorAll('.library-track-name'))
      .map((element) => element.textContent)
    expect(names).toEqual(['第二首', '第十首'])

    // 收起后子目录与歌曲内容全部隐藏
    await user.click(screen.getByRole('button', { name: '收起 dir' }))
    expect(screen.queryByRole('button', { name: 'sub' })).not.toBeInTheDocument()
    expect(screen.queryByText('第二首')).not.toBeInTheDocument()
  })

  it('TestFolderTreeMenuPlaysWholeDirectory', async () => {
    useLibrary(dirLibrary)
    renderLibrary(true)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '目录' }))

    // 打开目录菜单：三个操作入口齐全
    await user.click(screen.getByRole('button', { name: '更多操作 dir' }))
    const menu = screen.getByRole('menu', { name: 'dir 的操作' })
    expect(within(menu).getByRole('menuitem', { name: '全部播放' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: '加入歌单…' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: '从歌单移除…' })).toBeInTheDocument()

    // 全部播放：递归整个目录，直属歌曲在前、子目录歌曲在后
    await user.click(within(menu).getByRole('menuitem', { name: '全部播放' }))
    await waitFor(() => expect(latestPlayer!.queue).toHaveLength(3))
    expect(latestPlayer!.queue.map((track) => track.path)).toEqual([
      'dir/2.mp3',
      'dir/10.mp3',
      'dir/sub/1.mp3',
    ])
    expect(latestPlayer!.current?.path).toBe('dir/2.mp3')
    expect(latestPlayer!.playing).toBe(true)
    // 执行操作后菜单自动收起
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('TestFolderTreeMenuAddsFolderToPlaylist', async () => {
    useLibrary(dirLibrary)
    // 歌单选择浮层：提供一个歌单，加曲接口记录请求体并返回新增后的计数
    const playlist = {
      id: 7,
      name: '通勤',
      count: 0,
      createdAt: '2026-10-22T00:00:00Z',
      updatedAt: '2026-10-22T00:00:00Z',
    }
    server.use(http.get('*/api/playlists', () => HttpResponse.json({ playlists: [playlist] })))
    let received: PlaylistItemInput[] = []
    server.use(http.post('*/api/playlists/:id/items', async ({ request }) => {
      const body = await request.json() as { items: PlaylistItemInput[] }
      received = body.items
      return HttpResponse.json({ ...playlist, count: body.items.length, items: [] })
    }))
    renderLibrary()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '目录' }))

    // 菜单 → 加入歌单 → 选择歌单
    await user.click(screen.getByRole('button', { name: '更多操作 dir' }))
    await user.click(screen.getByRole('menuitem', { name: '加入歌单…' }))
    const dialog = screen.getByRole('dialog', { name: '添加到歌单' })
    await user.click(await within(dialog).findByRole('button', { name: /通勤/ }))

    // 提交的载荷是目录下全部歌曲（含子目录），顺序与全部播放一致
    await waitFor(() => expect(received).toHaveLength(3))
    expect(received.map((item) => item.path)).toEqual([
      'dir/2.mp3',
      'dir/10.mp3',
      'dir/sub/1.mp3',
    ])
    expect(await within(dialog).findByText('已添加 3 首到「通勤」')).toBeInTheDocument()

    // 关闭浮层后，树顶部继续保留操作结果提示
    await user.click(within(dialog).getByRole('button', { name: '关闭添加到歌单' }))
    expect(screen.getByRole('status')).toHaveTextContent('已添加 3 首到「通勤」')
  })

  it('TestFolderTreeMenuRemovesFolderFromPlaylist', async () => {
    useLibrary(dirLibrary)
    const playlist = {
      id: 7,
      name: '通勤',
      count: 4,
      createdAt: '2026-10-22T00:00:00Z',
      updatedAt: '2026-10-22T00:00:00Z',
    }
    server.use(http.get('*/api/playlists', () => HttpResponse.json({ playlists: [playlist] })))
    // 批量移除接口：记录目录前缀并返回删除数量
    let receivedPrefix = ''
    server.use(http.delete('*/api/playlists/:id/items', ({ request }) => {
      receivedPrefix = new URL(request.url).searchParams.get('prefix') ?? ''
      return HttpResponse.json({ removed: 2, playlist: { ...playlist, count: 2, items: [] } })
    }))
    renderLibrary()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '目录' }))

    // 菜单 → 从歌单移除 → 选择歌单
    await user.click(screen.getByRole('button', { name: '更多操作 dir' }))
    await user.click(screen.getByRole('menuitem', { name: '从歌单移除…' }))
    const dialog = screen.getByRole('dialog', { name: '从歌单移除' })
    // 移除模式不提供新建歌单入口
    expect(within(dialog).queryByRole('button', { name: '新建歌单' })).not.toBeInTheDocument()
    await user.click(await within(dialog).findByRole('button', { name: /通勤/ }))

    // 提交的是目录路径，成功后显示移除数量
    await waitFor(() => expect(receivedPrefix).toBe('dir'))
    expect(await within(dialog).findByText('已从「通勤」移除 2 首')).toBeInTheDocument()
  })

  it('TestFolderTreeNestedExpansionPlaysDirectTracks', async () => {
    useLibrary(dirLibrary)
    renderLibrary(true)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '目录' }))
    await user.click(screen.getByRole('button', { name: '展开 dir' }))
    await user.click(screen.getByRole('button', { name: '展开 sub' }))

    // 点击子目录直属歌曲：队列只包含当前目录的直属歌曲
    await user.click(screen.getByRole('button', { name: /子目录第一首/ }))
    await waitFor(() => expect(latestPlayer!.current?.path).toBe('dir/sub/1.mp3'))
    expect(latestPlayer!.queue.map((track) => track.path)).toEqual(['dir/sub/1.mp3'])

    // 收起父目录后，嵌套子目录与其歌曲一并隐藏
    await user.click(screen.getByRole('button', { name: '收起 dir' }))
    expect(screen.queryByRole('button', { name: 'sub' })).not.toBeInTheDocument()
    expect(screen.queryByText('子目录第一首')).not.toBeInTheDocument()
  })

  it('TestFolderTreeDropsStaleDirectoriesAfterRefresh', async () => {
    useLibrary(dirLibrary)
    renderLibrary()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '目录' }))
    await user.click(screen.getByRole('button', { name: '展开 dir' }))
    expect(screen.getByRole('button', { name: 'dir' })).toBeInTheDocument()

    // 刷新后数据中没有 dir：树按最新数据重建，顶层只剩 a/b
    useLibrary(sampleLibrary)
    await user.click(screen.getByRole('button', { name: '刷新音乐库' }))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'dir' })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'a' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'b' })).toBeInTheDocument()
    expect(screen.getByText('共 3 首歌曲')).toBeInTheDocument()
  })

  it('TestDragSourcesCarryTrackSnapshots', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '专辑' }))
    // 专辑卡片：拖动载荷是整张专辑的两首曲目快照
    const card = await screen.findByRole('button', { name: /专辑A/ })
    const albumDrag = captureTransfer()
    fireEvent.dragStart(card, { dataTransfer: albumDrag.dataTransfer })
    expect(albumDrag.payload()).toEqual([
      { path: 'a/1.mp3', name: '1.mp3', title: '第一首', artist: '歌手甲', album: '专辑A' },
      { path: 'a/2.mp3', name: '2.mp3', title: '第二首', artist: '歌手甲', album: '专辑A' },
    ])
    // 进入专辑详情后，单曲行只携带该曲快照
    await user.click(card)
    const row = screen.getByRole('button', { name: /第一首/ })
    const trackDrag = captureTransfer()
    fireEvent.dragStart(row, { dataTransfer: trackDrag.dataTransfer })
    expect(trackDrag.payload()).toEqual([
      { path: 'a/1.mp3', name: '1.mp3', title: '第一首', artist: '歌手甲', album: '专辑A' },
    ])
  })

  it('TestDragEndClearsDraggingState', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '专辑' }))
    const card = await screen.findByRole('button', { name: /专辑B/ })
    const transfer = captureTransfer()
    fireEvent.dragStart(card, { dataTransfer: transfer.dataTransfer })
    // 拖动期间源卡片带半透明标记
    expect(card.className).toContain('dragging')
    fireEvent.dragEnd(card, { dataTransfer: transfer.dataTransfer })
    // 松手/取消后标记移除，避免卡片一直处于半透明
    expect(card.className).not.toContain('dragging')
    // 载荷只含专辑 B 自己的曲目，不会串入其他专辑的数据
    expect(transfer.payload()).toEqual([
      { path: 'b/1.flac', name: '1.flac', title: '', artist: '歌手乙', album: '专辑B' },
    ])
  })

  it('TestSearchResultRowIsDraggable', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    await screen.findByRole('button', { name: '全部' })
    // 搜索结果复用了同一个 TrackList：单曲行同样可拖动
    await user.type(screen.getByRole('searchbox', { name: '搜索音乐库' }), '第二首')
    const row = await screen.findByRole('button', { name: /第二首/ })
    const transfer = captureTransfer()
    fireEvent.dragStart(row, { dataTransfer: transfer.dataTransfer })
    expect(transfer.payload()).toEqual([
      { path: 'a/2.mp3', name: '2.mp3', title: '第二首', artist: '歌手甲', album: '专辑A' },
    ])
  })
})
