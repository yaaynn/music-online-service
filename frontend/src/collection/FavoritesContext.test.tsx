// 收藏上下文跨端刷新测试：
// - 收藏/取消收藏成功后写入收藏信标，供其他标签页与切回页面的设备刷新
// - 其他标签页写入收藏信标时，三类收藏全部重拉
// 与其他收藏页用例分开，便于按断点拆分提交；接口经 MSW 覆盖。
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { http, HttpResponse } from 'msw'
import { FavoritesPage } from './FavoritesPage'
import { FavoritesProvider } from './FavoritesContext'
import { PlayerProvider } from '../player/PlayerContext'
import { server } from '../test/msw-handlers'

// 固定时间戳
const T = '2026-10-22T00:00:00Z'

// 已收藏歌曲样例：页面首屏即可展示「取消收藏」按钮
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

// 渲染收藏页：收藏上下文在真实 Provider 内运行
function renderPage() {
  render(
    <MemoryRouter initialEntries={['/favorites']}>
      <PlayerProvider>
        <FavoritesProvider>
          <FavoritesPage />
        </FavoritesProvider>
      </PlayerProvider>
    </MemoryRouter>,
  )
}

describe('收藏跨端刷新', () => {
  it('TestToggleWritesBeacon', async () => {
    // 收藏/取消收藏成功后写入收藏信标：其他标签页与切回页面的设备据此刷新
    localStorage.clear()
    useFavorites({ track: [trackFavorite] })
    renderPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '取消收藏歌曲' }))

    // 乐观更新已生效（按钮消失），信标已写入 storage
    expect(localStorage.getItem('mos:favorites-changed-at')).not.toBeNull()
  })

  it('TestCrossTabStorageReloadsFavorites', async () => {
    // 其他标签页写入收藏信标：三类收藏应全部重拉（模块内 300ms 合并窗口）
    const urls: string[] = []
    server.use(http.get('*/api/favorites', ({ request }) => {
      urls.push(request.url)
      return HttpResponse.json({ items: [] })
    }))
    renderPage()
    await waitFor(() => expect(urls).toHaveLength(3))

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'mos:favorites-changed-at' }))
    })
    await waitFor(() => expect(urls).toHaveLength(6), { timeout: 2000 })
  })
})
