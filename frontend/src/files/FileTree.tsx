// 文件树：懒加载的内嵌展开树
// - 根层自动加载当前目录（默认存储根）；点击目录名经路由同步，展开状态由本组件持有
// - 目录首次展开时才请求 /api/files?path=<dir>，已加载结果缓存；refreshToken 变化时整体失效
// - 只显示目录与音频/视频文件（.DS_Store、txt、图片等非媒体文件不渲染）
// - 点击文件名直接播放（同目录音频依次入队，视频由父组件打开模态）
// - 只读库挂载根不渲染复选框与写操作；库内普通文件照常可操作（只读库仅限制上传）
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { downloadUrl, listFiles } from '../api/files'
import type { Entry } from '../api/files'
import { errorMessage } from '../api/client'
import { isAudio, isVideo } from '../api/media'
import { encodePathSegments, formatSize, handleDownload, iconOf, labelOf } from './EntryList'

// 单个目录的加载状态：loading 显示占位，loaded 携带条目，error 显示失败原因并可重试
type DirState =
  | { status: 'loading' }
  | { status: 'loaded'; entries: Entry[]; readOnly: boolean }
  | { status: 'error'; message: string }

// 虚拟路径拼接：统一使用 "/" 分隔符（API 契约），根目录返回名称本身
function joinRel(dirPath: string, name: string): string {
  return dirPath === '' ? name : `${dirPath}/${name}`
}

// 当前目录的祖先链（含根 '' 与自身），用于按 URL 自动展开到目标目录：
// 'a/b' → ['', 'a', 'a/b']
function ancestorPaths(relPath: string): string[] {
  const out = ['']
  if (relPath === '') return out
  const parts = relPath.split('/')
  for (let i = 0; i < parts.length; i++) {
    out.push(parts.slice(0, i + 1).join('/'))
  }
  return out
}

// 文件页可见条目：目录全部保留；文件只保留可识别的音频/视频
function visibleEntries(entries: Entry[]): Entry[] {
  return entries.filter((entry) => entry.isDir || isAudio(entry.name) || isVideo(entry.name))
}

// 文件树属性：path 为当前聚焦目录（与 URL 同步），selected 为由父组件持有的多选集合
interface FileTreeProps {
  path: string
  refreshToken: number
  selected: Set<string>
  onToggleSelect: (relPath: string, checked: boolean) => void
  onDirLoaded?: (relPath: string, readOnly: boolean) => void
  onDirError?: (relPath: string, message: string) => void
  // 点击文件：父组件按扩展名决定音频入队或视频模态；dirEntries 为该文件所在目录的完整条目
  onPlayFile: (dirPath: string, dirEntries: Entry[], entry: Entry) => void
  onRename?: (relPath: string) => void
  onMove?: (relPath: string) => void
  onDelete?: (relPath: string) => void
}

