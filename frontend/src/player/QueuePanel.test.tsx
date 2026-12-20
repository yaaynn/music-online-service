// 当前播放面板测试：开关与三种关闭方式、当前曲高亮、点击切歌、
// 移除当前/非当前曲的语义、清空队列与打开后的焦点管理
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { MediaInfo } from '../api/files'
import { PlayerProvider, usePlayer } from './PlayerContext'
import type { Track } from './PlayerContext'
import { QueuePanel } from './QueuePanel'

// 构造标签信息（专辑/封面缺省为零值）
function mediaOf(title: string, artist: string): MediaInfo {
  return { title, artist, album: '', hasCover: false, duration: 0 }
}

// 三首测试曲目：覆盖切歌、当前曲移除与队列收缩等场景
const trackA: Track = { path: 'a.mp3', name: 'a.mp3', media: mediaOf('标题A', '歌手A') }
const trackB: Track = { path: 'b.mp3', name: 'b.mp3', media: mediaOf('标题B', '歌手B') }
const trackC: Track = { path: 'c.mp3', name: 'c.mp3', media: mediaOf('标题C', '歌手C') }

// 渲染 PlayerProvider + 探针 + 队列抽屉；player getter 每次访问读取最新上下文（不可解构）
function renderPanel(): { player: ReturnType<typeof usePlayer> } {
  let latest: ReturnType<typeof usePlayer> | null = null
  function Probe() {
    const player = usePlayer()
    latest = player
    return null
  }
  render(
    <PlayerProvider>
      <Probe />
      <QueuePanel />
    </PlayerProvider>,
  )
  return { get player() { return latest! } }
}

// 读取列表项主按钮（按 DOM 顺序），供高亮与序号断言使用
function mainButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.queue-item-main'))
}

