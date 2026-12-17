// 歌词组件测试：同步歌词高亮随进度切换、点击行跳转、无歌词/非同步歌词降级、
// 请求失败降级，以及切歌复位与旧请求迟到响应的丢弃
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import type { LyricsResult } from '../api/media'
import { Lyrics } from './Lyrics'
import { notifyLyricsChanged } from './lyricsEvents'
import { server } from '../test/msw-handlers'

// 同步歌词样例：首行时间非 0，便于验证“早于首行无高亮”的边界
const syncedResult: LyricsResult = {
  synced: true,
  source: 'lrc',
  lines: [
    { time: 5, text: '第一句' },
    { time: 15, text: '第二句' },
    { time: 25, text: '第三句' },
    { time: 35, text: '第四句' },
  ],
}

// 断言当前唯一高亮的歌词行；name 为 null 表示应无任何高亮
function expectActiveLine(name: string | null): void {
  const active = document.querySelectorAll('.lyrics-line-active')
  expect(active).toHaveLength(name === null ? 0 : 1)
  if (name !== null) {
    expect(active[0]).toBe(screen.getByRole('button', { name }))
    expect(active[0]).toHaveAttribute('aria-current', 'true')
  }
  // 非当前行不得残留 aria-current
  for (const button of screen.getAllByRole('button')) {
    if (button !== active[0]) {
      expect(button).not.toHaveAttribute('aria-current')
    }
  }
}

