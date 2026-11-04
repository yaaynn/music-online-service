// 上传按钮测试：目标已存在（409）时的改名重试流程（冲突对话框 + 仅重发 complete）、
// 空名/连续冲突/重试失败继续队列与汇总、主动取消整批并清理服务端会话，
// 以及条目列表下载链接的地址与 401 兜底契约
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { UploadButton } from './UploadButton'
import { UPLOAD_SESSIONS_KEY } from './sessions'
import { EntryList } from '../files/EntryList'
import { downloadUrl } from '../api/files'
import type { Entry } from '../api/files'
import { UNAUTHORIZED_EVENT } from '../api/client'
import { renderWithProviders } from '../test/helpers'
import { server } from '../test/msw-handlers'

// 每个用例前清除上传续传记录：避免未完成的冲突/失败用例留下记录影响后续请求序列
beforeEach(() => {
  localStorage.removeItem(UPLOAD_SESSIONS_KEY)
})

// 构造普通文件条目（media 置 null，大小 1 字节）
function fileEntry(name: string): Entry {
  return { name, isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null, readOnly: false }
}

describe('上传按钮', () => {
  it('TestUploadConflictRetry', async () => {
    // 收集三接口请求；complete 第一次返回 409 冲突、第二次（改名重试）成功
    const inits: unknown[] = []
    const chunkIndexes: string[] = []
    const completes: unknown[] = []
    server.use(
      http.post('*/api/upload/init', async ({ request }) => {
        inits.push(await request.json())
        return HttpResponse.json({ uploadId: 'test-upload-id' })
      }),
      http.post('*/api/upload/chunk', async ({ request }) => {
        chunkIndexes.push(new URL(request.url).searchParams.get('index') ?? '')
        return HttpResponse.json({})
      }),
      http.post('*/api/upload/complete', async ({ request }) => {
        completes.push(await request.json())
        return completes.length === 1
          ? HttpResponse.json({ error: '目标文件已存在' }, { status: 409 })
          : HttpResponse.json({ path: 'a/x (1).bin' })
      }),
    )
    // 全部完成回调：以 spy 验证父组件刷新列表的接线
    let uploaded = false
    renderWithProviders(
      <UploadButton currentPath="a" onUploaded={() => { uploaded = true }} />,
      { user: 'alice' },
    )
    const user = userEvent.setup()
    // 经隐藏的文件选择框上传 10 字节文件（默认块大小 → 单块）
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, new File([new Uint8Array(10)], 'x.bin'))
    // 409 → 冲突对话框出现，且显示后端返回的原因文案
    expect(await screen.findByText('目标文件已存在')).toBeInTheDocument()
    // 新文件名输入初始为空（防止不改名直接覆盖、必然再次 409）
    expect(screen.getByLabelText('新文件名')).toHaveValue('')
    // 输入新文件名并点"覆盖"
    const nameInput = screen.getByLabelText('新文件名')
    await user.type(nameInput, 'x (1).bin')
    await user.click(screen.getByRole('button', { name: '覆盖' }))
    // 第二次 complete 已发出（仅重发 complete：init 1 次、chunk 1 次不变）
    await waitFor(() => expect(completes).toHaveLength(2))
    expect(inits).toHaveLength(1)
    expect(chunkIndexes).toEqual(['0'])
    // 第一次 complete 为原始文件名；第二次仅换新文件名，uploadId/path 不变
    expect(completes[0]).toEqual({ uploadId: 'test-upload-id', path: 'a', filename: 'x.bin' })
    expect(completes[1]).toEqual({ uploadId: 'test-upload-id', path: 'a', filename: 'x (1).bin' })
    // 全部处理完后回调 onUploaded（父组件刷新列表）
    await waitFor(() => expect(uploaded).toBe(true))
  })

  it('TestConflictEmptyNameRejected', async () => {
    // complete 始终返回 409：用于验证空名提交会被就地拦截（不重发 complete、不关闭对话框）
    let completes = 0
    server.use(
      http.post('*/api/upload/init', () => HttpResponse.json({ uploadId: 'u1' })),
      http.post('*/api/upload/chunk', () => HttpResponse.json({})),
      http.post('*/api/upload/complete', () => {
        completes += 1
        return HttpResponse.json({ error: '目标文件已存在' }, { status: 409 })
      }),
    )
    renderWithProviders(
      <UploadButton currentPath="a" onUploaded={() => {}} />,
      { user: 'alice' },
    )
    const user = userEvent.setup()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, new File([new Uint8Array(10)], 'x.bin'))
    await screen.findByText('目标文件已存在')
    // 不输入新文件名直接点"覆盖"：就地显示校验提示，对话框保持打开
    await user.click(screen.getByRole('button', { name: '覆盖' }))
    expect(await screen.findByText('请输入新文件名')).toBeInTheDocument()
    expect(screen.getByLabelText('新文件名')).toBeInTheDocument()
    // 未重发 complete
    expect(completes).toBe(1)
  })

  it('TestConflictRetryAgainConflicts', async () => {
    // 首次 409 → 改名后仍 409 → 再次弹框（带新的后端原因）→ 再次改名成功
    const completes: unknown[] = []
    server.use(
      http.post('*/api/upload/init', () => HttpResponse.json({ uploadId: 'u1' })),
      http.post('*/api/upload/chunk', () => HttpResponse.json({})),
      http.post('*/api/upload/complete', async ({ request }) => {
        completes.push(await request.json())
        if (completes.length === 1) {
          return HttpResponse.json({ error: '目标文件已存在' }, { status: 409 })
        }
        if (completes.length === 2) {
          return HttpResponse.json({ error: '新文件名也已存在' }, { status: 409 })
        }
        return HttpResponse.json({ path: 'a/x (2).bin' })
      }),
    )
    renderWithProviders(
      <UploadButton currentPath="a" onUploaded={() => {}} />,
      { user: 'alice' },
    )
    const user = userEvent.setup()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, new File([new Uint8Array(10)], 'x.bin'))
    await screen.findByText('目标文件已存在')
    await user.type(screen.getByLabelText('新文件名'), 'x (1).bin')
    await user.click(screen.getByRole('button', { name: '覆盖' }))
    // 第二次 complete 仍冲突：冲突框重新弹出并显示新的后端原因
    expect(await screen.findByText('新文件名也已存在')).toBeInTheDocument()
    await user.type(screen.getByLabelText('新文件名'), 'x (2).bin')
    await user.click(screen.getByRole('button', { name: '覆盖' }))
    await waitFor(() => expect(completes).toHaveLength(3))
    expect(completes[1]).toEqual({ uploadId: 'u1', path: 'a', filename: 'x (1).bin' })
    expect(completes[2]).toEqual({ uploadId: 'u1', path: 'a', filename: 'x (2).bin' })
  })

  it('TestRetryFailureContinuesWithSummary', async () => {
    // f1 改名重试落位失败（500）后不得中止队列：f2 继续上传，结束后给出失败汇总
    const inits: string[] = []
    const completes: string[] = []
    server.use(
      http.post('*/api/upload/init', async ({ request }) => {
        const body = await request.json() as { filename: string }
        inits.push(body.filename)
        return HttpResponse.json({ uploadId: `u-${body.filename}` })
      }),
      http.post('*/api/upload/chunk', () => HttpResponse.json({})),
      http.post('*/api/upload/complete', async ({ request }) => {
        const body = await request.json() as { filename: string }
        completes.push(body.filename)
        if (body.filename === 'f1.bin') {
          return HttpResponse.json({ error: '目标文件已存在' }, { status: 409 })
        }
        if (body.filename === 'f1-renamed.bin') {
          return HttpResponse.json({ error: '落位失败' }, { status: 500 })
        }
        return HttpResponse.json({ path: `a/${body.filename}` })
      }),
    )
    renderWithProviders(
      <UploadButton currentPath="a" onUploaded={() => {}} />,
      { user: 'alice' },
    )
    const user = userEvent.setup()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, [
      new File([new Uint8Array(10)], 'f1.bin'),
      new File([new Uint8Array(10)], 'f2.bin'),
    ])
    await screen.findByText('目标文件已存在')
    await user.type(screen.getByLabelText('新文件名'), 'f1-renamed.bin')
    await user.click(screen.getByRole('button', { name: '覆盖' }))
    // 重试失败后继续处理下一个文件
    await waitFor(() => expect(completes).toEqual(['f1.bin', 'f1-renamed.bin', 'f2.bin']))
    expect(inits).toEqual(['f1.bin', 'f2.bin'])
    // 全部处理结束后显示失败汇总
    expect(await screen.findByText('1 个文件上传失败：f1.bin')).toBeInTheDocument()
  })

  it('TestChunkFailureNotConflictAndContinues', async () => {
    // 分片写入 500（非 409）不得误判为"文件已存在"：应就地报错并继续处理下一个文件
    const inits: string[] = []
    const completes: string[] = []
    server.use(
      http.post('*/api/upload/init', async ({ request }) => {
        const body = await request.json() as { filename: string }
        inits.push(body.filename)
        return HttpResponse.json({ uploadId: body.filename })
      }),
      http.post('*/api/upload/chunk', ({ request }) => {
        const uploadId = new URL(request.url).searchParams.get('uploadId')
        // 第一个文件的分片写入失败；第二个文件正常写入
        return uploadId === 'f1.bin'
          ? HttpResponse.json({ error: '写入分片失败' }, { status: 500 })
          : HttpResponse.json({})
      }),
      http.post('*/api/upload/complete', async ({ request }) => {
        const body = await request.json() as { filename: string }
        completes.push(body.filename)
        return HttpResponse.json({ path: `a/${body.filename}` })
      }),
    )
    renderWithProviders(
      <UploadButton currentPath="a" onUploaded={() => {}} />,
      { user: 'alice' },
    )
    const user = userEvent.setup()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, [
      new File([new Uint8Array(10)], 'f1.bin'),
      new File([new Uint8Array(10)], 'f2.bin'),
    ])
    // 队列继续：第二个文件仍发起 init 并完成落位
    // 首个文件的分片失败会先经历默认退避重试（500ms + 1s），故放宽等待上限
    await waitFor(() => expect(inits).toEqual(['f1.bin', 'f2.bin']), { timeout: 3000 })
    expect(completes).toEqual(['f2.bin'])
    // 不得弹出冲突对话框（500 不是 409）
    expect(screen.queryByRole('dialog', { name: '文件已存在' })).not.toBeInTheDocument()
    // 失败就地以中文汇总提示
    expect(await screen.findByText('1 个文件上传失败：f1.bin')).toBeInTheDocument()
  })

  it('TestCancelStopsBatchAndCleansSession', async () => {
    // 分片请求挂起，取消按钮中止整批：只处理当前文件，清理服务端会话，不显示失败汇总
    let cancelCalls = 0
    let chunkStarted = false
    let releaseChunk: () => void = () => {}
    const gate = new Promise<void>((resolve) => { releaseChunk = resolve })
    server.use(
      http.post('*/api/upload/init', () => HttpResponse.json({ uploadId: 'u1' })),
      http.post('*/api/upload/chunk', async () => {
        chunkStarted = true
        await gate
        return HttpResponse.json({})
      }),
      http.post('*/api/upload/cancel', () => {
        cancelCalls += 1
        return HttpResponse.json({ ok: true })
      }),
    )
    renderWithProviders(
      <UploadButton currentPath="a" onUploaded={() => {}} />,
      { user: 'alice' },
    )
    const user = userEvent.setup()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, [
      new File([new Uint8Array(10)], 'a.bin'),
      new File([new Uint8Array(10)], 'b.bin'),
    ])
    // 等首个分片请求真正开始，再点取消，确保中止的是在途请求
    await waitFor(() => expect(chunkStarted).toBe(true))
    await user.click(await screen.findByRole('button', { name: '取消' }))
    // 无论 abort 是否直接打断 MSW 的挂起响应，都放行请求，避免用例悬挂
    releaseChunk()

    // 显示中性提示，不计入失败汇总
    expect(await screen.findByText('已取消上传')).toBeInTheDocument()
    expect(screen.queryByText(/个文件上传失败/)).not.toBeInTheDocument()
    // 服务端会话被取消，且队列未继续到第二个文件（init 只发生一次）
    await waitFor(() => expect(cancelCalls).toBe(1))
    expect(screen.queryByText('b.bin')).not.toBeInTheDocument()
  })

  it('TestSuccessNotifiesFilesChanged', async () => {
    // 上传成功落位后广播文件变更：其他标签页/页面的音乐库等需要重拉
    let uploaded = false
    renderWithProviders(
      <UploadButton currentPath="a" onUploaded={() => { uploaded = true }} />,
      { user: 'alice' },
    )
    const user = userEvent.setup()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    await user.upload(input, new File([new Uint8Array(10)], 'ok.bin'))
    await waitFor(() => expect(uploaded).toBe(true))
    // 信标写入 localStorage 即代表广播已发出（默认 complete handler 返回成功）
    expect(localStorage.getItem('mos:files-changed-at')).not.toBeNull()
  })

  it('TestDownloadUnauthorizedNoNavigation', async () => {
    // 会话失效：点击下载先经 ensureAuthorized 的 me 请求，401 广播后不得发起下载导航
    renderWithProviders(
      <EntryList entries={[fileEntry('x.bin')]} currentPath="a" onPlay={() => {}} />,
      { user: 'alice' },
    )
    // 收集点击后新增的 me 请求次数：确保点击确实触发了会话校验
    let meCalls = 0
    server.use(
      http.get('*/api/auth/me', () => {
        meCalls += 1
        return HttpResponse.json({ error: '未登录' }, { status: 401 })
      }),
    )
    const unauthorized = vi.fn()
    window.addEventListener(UNAUTHORIZED_EVENT, unauthorized)
    // 用全局 location 桩记录（并阻止）下载导航：
    // href 需提供合法的基准地址，否则 MSW 解析相对请求 URL 会抛 Invalid URL
    let navigatedTo = ''
    const fakeLocation = {
      pathname: '/files',
      get href() { return navigatedTo === '' ? 'http://localhost/files' : navigatedTo },
      set href(value: string) { navigatedTo = value },
    }
    vi.stubGlobal('location', fakeLocation)
    try {
      const callsBefore = meCalls
      const user = userEvent.setup()
      await user.click(screen.getByRole('link', { name: '下载' }))
      // 点击确实触发了会话校验，且 401 广播已发出
      await waitFor(() => expect(meCalls).toBeGreaterThan(callsBefore))
      await waitFor(() => expect(unauthorized).toHaveBeenCalled())
      // 未发生下载导航
      expect(navigatedTo).toBe('')
    } finally {
      window.removeEventListener(UNAUTHORIZED_EVENT, unauthorized)
      vi.unstubAllGlobals()
    }
  })

  it('TestDownloadLink', () => {
    // 条目"下载"应为 <a> 链接，href 由 downloadUrl 生成（含目录前缀与编码）
    // （renderWithProviders 已内置 MemoryRouter，无需再包一层）
    renderWithProviders(
      <EntryList entries={[fileEntry('x.bin')]} currentPath="a" onPlay={() => {}} />,
      { user: 'alice' },
    )
    expect(screen.getByRole('link', { name: '下载' })).toHaveAttribute('href', downloadUrl('a/x.bin'))
  })
})
