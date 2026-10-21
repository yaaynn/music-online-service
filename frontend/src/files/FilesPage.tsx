// 目录浏览页：面包屑导航 + 条目列表；URL（/files/<相对路径>）与目录状态保持同步
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { listFiles } from '../api/files'
import type { Entry } from '../api/files'
import { EntryList } from './EntryList'

// 把路由通配段规整为目录相对路径：去掉首尾斜杠，根目录为 ''
function normalizePath(wild: string | undefined): string {
  return (wild ?? '').replace(/^\/+|\/+$/g, '')
}

// 目录浏览页组件
export function FilesPage() {
  // 通配段参数（react-router 中参数名为 '*'），如 /files/a/b → 'a/b'
  const params = useParams()
  const navigate = useNavigate()
  // 当前目录条目列表（null 表示加载中）与错误消息
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [error, setError] = useState('')
  // URL 通配段 → 目录相对路径
  const path = normalizePath(params['*'])

  useEffect(() => {
    // 标记组件卸载或路径变化后，迟到的响应不再写入状态
    let cancelled = false
    setEntries(null)
    setError('')
    listFiles(path)
      .then((list) => {
        if (!cancelled) setEntries(list)
      })
      .catch((e: unknown) => {
        if (cancelled) return
        // ApiError.message 即后端 {"error"} 的中文消息，直接展示不吞错
        setError(e instanceof Error ? e.message : '加载失败')
      })
    return () => {
      cancelled = true
    }
  }, [path])

  // 点击面包屑项导航到对应目录（'' 表示根目录）
  const goTo = (target: string) => {
    navigate(target === '' ? '/files' : `/files/${target}`)
  }

  // 面包屑分段：根"文件" + 逐级目录
  const segments = path === '' ? [] : path.split('/')

  return (
    <div className="files-page">
      {/* 面包屑：根级与中间级可点击，最后一级为当前目录纯文本 */}
      <nav className="breadcrumb" aria-label="面包屑">
        <button type="button" className="breadcrumb-root" onClick={() => goTo('')}>
          文件
        </button>
        {segments.map((seg, i) => {
          const target = segments.slice(0, i + 1).join('/')
          // 最后一级是当前所在目录，渲染为纯文本
          if (i === segments.length - 1) {
            return (
              <span key={target} className="breadcrumb-current">
                {seg}
              </span>
            )
          }
          return (
            <button key={target} type="button" className="breadcrumb-link" onClick={() => goTo(target)}>
              {seg}
            </button>
          )
        })}
      </nav>
      {/* 错误分支：直接展示后端中文消息 */}
      {error !== '' && <p className="files-error">{error}</p>}
      {/* 加载分支：请求未返回且无错误时提示 */}
      {error === '' && entries === null && <p className="files-loading">加载中…</p>}
      {/* 列表分支：条目就绪后渲染（空数组时由 EntryList 显示"空目录"） */}
      {entries !== null && <EntryList entries={entries} currentPath={path} />}
    </div>
  )
}