describe('歌词组件', () => {
  it('TestSyncedHighlightFollowsPosition', async () => {
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(syncedResult)),
    )
    const onSeek = vi.fn()
    const { rerender } = render(<Lyrics path="a.mp3" position={2} onSeek={onSeek} />)
    // 等歌词加载完成
    await screen.findByRole('button', { name: '第一句' })
    // 进度早于首行时间：无高亮
    expectActiveLine(null)

    // 推进、变速与跳转回退混合序列：每次 position 变化都应立即重算高亮
    const steps: Array<[number, string | null]> = [
      [5, '第一句'],      // 与首行时间相等（边界包含）
      [9.9, '第一句'],
      [15, '第二句'],
      [24.99, '第二句'],
      [25, '第三句'],
      [30, '第三句'],
      [12, '第一句'],     // 跳转回退（介于首行与第二行之间）
      [100, '第四句'],    // 超出末行时间：定格最后一行
    ]
    for (const [pos, name] of steps) {
      rerender(<Lyrics path="a.mp3" position={pos} onSeek={onSeek} />)
      expectActiveLine(name)
    }
  })

  it('TestScrollsContainerOnly', async () => {
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(syncedResult)),
    )
    const onSeek = vi.fn()
    const { rerender } = render(<Lyrics path="a.mp3" position={2} onSeek={onSeek} />)
    // 等歌词加载完成（此时无高亮行）
    await screen.findByRole('button', { name: '第一句' })
    const container = document.querySelector('.lyrics-scroll')!
    const rows = document.querySelectorAll('.lyrics-line')
    // 模拟真实布局：容器高 400，第二行顶部距容器顶 500 → 居中位移 500-(400-40)/2=320
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(
      { top: 100, height: 400, bottom: 500, left: 0, right: 0, width: 300, x: 0, y: 100, toJSON: () => ({}) } as DOMRect,
    )
    vi.spyOn(rows[1], 'getBoundingClientRect').mockReturnValue(
      { top: 600, height: 40, bottom: 640, left: 0, right: 0, width: 300, x: 0, y: 600, toJSON: () => ({}) } as DOMRect,
    )
    // 先高亮首行，再推进到第二行：只有高亮行变化时才滚动
    rerender(<Lyrics path="a.mp3" position={5} onSeek={onSeek} />)
    rerender(<Lyrics path="a.mp3" position={15} onSeek={onSeek} />)
    // 滚动发生在歌词容器自身，而不是整页（不再调用 scrollIntoView）
    expect(document.querySelector('.lyrics-line-active')?.textContent).toBe('第二句')
    expect(container.scrollTop).toBe(320)
  })

  it('TestClickLineSeeks', async () => {
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(syncedResult)),
    )
    const onSeek = vi.fn()
    render(<Lyrics path="a.mp3" position={0} onSeek={onSeek} />)
    const user = userEvent.setup()
    // 点击行应回传该行精确的秒数
    await user.click(await screen.findByRole('button', { name: '第三句' }))
    expect(onSeek).toHaveBeenCalledTimes(1)
    expect(onSeek).toHaveBeenCalledWith(25)
    await user.click(screen.getByRole('button', { name: '第一句' }))
    expect(onSeek).toHaveBeenLastCalledWith(5)
  })

  it('TestNoLyrics', async () => {
    // 显式覆盖默认 handler，锁定 source='none' 的降级契约
    server.use(
      http.get('*/api/media/lyrics', () =>
        HttpResponse.json({ synced: false, source: 'none', lines: [] })),
    )
    const onSeek = vi.fn()
    render(<Lyrics path="a.mp3" position={10} onSeek={onSeek} />)
    const empty = await screen.findByText('暂无歌词')
    expect(empty).toHaveClass('lyrics-empty')
    // 无歌词时不渲染可点击歌词行（工具栏按钮不计入）
    expect(document.querySelectorAll('.lyrics-line')).toHaveLength(0)
    expect(onSeek).not.toHaveBeenCalled()
  })

  it('TestStaticLyrics', async () => {
    // 有文本但无时间轴：静态展示
    const staticResult: LyricsResult = {
      synced: false,
      source: 'embedded',
      lines: [
        { time: 0, text: '静态一' },
        { time: 10, text: '静态二' },
      ],
    }
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(staticResult)),
    )
    const onSeek = vi.fn()
    render(<Lyrics path="a.mp3" position={10} onSeek={onSeek} />)
    const first = await screen.findByText('静态一')
    expect(screen.getByText('静态二')).toBeInTheDocument()
    // 静态容器存在且包含歌词文本
    const staticBox = document.querySelector('.lyrics-static')
    expect(staticBox).not.toBeNull()
    expect(staticBox).toContainElement(first)
    // 不高亮、不渲染歌词行按钮，点击文本不触发 seek
    expect(document.querySelectorAll('.lyrics-line-active')).toHaveLength(0)
    expect(document.querySelectorAll('.lyrics-line')).toHaveLength(0)
    const user = userEvent.setup()
    await user.click(first)
    expect(onSeek).not.toHaveBeenCalled()
  })

  it('TestLyricsLoadError', async () => {
    // 500 失败分支：只展示降级文案，不抛错
    server.use(
      http.get('*/api/media/lyrics', () =>
        HttpResponse.json({ error: '歌词解析失败' }, { status: 500 })),
    )
    const onSeek = vi.fn()
    render(<Lyrics path="a.mp3" position={0} onSeek={onSeek} />)
    const failed = await screen.findByText('歌词加载失败')
    expect(failed).toHaveClass('lyrics-empty')
    expect(document.querySelectorAll('.lyrics-line')).toHaveLength(0)
  })

  it('TestSwitchTrackResetsAndIgnoresStale', async () => {
    const oldResult: LyricsResult = {
      synced: true,
      source: 'lrc',
      lines: [
        { time: 0, text: '旧歌第一句' },
        { time: 10, text: '旧歌第二句' },
      ],
    }
    const newResult: LyricsResult = {
      synced: true,
      source: 'lrc',
      lines: [{ time: 0, text: '新歌第一句' }],
    }
    // 旧曲响应由闸门控制，模拟切歌后才返回的迟到响应
    let releaseOld!: () => void
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve })
    const requested: string[] = []
    server.use(
      http.get('*/api/media/lyrics', async ({ request }) => {
        const path = new URL(request.url).searchParams.get('path') ?? ''
        requested.push(path)
        if (path === 'a.mp3') {
          await oldGate
          return HttpResponse.json(oldResult)
        }
        return HttpResponse.json(newResult)
      }),
    )
    const onSeek = vi.fn()
    const { rerender } = render(<Lyrics path="a.mp3" position={0} onSeek={onSeek} />)
    // 旧请求在途：保持加载态
    expect(screen.getByText('歌词加载中…')).toBeInTheDocument()

    // 切歌：清空旧歌词并立即请求新曲歌词
    rerender(<Lyrics path="b.mp3" position={0} onSeek={onSeek} />)
    expect(await screen.findByRole('button', { name: '新歌第一句' })).toBeInTheDocument()
    // 新曲滚动容器从顶部开始
    expect(document.querySelector('.lyrics-scroll')!.scrollTop).toBe(0)

    // 放行旧响应：应被 cancelled 标记丢弃，不得覆盖新歌歌词
    await act(async () => {
      releaseOld()
      await oldGate
      // 留出一轮宏任务，让旧响应的解析与可能的 setState 完成
      await new Promise((resolve) => { setTimeout(resolve, 0) })
    })
    expect(screen.queryByText('旧歌第一句')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '新歌第一句' })).toBeInTheDocument()
    // 切歌确实按新路径重新发起请求
    expect(requested).toEqual(['a.mp3', 'b.mp3'])
  })

  it('TestTranslationModes', async () => {
    // 关联歌词带翻译：默认两者都显示，可切换为只显示翻译/只显示原文
    localStorage.removeItem('music-online-lyrics-mode')
    const translated: LyricsResult = {
      synced: true,
      source: 'bound',
      lines: [
        { time: 5, text: '原文一' },
        { time: 15, text: '原文二' },
      ],
      translation: [
        { time: 5, text: '译文一' },
        { time: 15, text: '译文二' },
      ],
    }
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(translated)),
    )
    const user = userEvent.setup()
    render(<Lyrics path="a.mp3" position={6} duration={60} onSeek={vi.fn()} />)
    // 歌词行文本被拆成逐字 span，按高亮行整体文本断言
    await waitFor(() => {
      expect(document.querySelector('.lyrics-line-active')).not.toBeNull()
    })
    const activeText = (): string => document.querySelector('.lyrics-line-active')?.textContent ?? ''
    expect(activeText()).toContain('原文一')
    expect(activeText()).toContain('译文一')
    // 翻译行与原文同步逐字填充（5→15 区间估算 1.5s，6 秒时约 2/3 → 2 个已唱字符）
    expect(
      document.querySelectorAll('.lyrics-line-active .lyrics-translation .lyrics-char-sung'),
    ).toHaveLength(2)

    // 只显示翻译：原文行不再渲染
    await user.click(screen.getByRole('button', { name: '翻译' }))
    expect(activeText()).toBe('译文一')

    // 只显示原文：翻译行不再渲染
    await user.click(screen.getByRole('button', { name: '原文' }))
    expect(activeText()).toBe('原文一')

    // 恢复默认，避免影响后续用例
    await user.click(screen.getByRole('button', { name: '两者' }))
  })

  it('TestKaraokeFillsCurrentLine', async () => {
    // 逐字填充：5→15 区间按字数估算 1.5s，5.75 秒时约 50% → 3 字中 2 字已唱
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(syncedResult)),
    )
    const onSeek = vi.fn()
    const { rerender } = render(
      <Lyrics path="a.mp3" position={5.75} duration={60} onSeek={onSeek} />,
    )
    await screen.findByRole('button', { name: '第一句' })
    const active = document.querySelector('.lyrics-line-active')!
    expect(active.querySelectorAll('.lyrics-char-sung')).toHaveLength(2)

    // 非当前行不拆字符，避免无谓的节点膨胀
    expect(
      screen.getByRole('button', { name: '第二句' }).querySelectorAll('.lyrics-char'),
    ).toHaveLength(0)

    // 切换到下一行后，上一行恢复为普通文本；新行继续逐字填充
    rerender(<Lyrics path="a.mp3" position={15.75} duration={60} onSeek={onSeek} />)
    expect(
      screen.getByRole('button', { name: '第一句' }).querySelectorAll('.lyrics-char'),
    ).toHaveLength(0)
    expect(document.querySelectorAll('.lyrics-line-active .lyrics-char-sung').length)
      .toBeGreaterThan(0)
  })

  it('TestScrollAreaHasCenteringSpacers', async () => {
    // 滚动区首尾各有占位：让第一行/最后一行也能滚到正中
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(syncedResult)),
    )
    render(<Lyrics path="a.mp3" position={5} onSeek={vi.fn()} />)
    await waitFor(() => {
      expect(document.querySelector('.lyrics-scroll')).not.toBeNull()
    })
    expect(document.querySelectorAll('.lyrics-scroll > .lyrics-spacer')).toHaveLength(2)
  })

  it('TestLyricsSearchDialogBindsResult', async () => {
    // 搜索弹窗：打开即本地搜索（不带 online），勾选后才传 online=1；
    // 选择结果即提交绑定请求并关闭弹窗，且主界面歌词立即刷新为绑定后的内容
    localStorage.removeItem('music-online-lyrics-mode')
    const searchCalls: URLSearchParams[] = []
    let bindBody: { song: string; resultId: string } | null = null
    let bound = false
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json(bound
        ? { synced: true, source: 'bound', lines: [{ time: 0, text: '绑定后第一句' }] }
        : syncedResult)),
      http.get('*/api/lyrics/search', ({ request }) => {
        searchCalls.push(new URL(request.url).searchParams)
        return HttpResponse.json({
          results: [{
            id: 'local:a.lrc',
            kind: 'local',
            title: '候选歌词',
            artist: '',
            album: '',
            duration: 0,
            synced: true,
            hasTranslation: false,
            file: 'a.lrc',
            preview: [{ time: 0, text: '候选首行' }],
          }],
        })
      }),
      http.post('*/api/lyrics/bind', async ({ request }) => {
        bindBody = await request.json() as { song: string; resultId: string }
        bound = true
        return HttpResponse.json({ translated: false })
      }),
    )

    const user = userEvent.setup()
    render(
      <Lyrics path="a.mp3" title="晴天" artist="周杰伦" position={0} onSeek={vi.fn()} />,
    )
    await screen.findByRole('button', { name: '第一句' })

    await user.click(screen.getByRole('button', { name: '搜索歌词' }))
    // 打开即按默认来源（自动：LRCLIB 优先）搜索；歌名/歌手分开提交
    await screen.findByText('候选歌词')
    expect(searchCalls[0].get('source')).toBe('auto')
    expect(screen.getByRole('combobox', { name: '歌词源' })).toHaveValue('auto')
    expect(searchCalls[0].get('title')).toBe('晴天')
    expect(searchCalls[0].get('artist')).toBe('周杰伦')
    expect(screen.getByRole('textbox', { name: '歌曲名称' })).toHaveValue('晴天')
    expect(screen.getByRole('textbox', { name: '歌手' })).toHaveValue('周杰伦')

    // 切换歌词源立即重搜
    await user.selectOptions(screen.getByRole('combobox', { name: '歌词源' }), 'qq')
    await waitFor(() => {
      expect(searchCalls.some((p) => p.get('source') === 'qq')).toBe(true)
    })

    await user.click(screen.getByRole('button', { name: '使用' }))
    await waitFor(() => { expect(bindBody).not.toBeNull() })
    expect(bindBody).toEqual({ song: 'a.mp3', resultId: 'local:a.lrc' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '搜索歌词' })).not.toBeInTheDocument()
    })
    // 绑定成功后主界面歌词重新拉取并展示新内容
    expect(await screen.findByRole('button', { name: '绑定后第一句' })).toBeInTheDocument()
  })

  it('TestReloadsLyricsOnLyricsChangedEvent', async () => {
    // 其他入口（如桌面歌词搜索窗）绑定歌词后广播事件：主界面歌词应重新拉取并更新
    let lyric = '旧歌词'
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json({
        synced: true,
        source: 'bound',
        lines: [{ time: 0, text: lyric }],
      })),
    )
    render(<Lyrics path="a.mp3" position={0} onSeek={vi.fn()} />)
    await screen.findByRole('button', { name: '旧歌词' })

    lyric = '新歌词'
    act(() => { notifyLyricsChanged() })
    expect(await screen.findByRole('button', { name: '新歌词' })).toBeInTheDocument()
  })

  it('TestReloadsLyricsOnDesktopChangedEvent', async () => {
    // 桌面端主进程转发 lyrics:changed（桌面歌词搜索窗完成绑定）：同样重新拉取
    let lyric = '桌面旧歌词'
    let trigger: (() => void) | null = null
    window.mosDesktop = {
      isDesktop: true,
      updateLyrics: vi.fn(),
      toggleLyricsWindow: vi.fn(),
      onLyricsChanged: (callback) => {
        trigger = callback
        return () => { trigger = null }
      },
    }
    server.use(
      http.get('*/api/media/lyrics', () => HttpResponse.json({
        synced: true,
        source: 'bound',
        lines: [{ time: 0, text: lyric }],
      })),
    )
    try {
      render(<Lyrics path="a.mp3" position={0} onSeek={vi.fn()} />)
      await screen.findByRole('button', { name: '桌面旧歌词' })
      expect(trigger).not.toBeNull()

      lyric = '桌面新歌词'
      act(() => { trigger?.() })
      expect(await screen.findByRole('button', { name: '桌面新歌词' })).toBeInTheDocument()
    } finally {
      delete window.mosDesktop
    }
  })
})
