// 去重面板测试：扫描结果渲染、默认保留第一个/勾选其余、只读库文件同样可移动、
// 保留规则切换、筛选、移动请求体与结果展示、扫描/移动错误提示
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DedupeDialog } from './DedupeDialog'
import type { DedupeFile, DedupeGroup, DedupeMoveResult, DedupeScanResult } from '../api/dedupe'
import type { MediaInfo } from '../api/files'

// 音频标签工厂：默认只有标题
function media(title: string, artist = '', album = '', duration = 0): MediaInfo {
  return { title, artist, album, hasCover: false, duration }
}

// 重复文件工厂：默认 1KB、可写、无标签
function makeFile(path: string, hash: string, overrides: Partial<DedupeFile> = {}): DedupeFile {
  return {
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    size: 1024,
    modTime: '2026-01-01T00:00:00Z',
    readOnly: false,
    media: null,
    hash,
    ...overrides,
  }
}

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

// A 组：3 个同内容文件，其中 lib/1.mp3 位于只读库；a/2.mp3 标签最完整
const groupA: DedupeGroup = {
  hash: HASH_A,
  size: 1024,
  files: [
    makeFile('a/1.mp3', HASH_A),
    makeFile('a/2.mp3', HASH_A, { media: media('标题A', '歌手A', '专辑A', 200) }),
    makeFile('lib/1.mp3', HASH_A, { readOnly: true }),
  ],
}

// B 组：2 个同内容文件（2KB）
const groupB: DedupeGroup = {
  hash: HASH_B,
  size: 2048,
  files: [
    makeFile('b/1.mp3', HASH_B, { size: 2048 }),
    makeFile('c/1.mp3', HASH_B, { size: 2048 }),
  ],
}

// 扫描结果：2 组共 5 个文件，多余 3 个，可释放 4KB
const scanResult: DedupeScanResult = {
  groups: [groupA, groupB],
  summary: {
    groupCount: 2,
    duplicateFiles: 3,
    reclaimableBytes: 4096,
    scannedFiles: 5,
    hashedFiles: 5,
    elapsedMs: 120,
  },
  errors: [],
}

// 移动成功响应：两组各移动 1 个文件
const moveResult: DedupeMoveResult = {
  backupDir: '.dedupe-backup/t',
  manifestPath: '.dedupe-backup/t/manifest-1.json',
  okCount: 2,
  freedBytes: 3072,
  results: [
    { path: 'a/2.mp3', ok: true, finalPath: '.dedupe-backup/t/a/2.mp3' },
    { path: 'c/1.mp3', ok: true, finalPath: '.dedupe-backup/t/c/1.mp3' },
  ],
}

// 把 NDJSON 行编码成流式响应（按 7 字节切块，覆盖跨块行）
function ndjsonResponse(lines: string[]): Response {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 7) {
        controller.enqueue(bytes.slice(offset, offset + 7))
      }
      controller.close()
    },
  })
  return new Response(body, { status: 200 })
}

// 可手动推进的 NDJSON 流：用于断言扫描过程中（未结束时）的进度文案
function controlledNdjsonResponse(): {
  response: Response
  push: (line: string) => void
  close: () => void
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  const encoder = new TextEncoder()
  return {
    response: new Response(body, { status: 200 }),
    push(line) {
      controller?.enqueue(encoder.encode(`${line}\n`))
    },
    close() {
      controller?.close()
    },
  }
}

// 桩住去重相关请求：扫描返回给定事件流，移动返回给定响应；同时收集全部调用
function mockDedupeApi(
  lines: string[],
  move: { status: number; body: string } = { status: 200, body: JSON.stringify(moveResult) },
): { url: string; init?: RequestInit }[] {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.includes('/api/tools/dedupe/scan')) return ndjsonResponse(lines)
    if (url.includes('/api/tools/dedupe/move')) {
      return new Response(move.body, {
        status: move.status,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200 })
  })
  return calls
}

