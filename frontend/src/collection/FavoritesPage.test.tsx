// 收藏页测试：三类标签页、歌曲收藏的乐观更新与失败回滚、添加到歌单浮层。
// 收藏上下文在真实 Provider 内运行，接口经 MSW 覆盖，覆盖前端与后端契约的衔接。
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { http, HttpResponse } from 'msw'
import { FavoritesPage } from './FavoritesPage'
import { FavoritesProvider } from './FavoritesContext'
import { PlayerProvider, usePlayer } from '../player/PlayerContext'
import { notifyFilesChanged } from '../files/events'
import { server } from '../test/msw-handlers'

// 固定时间戳
const T = '2026-10-22T00:00:00Z'

// 歌曲收藏样例
const trackFavorite = {
  kind: 'track',
  path: 'a/1.mp3',
  album: '',
  artist: '',
  name: '1.mp3',
  title: '第一首',
  addedAt: T,
}

// 按 kind 返回不同收藏集合的 GET 覆盖
function useFavorites(items: Record<string, unknown[]>) {
  server.use(http.get('*/api/favorites', ({ request }) => {
    const kind = new URL(request.url).searchParams.get('kind') ?? 'track'
    return HttpResponse.json({ items: items[kind] ?? [] })
  }))
}

// 播放器探针：读取队列供「播放全部」断言
let latestPlayer: ReturnType<typeof usePlayer> | null = null
function Probe() {
  latestPlayer = usePlayer()
  return null
}

// 渲染收藏页
function renderPage() {
  render(
    <MemoryRouter initialEntries={['/favorites']}>
      <PlayerProvider>
        <FavoritesProvider>
          <Probe />
          <FavoritesPage />
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
  )
}