// 文件树组件：自身持有目录缓存与展开集合，父组件只负责路由、选择与对话框
export function FileTree({
  path,
  refreshToken,
  selected,
  onToggleSelect,
  onDirLoaded,
  onDirError,
  onPlayFile,
  onRename,
  onMove,
  onDelete,
}: FileTreeProps) {
  // 目录缓存：键为虚拟相对路径（根为 ''）；undefined 表示尚未请求
  const [dirs, setDirs] = useState<Record<string, DirState>>({})
  // 已展开目录集合（根层隐式展开，不放入该集合）
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  // 行点击导航：目录行整行点击等价于点击目录名（路由同步后由 path 自动展开）
  const navigate = useNavigate()

  // 请求代次：刷新时递增，旧代次的迟到响应直接丢弃，避免写回过期数据
  const genRef = useRef(0)
  // 进行中的目录请求集合：防止 effect 重复触发时对同一目录并发请求
  const loadingRef = useRef<Set<string>>(new Set())
  // 回调经 ref 转发：父组件每次渲染重建回调不应触发加载 effect
  const callbacksRef = useRef({ onDirLoaded, onDirError })
  useEffect(() => {
    callbacksRef.current = { onDirLoaded, onDirError }
  })

  // 刷新令牌变化：清空全部缓存与进行中标记，递增代次；随后的加载 effect 会按展开集合重拉
  useEffect(() => {
    genRef.current += 1
    loadingRef.current.clear()
    setDirs({})
  }, [refreshToken])

  // 按 URL 自动展开祖先链：进入深层路径或浏览器前进/后退时，逐级展开到目标目录
  useEffect(() => {
    const targets = ancestorPaths(path).filter((dir) => dir !== '')
    if (targets.length === 0) return
    setExpanded((prev) => {
      const next = new Set(prev)
      let changed = false
      for (const dir of targets) {
        if (!next.has(dir)) {
          next.add(dir)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [path])

  // 加载缺失的目录：根 + 已展开集合；dirs 作为依赖保证每次加载完成后继续补齐剩余目录
  useEffect(() => {
    const targets = ['', ...Array.from(expanded)].filter(
      (dir) => dirs[dir] === undefined && !loadingRef.current.has(dir),
    )
    if (targets.length === 0) return
    const gen = genRef.current
    for (const dir of targets) {
      loadingRef.current.add(dir)
      // 先置为加载态，让展开的目录立即显示占位而非空白
      setDirs((prev) => ({ ...prev, [dir]: { status: 'loading' } }))
      listFiles(dir)
        .then((res) => {
          // 代次不一致说明刷新已发生，本次结果作废
          if (genRef.current !== gen) return
          setDirs((prev) => ({
            ...prev,
            [dir]: { status: 'loaded', entries: res.entries, readOnly: res.readOnly },
          }))
          callbacksRef.current.onDirLoaded?.(dir, res.readOnly)
        })
        .catch((e: unknown) => {
          if (genRef.current !== gen) return
          const message = errorMessage(e)
          setDirs((prev) => ({ ...prev, [dir]: { status: 'error', message } }))
          callbacksRef.current.onDirError?.(dir, message)
        })
        .finally(() => {
          loadingRef.current.delete(dir)
        })
    }
  }, [dirs, expanded, refreshToken])

  // 展开/收起某个目录：展开时若没有缓存由加载 effect 自动请求
  const toggleDir = (relPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(relPath)) next.delete(relPath)
      else next.add(relPath)
      return next
    })
  }

  // 加载失败后重试：删除错误缓存即可让加载 effect 重新请求
  const retryDir = (relPath: string) => {
    setDirs((prev) => {
      const next = { ...prev }
      delete next[relPath]
      return next
    })
  }

  // 渲染某目录的展开内容：加载态/错误态/空目录/条目列表
  const renderDirBody = (dirPath: string, level: number): ReactNode => {
    const state = dirs[dirPath]
    if (state === undefined || state.status === 'loading') {
      return (
        <p className="tree-loading" style={{ paddingLeft: `${level * 20 + 8}px` }}>
          加载中…
        </p>
      )
    }
    if (state.status === 'error') {
      return (
        <div className="tree-error" style={{ paddingLeft: `${level * 20 + 8}px` }}>
          <span>{state.message}</span>
          <button type="button" className="entry-action" onClick={() => retryDir(dirPath)}>
            重试
          </button>
        </div>
      )
    }

    // 只渲染目录与音视频文件；空目录提示与父级缩进对齐
    const entries = visibleEntries(state.entries)
    if (entries.length === 0) {
      return (
        <p className="tree-empty" style={{ paddingLeft: `${level * 20 + 8}px` }}>
          空目录
        </p>
      )
    }
    return entries.map((entry) => renderEntry(dirPath, entry, level, state.entries))
  }

  // 渲染单个条目：目录行带展开箭头与路由链接，文件行点击名称即播放
  const renderEntry = (dirPath: string, entry: Entry, level: number, siblings: Entry[]): ReactNode => {
    const relPath = joinRel(dirPath, entry.name)
    const open = entry.isDir && expanded.has(relPath)
    // 只读库的挂载根是虚拟入口：不可勾选，也不提供改名/移动/删除
    const mount = entry.mount === true
    // 整行点击行为与点击名称一致：目录进入该目录，文件播放；
    // 行内交互控件（箭头/复选框/名称/操作按钮）各自 stopPropagation，避免重复触发
    const activate = () => {
      if (entry.isDir) {
        navigate(`/files/${encodePathSegments(relPath)}`)
      } else {
        onPlayFile(dirPath, siblings, entry)
      }
    }
    return (
      <div
        key={relPath}
        role="treeitem"
        aria-expanded={entry.isDir ? open : undefined}
        aria-selected={relPath === path ? true : undefined}
        className={`tree-node${relPath === path ? ' tree-node-current' : ''}`}
      >
        <div className="tree-row" style={{ paddingLeft: `${level * 20}px` }} onClick={activate}>
          {/* 展开箭头：目录才有；文件用等宽占位保持对齐 */}
          {entry.isDir ? (
            <button
              type="button"
              className="tree-caret"
              aria-label={`${open ? '收起' : '展开'} ${entry.name}`}
              aria-expanded={open}
              onClick={(e) => { e.stopPropagation(); toggleDir(relPath) }}
            >
              {open ? '▾' : '▸'}
            </button>
          ) : (
            <span className="tree-caret tree-caret-empty" aria-hidden="true" />
          )}
          {/* 复选框：挂载根不渲染，避免被批量移动/删除选中 */}
          {mount ? (
            <span className="tree-check tree-check-empty" aria-hidden="true" />
          ) : (
            <input
              type="checkbox"
              className="tree-check"
              aria-label={`选择 ${entry.name}`}
              checked={selected.has(relPath)}
              onChange={(e) => onToggleSelect(relPath, e.target.checked)}
              // 勾选不触发行点击（stopPropagation 不影响 onChange）
              onClick={(e) => e.stopPropagation()}
            />
          )}
          <span className="entry-icon" aria-hidden="true">{iconOf(entry)}</span>
          {/* 目录名走路由链接（树由 path 自动展开到该目录）；文件名点击即播放 */}
          {entry.isDir ? (
            <Link
              className="tree-name"
              to={`/files/${encodePathSegments(relPath)}`}
              onClick={(e) => e.stopPropagation()}
            >
              {entry.name}
            </Link>
          ) : (
            <button
              type="button"
              className="tree-name tree-name-file"
              aria-label={`播放 ${entry.name}`}
              // 名称点击与行点击等价：阻止冒泡避免播放两次
              onClick={(e) => { e.stopPropagation(); onPlayFile(dirPath, siblings, entry) }}
            >
              {entry.name}
            </button>
          )}
          {/* 标签列：目录不适用，留空；文件读不到标题标签时才显示 "—" */}
          <span className="entry-label">{entry.isDir ? '' : labelOf(entry)}</span>
          {/* 大小列：目录大小无意义，留空；列宽固定，留空不影响后续列对齐 */}
          <span className="entry-size">{entry.isDir ? '' : formatSize(entry.size)}</span>
          {/* 操作列整体阻止冒泡：下载/重命名/移动/删除及按钮间隙都不触发行点击 */}
          <span className="entry-actions" onClick={(e) => e.stopPropagation()}>
            {/* 下载仅文件可用：复用 EntryList 的会话校验后再导航 */}
            {!entry.isDir && (
              <a
                className="entry-action"
                href={downloadUrl(relPath)}
                download
                onClick={(e) => { void handleDownload(e, relPath) }}
              >
                下载
              </a>
            )}
            {/* 重命名对目录与文件都开放（挂载根除外）：目录改名后树刷新即可反映新名称 */}
            {!mount && onRename && (
              <button
                type="button"
                className="entry-action"
                aria-label={`重命名 ${entry.name}`}
                onClick={() => onRename(relPath)}
              >
                重命名
              </button>
            )}
            {!mount && onMove && (
              <button
                type="button"
                className="entry-action"
                aria-label={`移动 ${entry.name}`}
                onClick={() => onMove(relPath)}
              >
                移动
              </button>
            )}
            {!mount && onDelete && (
              <button
                type="button"
                className="entry-action"
                aria-label={`删除 ${entry.name}`}
                onClick={() => onDelete(relPath)}
              >
                删除
              </button>
            )}
          </span>
        </div>
        {/* 展开的子层：加载、错误与空目录状态都在 renderDirBody 内处理 */}
        {open && (
          <div role="group" className="tree-group">
            {renderDirBody(relPath, level + 1)}
          </div>
        )}
      </div>
    )
  }

  return (
    <div role="tree" aria-label="文件树" className="file-tree">
      {renderDirBody('', 0)}
    </div>
  )
}
