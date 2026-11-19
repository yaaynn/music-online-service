// 侧栏歌单列表测试：列表渲染与入口、拖入单曲/整张专辑、外部拖入忽略、空态与加载失败。
// 拖拽事件通过最小伪造 DataTransfer 驱动，不依赖真实浏览器拖放实现。
import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import type { PlaylistItemInput, PlaylistSummary } from '../api/collection'
import { DRAG_TRACKS_MIME } from './dragTracks'
import { PlaylistSidebar } from './PlaylistSidebar'
import { server } from '../test/msw-handlers'

// 固定时间戳：与 MSW 默认歌单响应保持一致
const FIXED_TIME = '2026-10-22T00:00:00Z'

// 构造歌单摘要
function summary(id: number, name: string, count: number): PlaylistSummary {
  return { id, name, count, createdAt: FIXED_TIME, updatedAt: FIXED_TIME }
}

// 单曲快照：path 为该曲在存储根下的相对路径
const firstTrack: PlaylistItemInput = {
  path: 'a/1.mp3',
  name: '1.mp3',
  title: '第一首',
  artist: '歌手甲',
  album: '专辑A',
}

// 第二首：用于验证整张专辑的多曲投放
const secondTrack: PlaylistItemInput = {
  path: 'a/2.mp3',
  name: '2.mp3',
  title: '第二首',
  artist: '歌手甲',
  album: '专辑A',
}

// 伪造 DataTransfer：types 供 dragover 判定，getData 供 drop 读取；
// payload 为 undefined 表示外部拖入（没有任何本站 MIME）
function makeTransfer(payload?: PlaylistItemInput[]): DataTransfer {
  const store = new Map<string, string>()
  if (payload !== undefined) store.set(DRAG_TRACKS_MIME, JSON.stringify(payload))
  return {
    types: [...store.keys()],
    getData: (type: string) => store.get(type) ?? '',
    setData: (type: string, value: string) => { store.set(type, value) },
    dropEffect: 'none',
    effectAllowed: 'all',
  } as unknown as DataTransfer
}

// 伪造「带本站 MIME 但内容不可解析」的拖拽：验证解析失败的提示与零请求
function makeRawTransfer(raw: string): DataTransfer {
  return {
    types: [DRAG_TRACKS_MIME],
    getData: (type: string) => (type === DRAG_TRACKS_MIME ? raw : ''),
    setData: () => {},
    dropEffect: 'none',
    effectAllowed: 'all',
  } as unknown as DataTransfer
}

// 派发 dragleave：jsdom 不实现 DragEvent，fireEvent 也无法写入 relatedTarget，
// 这里手动定义属性后再派发，模拟「从条目移到子元素 / 移到条目外」两种真实场景
function fireDragLeave(target: HTMLElement, relatedTarget: Element | null): void {
  const event = new Event('dragleave', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'relatedTarget', { value: relatedTarget })
  fireEvent(target, event)
}

// 渲染侧栏歌单区：只需要路由上下文（条目是 Link）
function renderSidebar(): void {
  render(
    <MemoryRouter initialEntries={['/library']}>
      <PlaylistSidebar />
    </MemoryRouter>,
  )
}

// 覆盖歌单列表接口
function usePlaylists(playlists: PlaylistSummary[]): void {
  server.use(http.get('*/api/playlists', () => HttpResponse.json({ playlists })))
}

