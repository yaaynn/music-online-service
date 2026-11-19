// 音乐库页测试：专辑聚合渲染、专辑详情进入/返回、播放全部队列、
// 歌手视图与歌手详情播放、空库引导链接、刷新请求携带 refresh=1
import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  it('TestAlbumAggregation', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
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
    // 点击专辑卡片进入详情：专辑名与曲目列表出现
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
    await screen.findByText('专辑A')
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
    // 进入专辑A详情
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
    expect(await screen.findByText('专辑A')).toBeInTheDocument()
    // 模拟其他标签页广播文件变更（模块内 300ms 合并窗口）
    act(() => { notifyFilesChanged() })
    await waitFor(() => expect(urls).toHaveLength(2), { timeout: 2000 })
    expect(urls[1]).not.toContain('refresh=1')
  })

  it('TestSearchByTitleArtistAndAlbum', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
    await screen.findByText('专辑A')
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
    await screen.findByText('专辑A')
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
    await screen.findByText('专辑A')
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
    await user.click(await screen.findByRole('button', { name: /专辑A/ }))
    expect(screen.getByRole('heading', { name: '专辑A' })).toBeInTheDocument()
    const input = screen.getByRole('searchbox', { name: '搜索音乐库' })
    await user.type(input, '第二首')
    expect(screen.getByText('找到 1 首歌曲')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '清除搜索' }))
    expect(screen.getByRole('heading', { name: '专辑A' })).toBeInTheDocument()
    expect(screen.getByText('第一首')).toBeInTheDocument()
  })

  it('TestDragSourcesCarryTrackSnapshots', async () => {
    useLibrary(sampleLibrary)
    renderLibrary()
    const user = userEvent.setup()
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
    await screen.findByRole('button', { name: /专辑A/ })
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
