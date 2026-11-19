// 文件树组件测试：懒加载（展开才请求子目录）、非音视频文件过滤、点击文件播放回调、
// 挂载根不可勾选/不可写、深层 URL 自动展开与加载失败重试
import { describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { FileTree } from './FileTree'
import type { Entry } from '../api/files'
import { getTestLocation, renderWithProviders } from '../test/helpers'
import { server } from '../test/msw-handlers'

// 构造目录条目（media 恒为 null；readOnly 默认 false）
function dir(name: string, extra: Partial<Entry> = {}): Entry {
  return { name, isDir: true, size: 0, modTime: '2026-01-01T00:00:00Z', media: null, readOnly: false, ...extra }
}

// 构造文件条目（大小 1 字节、无标签）
function file(name: string): Entry {
  return { name, isDir: false, size: 1, modTime: '2026-01-01T00:00:00Z', media: null, readOnly: false }
}

// 目录列表响应：后端契约为 {entries, readOnly}
function fileList(entries: Entry[], readOnly = false) {
  return HttpResponse.json({ entries, readOnly })
}

// 渲染文件树（仅传必需属性，其余按用例覆盖）；返回播放回调便于断言
function renderTree(props: {
  path?: string
  selected?: Set<string>
  onToggleSelect?: (relPath: string, checked: boolean) => void
  onPlayFile?: (dirPath: string, dirEntries: Entry[], entry: Entry) => void
  onRename?: (relPath: string) => void
  onMove?: (relPath: string) => void
  onDelete?: (relPath: string) => void
} = {}) {
  // 播放回调统一包一层 vi.fn（便于断言调用参数）；用例可再注入自己的实现
  const onPlayFile = vi.fn((dirPath: string, dirEntries: Entry[], entry: Entry) => {
    props.onPlayFile?.(dirPath, dirEntries, entry)
  })
  renderWithProviders(
    <FileTree
      path={props.path ?? ''}
      refreshToken={0}
      selected={props.selected ?? new Set()}
      onToggleSelect={props.onToggleSelect ?? vi.fn()}
      onPlayFile={onPlayFile}
      onRename={props.onRename}
      onMove={props.onMove}
      onDelete={props.onDelete}
    />,
    { route: '/files', user: 'alice' },
  )
  return { onPlayFile }
}

describe('文件树', () => {
  it('TestLazyLoadOnExpand', async () => {
    // 根层含目录 sub 与文件 root.mp3；sub 的内容只有在展开后才会被请求
    const paths: string[] = []
    server.use(
      http.get('*/api/files', ({ request }) => {
        const path = new URL(request.url).searchParams.get('path') ?? ''
        paths.push(path)
        return path === ''
          ? fileList([dir('sub'), file('root.mp3')])
          : fileList([file('inner.mp3')])
      }),
    )
    renderTree()
    // 根层加载完成：只请求了根 ''
    expect(await screen.findByText('root.mp3')).toBeInTheDocument()
    expect(screen.queryByText('inner.mp3')).not.toBeInTheDocument()
    expect(paths).toEqual([''])
    const user = userEvent.setup()
    // 展开 sub 后才请求子目录内容
    await user.click(screen.getByRole('button', { name: '展开 sub' }))
    expect(await screen.findByText('inner.mp3')).toBeInTheDocument()
    await waitFor(() => expect(paths).toEqual(['', 'sub']))
    // 收起不会重新请求（结果已缓存）
    await user.click(screen.getByRole('button', { name: '收起 sub' }))
    expect(screen.queryByText('inner.mp3')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '展开 sub' }))
    expect(screen.getByText('inner.mp3')).toBeInTheDocument()
    expect(paths).toEqual(['', 'sub'])
  })

  it('TestFiltersNonMediaFiles', async () => {
    // 非音视频文件（.DS_Store、txt、图片）不渲染；目录与音视频文件保留
    server.use(
      http.get('*/api/files', () =>
        fileList([
          dir('sub'),
          file('.DS_Store'),
          file('note.txt'),
          file('cover.jpg'),
          file('a.mp3'),
          file('b.mp4'),
        ])),
    )
    renderTree()
    expect(await screen.findByText('a.mp3')).toBeInTheDocument()
    expect(screen.getByText('b.mp4')).toBeInTheDocument()
    expect(screen.getByText('sub')).toBeInTheDocument()
    expect(screen.queryByText('.DS_Store')).not.toBeInTheDocument()
    expect(screen.queryByText('note.txt')).not.toBeInTheDocument()
    expect(screen.queryByText('cover.jpg')).not.toBeInTheDocument()
    // 树容器带无障碍角色与名称
    expect(screen.getByRole('tree', { name: '文件树' })).toBeInTheDocument()
  })

  it('TestClickFileCallsPlayWithSiblings', async () => {
    // 点击文件名即播放：回调需带上所在目录路径、该目录的完整条目（含被过滤项）与被点击条目
    const entries = [dir('sub'), file('note.txt'), file('a.mp3'), file('b.flac')]
    server.use(http.get('*/api/files', () => fileList(entries)))
    const { onPlayFile } = renderTree()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '播放 a.mp3' }))
    expect(onPlayFile).toHaveBeenCalledTimes(1)
    // 第一个参数为文件所在目录（根为 ''）
    expect(onPlayFile.mock.calls[0][0]).toBe('')
    // 第二个参数为该目录的完整条目（含 note.txt，父组件入队时自行筛音频）
    expect((onPlayFile.mock.calls[0][1] as Entry[]).map((e) => e.name))
      .toEqual(['sub', 'note.txt', 'a.mp3', 'b.flac'])
    // 第三个参数为被点击的文件条目
    expect((onPlayFile.mock.calls[0][2] as Entry).name).toBe('a.mp3')
  })

  it('TestMountRootNotSelectableOrWritable', async () => {
    // 只读库挂载根：不渲染复选框与写操作；普通目录照常可勾选、可写
    server.use(
      http.get('*/api/files', () =>
        fileList([
          dir('Music', { readOnly: true, mount: true }),
          dir('local', { readOnly: false }),
        ])),
    )
    renderTree({ onRename: vi.fn(), onMove: vi.fn(), onDelete: vi.fn() })
    expect(await screen.findByText('Music')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: '选择 Music' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重命名 Music' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '移动 Music' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除 Music' })).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: '选择 local' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重命名 local' })).toBeInTheDocument()
  })

  it('TestAutoExpandDeepPath', async () => {
    // 深层 URL 进入：树逐级展开祖先链，目标目录内容直接可见
    const paths: string[] = []
    server.use(
      http.get('*/api/files', ({ request }) => {
        const path = new URL(request.url).searchParams.get('path') ?? ''
        paths.push(path)
        if (path === '') return fileList([dir('a')])
        if (path === 'a') return fileList([dir('b')])
        return fileList([file('deep.mp3')])
      }),
    )
    renderTree({ path: 'a/b' })
    expect(await screen.findByText('deep.mp3')).toBeInTheDocument()
    // 各层目录均被请求一次（并发加载，先后顺序不作保证）
    await waitFor(() => {
      expect(paths.filter((p) => p === '')).toHaveLength(1)
      expect(paths.filter((p) => p === 'a')).toHaveLength(1)
      expect(paths.filter((p) => p === 'a/b')).toHaveLength(1)
    })
  })

  it('TestDirRowPlaceholdersHidden', async () => {
    // 目录行的标签/大小列不再显示占位符 "—"（列宽固定，留空不影响对齐）；
    // 无标签文件的标签列仍保留 "—"，大小列照常显示体积
    server.use(http.get('*/api/files', () => fileList([dir('sub'), file('a.mp3')])))
    renderTree()
    const dirNode = (await screen.findByText('sub')).closest('.tree-node') as HTMLElement
    expect(dirNode.textContent).not.toContain('—')
    const fileNode = screen.getByText('a.mp3').closest('.tree-node') as HTMLElement
    expect(fileNode.textContent).toContain('—')
    expect(fileNode.textContent).toContain('1 B')
  })

  it('TestLoadErrorRetry', async () => {
    // 子目录加载失败：就地显示后端中文错误与"重试"，重试成功后渲染内容
    let subCalls = 0
    server.use(
      http.get('*/api/files', ({ request }) => {
        const path = new URL(request.url).searchParams.get('path') ?? ''
        if (path === '') return fileList([dir('sub')])
        subCalls += 1
        return subCalls === 1
          ? HttpResponse.json({ error: '读取目录失败' }, { status: 500 })
          : fileList([file('inner.mp3')])
      }),
    )
    renderTree()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '展开 sub' }))
    expect(await screen.findByText('读取目录失败')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('inner.mp3')).toBeInTheDocument()
    expect(subCalls).toBe(2)
  })

  it('TestRowClickPlaysFile', async () => {
    // 整行可点击：点击文件行的图标（非文件名区域）也会播放，且只触发一次
    const entries = [dir('sub'), file('a.mp3'), file('b.flac')]
    server.use(http.get('*/api/files', () => fileList(entries)))
    const { onPlayFile } = renderTree()
    const user = userEvent.setup()
    const row = (await screen.findByText('a.mp3')).closest('.tree-row') as HTMLElement
    // 图标不在名称按钮内：点击后经冒泡触发行点击
    await user.click(row.querySelector('.entry-icon') as HTMLElement)
    expect(onPlayFile).toHaveBeenCalledTimes(1)
    expect((onPlayFile.mock.calls[0][2] as Entry).name).toBe('a.mp3')
  })

  it('TestActionButtonStopsRowClick', async () => {
    // 操作按钮阻止冒泡：点删除只执行删除，不会顺带播放
    const onDelete = vi.fn()
    server.use(http.get('*/api/files', () => fileList([file('a.mp3')])))
    const { onPlayFile } = renderTree({ onDelete })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '删除 a.mp3' }))
    expect(onDelete).toHaveBeenCalledWith('a.mp3')
    expect(onPlayFile).not.toHaveBeenCalled()
  })

  it('TestCaretStopsRowClick', async () => {
    // 展开箭头只展开目录：不触发行点击，也不改变路由
    server.use(
      http.get('*/api/files', ({ request }) => {
        const path = new URL(request.url).searchParams.get('path') ?? ''
        return path === '' ? fileList([dir('sub')]) : fileList([file('inner.mp3')])
      }),
    )
    renderTree()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '展开 sub' }))
    expect(await screen.findByText('inner.mp3')).toBeInTheDocument()
    expect(getTestLocation()).toBe('/files')
  })

  it('TestDirRowClickNavigates', async () => {
    // 点击目录行（图标区域）等价于点击目录名：路由跳到该目录
    server.use(http.get('*/api/files', () => fileList([dir('sub')])))
    renderTree()
    const user = userEvent.setup()
    const row = (await screen.findByText('sub')).closest('.tree-row') as HTMLElement
    await user.click(row.querySelector('.entry-icon') as HTMLElement)
    await waitFor(() => expect(getTestLocation()).toBe('/files/sub'))
  })
})