describe('收藏页', () => {
  it('TestTabsAndEmptyStates', async () => {
    useFavorites({ track: [trackFavorite] })
    renderPage()

    // 歌曲标签页默认选中：展示收藏曲目与统计
    expect(await screen.findByText('第一首')).toBeInTheDocument()
    expect(screen.getByText('歌曲 1 · 专辑 0 · 歌手 0')).toBeInTheDocument()

    const user = userEvent.setup()
    // 切到专辑：需要解析音乐库（默认空库），展示空态
    await user.click(screen.getByRole('button', { name: '专辑' }))
    expect(await screen.findByText('还没有收藏的专辑')).toBeInTheDocument()
  })

  it('TestPlayAllFavoriteTracks', async () => {
    useFavorites({ track: [trackFavorite] })
    renderPage()

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '播放全部' }))
    expect(latestPlayer?.queue).toHaveLength(1)
    expect(latestPlayer?.current?.path).toBe('a/1.mp3')
    expect(latestPlayer?.current?.media?.title).toBe('第一首')
  })

  it('TestToggleFavoriteOptimisticRollback', async () => {
    useFavorites({ track: [trackFavorite] })
    // 取消收藏接口返回服务端错误，触发回滚与提示
    server.use(http.delete('*/api/favorites', () =>
      HttpResponse.json({ error: '取消收藏失败' }, { status: 500 })))
    renderPage()

    const user = userEvent.setup()
    // 初始为已收藏态
    const button = await screen.findByRole('button', { name: '取消收藏歌曲' })
    await user.click(button)

    // 乐观移除后请求失败：曲目恢复、顶部提示后端消息
    await waitFor(() => {
      expect(screen.getByText('第一首')).toBeInTheDocument()
    })
    expect(screen.getByRole('alert')).toHaveTextContent('取消收藏失败')
    expect(screen.getByRole('button', { name: '取消收藏歌曲' })).toBeInTheDocument()
  })

  it('TestTrackMetadataFromLibrary', async () => {
    // 收藏快照只有曲名，歌手/专辑应从音乐库按 path 补齐
    useFavorites({ track: [trackFavorite] })
    server.use(http.get('*/api/library', () => HttpResponse.json({
      scannedAt: T,
      trackCount: 1,
      albums: [{
        album: '专辑A',
        artist: '歌手甲',
        coverPath: null,
        tracks: [{
          path: 'a/1.mp3',
          name: '1.mp3',
          // 单曲标签为空，歌手/专辑只能从专辑分组补齐（与真实无标签文件一致）
          media: { title: '第一首', artist: '', album: '', hasCover: false, duration: 0 },
        }],
      }],
      artists: [{ artist: '歌手甲', trackCount: 1 }],
    })))
    renderPage()

    // 歌曲行展示补全后的歌手
    expect(await screen.findByText('歌手甲')).toBeInTheDocument()

    const user = userEvent.setup()
    // 整组播放使用音乐库元数据（含专辑）
    await user.click(screen.getByRole('button', { name: '播放全部' }))
    expect(latestPlayer?.current?.media?.album).toBe('专辑A')

    // 添加到歌单提交体也应带上歌手与专辑
    server.use(http.get('*/api/playlists', () => HttpResponse.json({
      playlists: [{ id: 5, name: '通勤', count: 0, createdAt: T, updatedAt: T }],
    })))
    // 用对象持有请求体：避免 TS 把只在回调里赋值的 let 变量窄化为 never
    const captured: { body: { items: Array<Record<string, string>> } | null } = { body: null }
    server.use(http.post('*/api/playlists/5/items', async ({ request }) => {
      captured.body = await request.json() as { items: Array<Record<string, string>> }
      return HttpResponse.json({
        id: 5, name: '通勤', count: 1, createdAt: T, updatedAt: T, items: [],
      })
    }))
    await user.click(screen.getByRole('button', { name: '添加到歌单' }))
    await user.click(await screen.findByRole('button', { name: /通勤/ }))
    await waitFor(() => {
      expect(captured.body?.items[0].artist).toBe('歌手甲')
    })
    expect(captured.body?.items[0].album).toBe('专辑A')
  })

  it('TestAddToPlaylistDialog', async () => {
    useFavorites({ track: [trackFavorite] })
    server.use(http.get('*/api/playlists', () => HttpResponse.json({
      playlists: [{ id: 5, name: '通勤', count: 2, createdAt: T, updatedAt: T }],
    })))
    renderPage()

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '添加到歌单' }))

    // 浮层列出可选歌单
    expect(screen.getByRole('dialog', { name: '添加到歌单' })).toBeInTheDocument()
    expect(await screen.findByText('通勤')).toBeInTheDocument()

    server.use(http.post('*/api/playlists/5/items', () => HttpResponse.json({
      id: 5, name: '通勤', count: 3, createdAt: T, updatedAt: T, items: [],
    })))
    await user.click(screen.getByRole('button', { name: /通勤/ }))

    // 成功提示保留在浮层内
    expect(await screen.findByText('已添加到「通勤」')).toBeInTheDocument()
  })

  it('TestReloadsOnFilesChanged', async () => {
    // 文件变更广播后：收藏上下文（三类）与音乐库都重新拉取，
    // 使后端改写后的收藏路径与曲目解析在本页生效
    const favoriteUrls: string[] = []
    const libraryUrls: string[] = []
    server.use(
      http.get('*/api/favorites', ({ request }) => {
        favoriteUrls.push(request.url)
        return HttpResponse.json({ items: [] })
      }),
      http.get('*/api/library', ({ request }) => {
        libraryUrls.push(request.url)
        return HttpResponse.json({
          scannedAt: T,
          trackCount: 0,
          albums: [],
          artists: [],
        })
      }),
    )
    renderPage()
    // 初始：三类收藏各一次 + 音乐库一次
    await waitFor(() => expect(favoriteUrls).toHaveLength(3))
    await waitFor(() => expect(libraryUrls).toHaveLength(1))
    // 模拟其他标签页完成文件操作后的广播（模块内 300ms 合并窗口）
    act(() => { notifyFilesChanged() })
    await waitFor(() => expect(favoriteUrls).toHaveLength(6), { timeout: 2000 })
    await waitFor(() => expect(libraryUrls).toHaveLength(2), { timeout: 2000 })
  })
})