// 扫描成功的事件流（walking → hashing → done）
function scanLines(result: DedupeScanResult = scanResult): string[] {
  return [
    JSON.stringify({ type: 'progress', phase: 'walking', scanned: 5 }),
    JSON.stringify({ type: 'progress', phase: 'hashing', total: 5, hashed: 5 }),
    JSON.stringify({ type: 'done', result }),
  ]
}

// 渲染面板并点击「开始扫描」，等待分组渲染完成；currentPath 决定默认扫描范围
async function renderAndScan(result: DedupeScanResult = scanResult, currentPath = '') {
  mockDedupeApi(scanLines(result))
  const onClose = vi.fn()
  const onMoved = vi.fn()
  render(
    <DedupeDialog currentPath={currentPath} onClose={onClose} onMoved={onMoved} />,
  )
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '开始扫描' }))
  expect(await screen.findByText('多余 3 个文件')).toBeInTheDocument()
  return { user, onClose, onMoved }
}

// 每个用例后还原 fetch 桩
afterEach(() => {
  vi.restoreAllMocks()
})

describe('去重面板', () => {
  it('TestScanRendersGroupsAndDefaults', async () => {
    // 扫描后应展示汇总、分组，并按「保留第一个、勾选其余文件」初始化
    const { user } = await renderAndScan()

    // 汇总：2 组 / 多余 3 个 / 可释放 4KB
    expect(screen.getByText('可释放 4.0 KB')).toBeInTheDocument()
    // 结果区回显扫描范围：根目录默认整个存储根，并提示范围之外的文件未计入
    expect(screen.getByText('扫描范围：整个存储根')).toBeInTheDocument()
    expect(screen.getByText(/范围之外的文件未计入/)).toBeInTheDocument()
    expect(screen.getByText('第 1 组 · 3 个文件 · 每个 1.0 KB')).toBeInTheDocument()
    expect(screen.getByText('第 2 组 · 2 个文件 · 每个 2.0 KB')).toBeInTheDocument()

    // 默认保留每组第一个文件
    expect(screen.getByRole('radio', { name: '保留 a/1.mp3' })).toBeChecked()
    expect(screen.getByRole('radio', { name: '保留 b/1.mp3' })).toBeChecked()
    // 其余文件默认勾选为待移动；保留项不可勾选
    expect(screen.getByRole('checkbox', { name: '移动 a/2.mp3' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '移动 a/1.mp3' })).toBeDisabled()
    // 只读库文件同样可以移动（只读库仅限制上传），默认勾选
    expect(screen.getByRole('checkbox', { name: '移动 lib/1.mp3' })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: '移动 lib/1.mp3' })).toBeChecked()
    // 每组恰好有一个保留项（“至少保留一份”的 UI 保证）
    const checkedRadios = screen.getAllByRole('radio').filter((el) => (el as HTMLInputElement).checked)
    expect(checkedRadios).toHaveLength(2)

    // 默认选择：a/2.mp3、lib/1.mp3、c/1.mp3，共 3 个、4KB
    expect(screen.getByText('已选择 3 个文件，将释放 4.0 KB')).toBeInTheDocument()

    // 取消勾选一项后统计随之变化（剩余 a/2 与 lib/1，共 2KB）
    await user.click(screen.getByRole('checkbox', { name: '移动 c/1.mp3' }))
    expect(screen.getByText('已选择 2 个文件，将释放 2.0 KB')).toBeInTheDocument()
  })

  it('TestProgressSeparatesCollectedAndHashing', async () => {
    // 哈希阶段进度：已收集总数（5）与待校验数量（3）分开显示，
    // 避免把「只有大小重复才需校验」的 3 误读成扫描总数
    const stream = controlledNdjsonResponse()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(stream.response)
    render(<DedupeDialog currentPath="" onClose={() => {}} onMoved={() => {}} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '开始扫描' }))

    stream.push(JSON.stringify({ type: 'progress', phase: 'hashing', scanned: 5, total: 3, hashed: 1 }))
    expect(await screen.findByText('已收集 5 个音频，正在校验其中 3 个（1/3）')).toBeInTheDocument()

    stream.push(JSON.stringify({ type: 'done', result: scanResult }))
    stream.close()
    expect(await screen.findByText('多余 3 个文件')).toBeInTheDocument()
  })

  it('TestScanRangeEchoCurrentDir', async () => {
    // 子目录中默认只扫描当前目录：结果区回显具体目录，提示范围之外未计入，
    // 避免把当前范围的 1000 多首误认为音乐库总数
    await renderAndScan(scanResult, '影音/old_music')
    expect(screen.getByText('扫描范围：当前目录（影音/old_music）')).toBeInTheDocument()
    expect(screen.getByText(/范围之外的文件未计入/)).toBeInTheDocument()
  })

  it('TestScanRangeEchoAllLibraries', async () => {
    // 手动选择「整个存储根 + 只读库」：回显全库范围，并说明与音乐库统计口径的差异
    mockDedupeApi(scanLines(scanResult))
    render(<DedupeDialog currentPath="" onClose={() => {}} onMoved={() => {}} />)
    const user = userEvent.setup()
    await user.selectOptions(screen.getByLabelText('扫描范围'), 'all')
    await user.click(screen.getByRole('button', { name: '开始扫描' }))
    expect(await screen.findByText('多余 3 个文件')).toBeInTheDocument()
    expect(screen.getByText('扫描范围：整个存储根 + 只读库')).toBeInTheDocument()
    expect(screen.getByText(/视频 \.mp4 也参与查重/)).toBeInTheDocument()
  })

  it('TestKeepBestRuleSwitchesKeep', async () => {
    // A 组中 a/2.mp3 标签最完整（标题/歌手/专辑 + 时长）：按质量保留应改选它，
    // 原保留项 a/1.mp3 自动转为待移动（它同样是一份重复文件）
    const { user } = await renderAndScan()
    await user.click(screen.getByRole('button', { name: '按标签质量保留' }))
    expect(screen.getByRole('radio', { name: '保留 a/2.mp3' })).toBeChecked()
    expect(screen.getByRole('radio', { name: '保留 a/1.mp3' })).not.toBeChecked()
    // 新保留项自动从待移动集合剔除
    expect(screen.getByRole('checkbox', { name: '移动 a/2.mp3' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: '移动 a/1.mp3' })).toBeChecked()
  })

  it('TestGroupKeepFirstResetsKeep', async () => {
    // 单组「保留第一个」只影响该组的保留项：切回 a/1.mp3 后 a/2.mp3 转为待移动
    const { user } = await renderAndScan()
    await user.click(screen.getByRole('radio', { name: '保留 a/2.mp3' }))
    expect(screen.getByRole('radio', { name: '保留 a/2.mp3' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '移动 a/1.mp3' })).toBeChecked()

    const firstGroup = screen.getByRole('region', { name: '第 1 组' })
    await user.click(within(firstGroup).getByRole('button', { name: '保留第一个' }))
    expect(screen.getByRole('radio', { name: '保留 a/1.mp3' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '移动 a/2.mp3' })).toBeChecked()
    // 第 2 组保持默认
    expect(screen.getByRole('radio', { name: '保留 b/1.mp3' })).toBeChecked()
  })

  it('TestMovePayloadAndResult', async () => {
    // 执行移动：二次确认 → 请求体包含全部勾选项（含只读库文件）→ 展示结果并通知父组件
    mockDedupeApi(scanLines())
    const onClose = vi.fn()
    const onMoved = vi.fn()
    render(<DedupeDialog currentPath="" onClose={onClose} onMoved={onMoved} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '开始扫描' }))
    await screen.findByText('多余 3 个文件')

    await user.click(screen.getByRole('button', { name: '移动选中的 3 个文件' }))
    // 二次确认提示：明确目标备份目录
    expect(screen.getByText(/确认把 3 个文件移动到/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '确认移动' }))
    // 请求体契约：路径 + 组哈希 + 同组保留路径；备份目录默认带时间戳
    const calls = vi.mocked(globalThis.fetch).mock.calls
    const moveCall = calls.find(([input]) => String(input).includes('/api/tools/dedupe/move'))
    expect(moveCall).toBeDefined()
    const body = JSON.parse(String(moveCall![1]?.body)) as {
      backupDir: string
      items: { path: string; hash: string; keepPath: string }[]
    }
    expect(body.backupDir).toMatch(/^\.dedupe-backup\/\d{8}-\d{6}$/)
    expect(body.items).toEqual([
      { path: 'a/2.mp3', hash: HASH_A, keepPath: 'a/1.mp3' },
      { path: 'lib/1.mp3', hash: HASH_A, keepPath: 'a/1.mp3' },
      { path: 'c/1.mp3', hash: HASH_B, keepPath: 'b/1.mp3' },
    ])

    // 结果面板：成功数/释放空间/备份目录/清单路径
    expect(await screen.findByText('已移动 2 个文件，释放 3.0 KB')).toBeInTheDocument()
    expect(screen.getByText('备份目录：.dedupe-backup/t')).toBeInTheDocument()
    expect(screen.getByText('清单文件：.dedupe-backup/t/manifest-1.json')).toBeInTheDocument()
    expect(onMoved).toHaveBeenCalledTimes(1)
    expect(onMoved).toHaveBeenCalledWith(moveResult)
  })

  it('TestMoveFailureShowsMessageAndKeepsSelection', async () => {
    // 结构性错误（备份目录非法）：中文消息就地显示，确认态与选择保留以便修改重试
    const { user } = await renderAndScan()
    mockDedupeApi(scanLines(), { status: 400, body: JSON.stringify({ error: '备份目录不合法' }) })
    await user.click(screen.getByRole('button', { name: '移动选中的 3 个文件' }))
    await user.click(screen.getByRole('button', { name: '确认移动' }))
    expect(await screen.findByText('备份目录不合法')).toBeInTheDocument()
    expect(screen.getByText(/确认把 3 个文件移动到/)).toBeInTheDocument()
  })

  it('TestScanErrorShowsMessage', async () => {
    // 扫描流的 error 事件：展示后端中文消息，停留在扫描表单
    mockDedupeApi([
      JSON.stringify({ type: 'progress', phase: 'walking', scanned: 0 }),
      JSON.stringify({ type: 'error', message: '无法读取目录' }),
    ])
    render(<DedupeDialog currentPath="" onClose={() => {}} onMoved={() => {}} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '开始扫描' }))
    expect(await screen.findByText('无法读取目录')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '开始扫描' })).toBeInTheDocument()
  })

  it('TestKeywordFilterHidesOtherGroups', async () => {
    // 关键词只匹配到 A 组文件路径：B 组应从列表隐藏
    const { user } = await renderAndScan()
    expect(screen.getByRole('region', { name: '第 2 组' })).toBeInTheDocument()
    await user.type(screen.getByLabelText('筛选重复组'), 'a/2')
    expect(screen.getByRole('region', { name: '第 1 组' })).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('region', { name: '第 2 组' })).not.toBeInTheDocument())
  })

  it('TestEmptyResultShowsHint', async () => {
    // 没有重复文件：展示空结果提示与重新扫描入口
    mockDedupeApi(scanLines({
      groups: [],
      summary: { groupCount: 0, duplicateFiles: 0, reclaimableBytes: 0, scannedFiles: 3, hashedFiles: 0, elapsedMs: 20 },
      errors: [],
    }))
    render(<DedupeDialog currentPath="" onClose={() => {}} onMoved={() => {}} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '开始扫描' }))
    expect(await screen.findByText('没有发现内容完全相同的音频文件。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新扫描' })).toBeInTheDocument()
  })
})