describe('侧栏歌单列表', () => {
  it('TestRendersPlaylists', async () => {
    usePlaylists([summary(1, '通勤歌单', 3), summary(2, '睡前歌单', 0)])
    renderSidebar()
    // 条目展示名称与曲目数，链接指向歌单详情
    const commute = await screen.findByRole('link', { name: /通勤歌单/ })
    expect(within(commute).getByText('3 首')).toBeInTheDocument()
    expect(commute).toHaveAttribute('href', '/playlists/1')
    expect(screen.getByRole('link', { name: /睡前歌单/ })).toHaveAttribute('href', '/playlists/2')
    // 标题与「全部歌单」入口
    expect(screen.getByRole('heading', { name: '我的歌单' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '全部歌单' })).toHaveAttribute('href', '/playlists')
  })

  it('TestDropSingleTrackAddsAndUpdatesCount', async () => {
    usePlaylists([summary(1, '通勤歌单', 3)])
    // 加曲接口返回最新详情：count 变为 4
    let received: PlaylistItemInput[] = []
    server.use(http.post('*/api/playlists/:id/items', async ({ request }) => {
      const body = await request.json() as { items: PlaylistItemInput[] }
      received = body.items
      return HttpResponse.json({ ...summary(1, '通勤歌单', 4), items: [] })
    }))
    renderSidebar()
    const item = await screen.findByRole('link', { name: /通勤歌单/ })

    // 悬停高亮：dragover 必须被接受
    const transfer = makeTransfer([firstTrack])
    fireEvent.dragOver(item, { dataTransfer: transfer })
    expect(item.className).toContain('drag-over')

    fireEvent.drop(item, { dataTransfer: transfer })
    // 提交的是单曲快照，计数按接口返回值更新
    await waitFor(() => { expect(screen.getByRole('status')).toHaveTextContent('已添加到「通勤歌单」') })
    expect(received).toEqual([firstTrack])
    expect(within(item).getByText('4 首')).toBeInTheDocument()
  })

  it('TestDropAlbumAddsAllTracks', async () => {
    usePlaylists([summary(1, '通勤歌单', 0)])
    server.use(http.post('*/api/playlists/:id/items', () =>
      HttpResponse.json({ ...summary(1, '通勤歌单', 2), items: [] })))
    renderSidebar()
    const item = await screen.findByRole('link', { name: /通勤歌单/ })
    fireEvent.drop(item, { dataTransfer: makeTransfer([firstTrack, secondTrack]) })
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('已把 2 首歌曲加入「通勤歌单」')
    })
  })

  it('TestIgnoresExternalDrop', async () => {
    usePlaylists([summary(1, '通勤歌单', 3)])
    // 外部拖入：没有任何本站 MIME，不应发起加曲请求
    let posted = 0
    server.use(http.post('*/api/playlists/:id/items', () => {
      posted += 1
      return HttpResponse.json({ ...summary(1, '通勤歌单', 4), items: [] })
    }))
    renderSidebar()
    const item = await screen.findByRole('link', { name: /通勤歌单/ })
    // 先模拟经过条目：外部拖拽不满足 hasDragTracks，不应加高亮
    fireEvent.dragOver(item, { dataTransfer: makeTransfer() })
    expect(item.className).not.toContain('drag-over')
    fireEvent.drop(item, { dataTransfer: makeTransfer() })
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('无法识别拖入的内容')
    })
    expect(posted).toBe(0)
  })

  it('TestEmptyPlaylistsShowsCreateEntry', async () => {
    usePlaylists([])
    renderSidebar()
    expect(await screen.findByText(/还没有歌单/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '去创建' })).toHaveAttribute('href', '/playlists')
  })

  it('TestLoadErrorShowsBackendMessage', async () => {
    server.use(http.get('*/api/playlists', () =>
      HttpResponse.json({ error: '歌单服务暂不可用' }, { status: 500 })))
    renderSidebar()
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('歌单服务暂不可用') })
  })

  it('TestDragLeaveClearsHighlight', async () => {
    usePlaylists([summary(1, '通勤歌单', 3)])
    renderSidebar()
    const item = await screen.findByRole('link', { name: /通勤歌单/ })
    const transfer = makeTransfer([firstTrack])
    fireEvent.dragOver(item, { dataTransfer: transfer })
    expect(item.className).toContain('drag-over')
    // 在条目内部子元素之间移动：relatedTarget 仍在条目内，高亮保留
    const name = item.querySelector('.sidebar-playlist-name')!
    fireDragLeave(item, name)
    expect(item.className).toContain('drag-over')
    // 真正移出条目：清除高亮，避免残留在错误的目标上
    fireDragLeave(item, document.body)
    expect(item.className).not.toContain('drag-over')
  })

  it('TestMalformedPayloadRejected', async () => {
    usePlaylists([summary(1, '通勤歌单', 3)])
    let posted = 0
    server.use(http.post('*/api/playlists/:id/items', () => {
      posted += 1
      return HttpResponse.json({ ...summary(1, '通勤歌单', 4), items: [] })
    }))
    renderSidebar()
    const item = await screen.findByRole('link', { name: /通勤歌单/ })
    // MIME 正确但 JSON 损坏：dragover 仍可高亮，drop 时提示无法识别且不发请求
    const transfer = makeRawTransfer('{broken')
    fireEvent.dragOver(item, { dataTransfer: transfer })
    expect(item.className).toContain('drag-over')
    fireEvent.drop(item, { dataTransfer: transfer })
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('无法识别拖入的内容') })
    expect(posted).toBe(0)
  })

  it('TestDuplicateDropKeepsCount', async () => {
    usePlaylists([summary(1, '通勤歌单', 3)])
    // 后端去重：返回的 count 与之前一致
    server.use(http.post('*/api/playlists/:id/items', () =>
      HttpResponse.json({ ...summary(1, '通勤歌单', 3), items: [] })))
    renderSidebar()
    const item = await screen.findByRole('link', { name: /通勤歌单/ })
    fireEvent.drop(item, { dataTransfer: makeTransfer([firstTrack]) })
    await waitFor(() => { expect(screen.getByRole('status')).toHaveTextContent('已添加到「通勤歌单」') })
    // 计数以接口返回值为准，不清零也不自行累加
    expect(within(item).getByText('3 首')).toBeInTheDocument()
  })

  it('TestSlowRequestIgnoresSecondDrop', async () => {
    usePlaylists([summary(1, '通勤歌单', 3)])
    let calls = 0
    let release: (() => void) | null = null
    // 挂起响应，模拟慢请求：用于验证提交期间的重复投放被忽略
    server.use(http.post('*/api/playlists/:id/items', async () => {
      calls += 1
      await new Promise<void>((resolve) => { release = resolve })
      return HttpResponse.json({ ...summary(1, '通勤歌单', 4), items: [] })
    }))
    renderSidebar()
    const item = await screen.findByRole('link', { name: /通勤歌单/ })
    fireEvent.drop(item, { dataTransfer: makeTransfer([firstTrack]) })
    // 首个请求未完成：条目显示「加入中…」
    await waitFor(() => { expect(within(item).getByText('加入中…')).toBeInTheDocument() })
    await waitFor(() => { expect(calls).toBe(1) })
    // 此时再次投放：直接忽略，不发起第二个请求
    fireEvent.drop(item, { dataTransfer: makeTransfer([firstTrack, secondTrack]) })
    await act(async () => { release?.() })
    await waitFor(() => { expect(screen.getByRole('status')).toHaveTextContent('已添加到「通勤歌单」') })
    expect(calls).toBe(1)
  })

  it('TestDropFailureKeepsCount', async () => {
    usePlaylists([summary(1, '通勤歌单', 3)])
    server.use(http.post('*/api/playlists/:id/items', () =>
      HttpResponse.json({ error: '歌单已满，无法加入' }, { status: 500 })))
    renderSidebar()
    const item = await screen.findByRole('link', { name: /通勤歌单/ })
    fireEvent.drop(item, { dataTransfer: makeTransfer([firstTrack]) })
    // 失败只提示，不改动本地计数（避免把失败误当成已加入）
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('歌单已满，无法加入') })
    expect(within(item).getByText('3 首')).toBeInTheDocument()
  })
})
