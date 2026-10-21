// 上传按钮测试：目标已存在（409）时的改名重试流程（冲突对话框 + 仅重发 complete），
// 以及条目列表下载链接的地址契约（钉住断言）
import { describe, expect, it } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { UploadButton } from './UploadButton'
import { EntryList } from '../files/EntryList'
import { downloadUrl } from '../api/files'
import type { Entry } from '../api/files'
import { renderWithProviders } from '../test/helpers'
import { server } from '../test/msw-handlers'

// 构造普通文件条目（media 置 null，大小 1 字节）
function fileEntry(name: string): Entry {
  return { name, isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null }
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
    // 输入新文件名并点"覆盖"
    const nameInput = screen.getByLabelText('新文件名')
    await user.clear(nameInput)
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