describe('当前播放面板', () => {
  it('TestOpenAndCloseWays', async () => {
    const rp = renderPanel()
    // 初始关闭：既无对话框也无遮罩
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.querySelector('.queue-backdrop')).toBeNull()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.toggleQueue() })
    // 打开后：模态对话框、标题、头部与底部两处总数
    expect(screen.getByRole('dialog', { name: '当前播放' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '当前播放' })).toBeInTheDocument()
    expect(screen.getAllByText('共 2 首')).toHaveLength(2)
    const user = userEvent.setup()
    // 方式一：关闭按钮
    await user.click(screen.getByRole('button', { name: '关闭当前播放' }))
    expect(rp.player.queueOpen).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    // 方式二：点击遮罩
    act(() => { rp.player.toggleQueue() })
    fireEvent.click(document.querySelector('.queue-backdrop')!)
    expect(rp.player.queueOpen).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    // 方式三：Esc（监听挂在 document 上）
    act(() => { rp.player.toggleQueue() })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(rp.player.queueOpen).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('TestQueueIndexWidthDigits', () => {
    const rp = renderPanel()
    // 100 首队列的最大序号为 3 位，序号列宽度变量应同步为 3
    const many: Track[] = Array.from({ length: 100 }, (_, i) => ({
      path: `song-${i}.mp3`,
      name: `song-${i}.mp3`,
      media: mediaOf(`歌曲${i}`, '歌手'),
    }))
    act(() => { rp.player.play(many, 0) })
    act(() => { rp.player.toggleQueue() })
    const list = document.querySelector('.queue-list') as HTMLElement
    expect(list.style.getPropertyValue('--queue-index-digits')).toBe('3')
  })

  it('TestCurrentHighlightAndIndex', () => {
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB, trackC], 1) })
    act(() => { rp.player.toggleQueue() })
    const items = document.querySelectorAll('.queue-item')
    expect(items).toHaveLength(3)
    // 仅当前项带高亮类与 aria-current
    expect(items[1]).toHaveClass('queue-item-current')
    expect(items[0]).not.toHaveClass('queue-item-current')
    expect(items[2]).not.toHaveClass('queue-item-current')
    const mains = mainButtons()
    expect(mains[1]).toHaveAttribute('aria-current', 'true')
    expect(mains[0]).not.toHaveAttribute('aria-current')
    expect(mains[2]).not.toHaveAttribute('aria-current')
    // 播放中当前项的序号显示 ▶，其余显示下标 +1
    expect(mains[1].querySelector('.queue-index')?.textContent).toBe('▶')
    expect(mains[0].querySelector('.queue-index')?.textContent).toBe('1')
    expect(mains[2].querySelector('.queue-index')?.textContent).toBe('3')
    // 时长未知时一律占位；当前曲拿到时长后格式化为 mm:ss
    expect(mains[0].querySelector('.queue-duration')?.textContent).toBe('--:--')
    const audio = document.querySelector('audio')!
    Object.defineProperty(audio, 'duration', { value: 125, configurable: true })
    act(() => { audio.dispatchEvent(new Event('timeupdate')) })
    expect(mains[1].querySelector('.queue-duration')?.textContent).toBe('02:05')
    expect(mains[0].querySelector('.queue-duration')?.textContent).toBe('--:--')
  })

  it('TestClickItemSwitchesTrack', async () => {
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.toggleQueue() })
    const user = userEvent.setup()
    // 点击非当前项 → 当前曲切换并自动播放
    await user.click(mainButtons()[1])
    expect(rp.player.current).toBe(trackB)
    expect(rp.player.playing).toBe(true)
    // 新当前项获得高亮与 ▶
    expect(mainButtons()[1]).toHaveAttribute('aria-current', 'true')
    expect(mainButtons()[0]).not.toHaveAttribute('aria-current')
  })

  it('TestRemoveCurrentFallsBackToNext', async () => {
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.toggleQueue() })
    const user = userEvent.setup()
    // 移除当前曲 A → 新队列同位置回落到 B 并自动播放
    await user.click(screen.getByRole('button', { name: '移除 标题A' }))
    expect(rp.player.queue.map((t) => t.path)).toEqual(['b.mp3'])
    expect(rp.player.current).toBe(trackB)
    expect(rp.player.playing).toBe(true)
  })

  it('TestRemoveCurrentTailFallsBackToPrevious', async () => {
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB], 1) })
    act(() => { rp.player.toggleQueue() })
    const user = userEvent.setup()
    // 当前为队尾 B：移除后回落到新队尾 A
    await user.click(screen.getByRole('button', { name: '移除 标题B' }))
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3'])
    expect(rp.player.current).toBe(trackA)
    expect(rp.player.playing).toBe(true)
  })

  it('TestRemoveOtherKeepsCurrent', async () => {
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.toggleQueue() })
    const user = userEvent.setup()
    // 当前为 A：移除其后的 B，队列只剩 A 且当前曲不变
    await user.click(screen.getByRole('button', { name: '移除 标题B' }))
    expect(rp.player.queue.map((t) => t.path)).toEqual(['a.mp3'])
    expect(rp.player.current).toBe(trackA)
    expect(rp.player.playing).toBe(true)
  })

  it('TestClearQueueShowsEmptyState', async () => {
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.toggleQueue() })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '清空队列' }))
    // 队列清空：当前曲为 null、列表替换为空态文案、统计归零
    expect(rp.player.current).toBeNull()
    expect(screen.getByText('当前播放列表是空的')).toBeInTheDocument()
    expect(document.querySelector('.queue-list')).toBeNull()
    expect(screen.getAllByText('共 0 首')).toHaveLength(2)
    // 空队列时清空按钮禁用（面板仍保持打开）
    expect(screen.getByRole('button', { name: '清空队列' })).toBeDisabled()
  })

  it('TestBatchSelectAndRemove', async () => {
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    act(() => { rp.player.toggleQueue() })
    const user = userEvent.setup()
    // 未选中时批量移除按钮禁用
    expect(screen.getByRole('button', { name: '移除所选' })).toBeDisabled()
    // 勾选当前曲 A 与末尾曲 C
    await user.click(screen.getByRole('checkbox', { name: '选择 标题A' }))
    await user.click(screen.getByRole('checkbox', { name: '选择 标题C' }))
    expect(screen.getByRole('button', { name: '移除所选（2）' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: '移除所选（2）' }))
    // 当前曲被移除：自动续播原位置之后第一首保留曲目 B
    expect(rp.player.queue.map((t) => t.path)).toEqual(['b.mp3'])
    expect(rp.player.current).toBe(trackB)
    expect(rp.player.playing).toBe(true)
    // 队列结构变化后选择自动清空，按钮回到禁用
    expect(screen.getByRole('checkbox', { name: '选择 标题B' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: '移除所选' })).toBeDisabled()
  })

  it('TestSelectAllAndSelectionResetOnQueueChange', async () => {
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.toggleQueue() })
    const user = userEvent.setup()
    // 全选：所有曲目复选框同时勾选
    await user.click(screen.getByRole('checkbox', { name: '全选' }))
    expect(screen.getByRole('checkbox', { name: '选择 标题A' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '选择 标题B' })).toBeChecked()
    expect(screen.getByRole('button', { name: '移除所选（2）' })).toBeEnabled()
    // 队列变化（换成新队列）后下标可能错位：选择必须清空
    act(() => { rp.player.play([trackA, trackB, trackC], 0) })
    expect(screen.getByRole('checkbox', { name: '选择 标题A' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: '选择 标题C' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: '全选' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: '移除所选' })).toBeDisabled()
  })

  it('TestFocusOnCloseAndTrap', async () => {
    let latest: ReturnType<typeof usePlayer> | null = null
    function Probe() {
      const player = usePlayer()
      latest = player
      return null
    }
    // 外部触发按钮：验证关闭后焦点恢复到打开前的元素
    function Opener() {
      const { toggleQueue } = usePlayer()
      return (
        <button type="button" onClick={toggleQueue}>打开列表</button>
      )
    }
    render(
      <PlayerProvider>
        <Probe />
        <Opener />
        <QueuePanel />
      </PlayerProvider>,
    )
    act(() => { latest!.play([trackA, trackB], 0) })
    const user = userEvent.setup()
    const opener = screen.getByRole('button', { name: '打开列表' })
    await user.click(opener)
    // 打开后焦点落在关闭按钮
    const closeButton = screen.getByRole('button', { name: '关闭当前播放' })
    expect(closeButton).toHaveFocus()
    // Shift+Tab 从首元素回绕到末尾（清空队列），Tab 再从末元素回到开头
    fireEvent.keyDown(closeButton, { key: 'Tab', shiftKey: true })
    const clearButton = screen.getByRole('button', { name: '清空队列' })
    expect(clearButton).toHaveFocus()
    fireEvent.keyDown(clearButton, { key: 'Tab' })
    expect(closeButton).toHaveFocus()
    // 关闭后焦点恢复到打开它的按钮
    await user.click(closeButton)
    expect(opener).toHaveFocus()
  })

  it('TestResizeWidthByKeyboardAndPersist', () => {
    // 宽度可通过把手左右键调整，并写入本地存储；重新打开时沿用上次宽度
    localStorage.removeItem('music-online-queue-width')
    const rp = renderPanel()
    act(() => { rp.player.play([trackA, trackB], 0) })
    act(() => { rp.player.toggleQueue() })
    const handle = screen.getByRole('separator', { name: '调整播放列表宽度' })
    const panel = screen.getByRole('dialog', { name: '当前播放' })
    // 默认宽度 380
    expect(panel).toHaveStyle({ width: '380px' })

    // 左方向键加宽 16px，并落盘
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(panel).toHaveStyle({ width: '396px' })
    expect(localStorage.getItem('music-online-queue-width')).toBe('396')
    // 右方向键收窄回原宽度
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(panel).toHaveStyle({ width: '380px' })

    // 写入一个已保存的宽度后重新渲染：初始宽度读取本地存储
    cleanup()
    localStorage.setItem('music-online-queue-width', '520')
    const rp2 = renderPanel()
    act(() => { rp2.player.toggleQueue() })
    expect(screen.getByRole('dialog', { name: '当前播放' })).toHaveStyle({ width: '520px' })
    localStorage.removeItem('music-online-queue-width')
  })
})
