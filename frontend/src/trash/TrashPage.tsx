// 回收站页：列出 .trash 下被删除的条目并支持恢复。
// - 顶部固定提示"删除即移入回收站，不提供真删除"（本服务不提供真删除入口）
// - URL（/trash/<相对路径>）与回收站子目录保持同步，路由同 FilesPage 用通配参数
// - 恢复 = 把 .trash 内的条目 move 回其原位置（即去掉 .trash 前缀后的对应路径）
// - 空站显示"回收站是空的"；接口错误直接展示后端中文消息，不吞错
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { listTrash, move } from '../api/files'
import type { Entry } from '../api/files'
import { errorMessage } from '../api/client'
import { EntryList, encodePathSegments } from '../files/EntryList'
import { notifyFilesChanged, useFilesChanged } from '../files/events'
import { usePlayer } from '../player/PlayerContext'

// 把路由通配段规整为回收站相对路径：去掉首尾斜杠，回收站根为 ''
function normalizePath(wild: string | undefined): string {
  return (wild ?? '').replace(/^\/+|\/+$/g, '')
}

// 回收站页组件
export function TrashPage() {
  // 通配段参数（react-router 中参数名为 '*'），如 /trash/a/b → 'a/b'
  const params = useParams()
  const navigate = useNavigate()
  // 播放队列路径迁移：恢复后若落位路径与原地不同（如同名冲突改名），队列需跟随
  const { relocatePaths } = usePlayer()
  // 当前目录条目列表（null 表示加载中）与错误消息（列表加载失败/恢复失败共用）
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [error, setError] = useState('')
  // 刷新计数：恢复成功后 +1 触发重新拉取列表
  const [refresh, setRefresh] = useState(0)
  // URL 通配段 → 回收站相对路径
  const path = normalizePath(params['*'])

  useEffect(() => {
    // 标记组件卸载或路径变化后，迟到的响应不再写入状态
    let cancelled = false
    setEntries(null)
    setError('')
    listTrash(path)
      .then((list) => {
        if (!cancelled) setEntries(list)
      })
      .catch((e: unknown) => {
        if (cancelled) return
        // ApiError 展示后端中文消息；断网等原生异常统一转为中文网络提示
        setError(errorMessage(e))
      })
    return () => {
      cancelled = true
    }
  }, [path, refresh])

  // 其他标签页/设备完成文件操作（删除进回收站、恢复等）后重拉回收站；
  // 本页恢复已就地刷新，忽略本页广播避免重复请求与加载态闪烁
  useFilesChanged(() => { setRefresh((r) => r + 1) }, { ignoreLocal: true })

  // 恢复按钮回调：relPath 为条目相对 .trash 的路径（当前回收站相对路径/name，根级时即 name）
  const handleRestore = (relPath: string) => {
    // 恢复目标计算（简报公式）：full = ['.trash', 当前回收站相对路径, name].filter(Boolean).join('/')
    // EntryList 回传的 relPath 已含"当前回收站相对路径/name"，直接拼出 full
    const full = `.trash/${relPath}`
    // rel 为去掉 '.trash/' 前缀后的原路径；destDir 为原路径的父目录（根级条目恢复到站点根 ''）
    const rel = full.slice('.trash/'.length)
    const destDir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
    // 恢复即调用批量移动接口（后端约定：dest 在 .trash 内会 403，恢复目标恰是原位置）
    move([full], destDir)
      .then((results) => {
        // 逐项结果中存在失败项时展示其中文原因（HTTP 层错误由下方 catch 统一展示）
        const failed = results.find((r) => !r.ok)
        if (failed) {
          setError(failed.error ?? '恢复失败')
          return
        }
        // 恢复成功：把队列中原路径的曲目迁移到实际落位路径
        // （原样恢复时两者相同，relocatePaths 内部直接返回；冲突改名时才会真正改写）
        const done = results.find((r) => r.ok && r.finalPath)
        if (done?.finalPath) relocatePaths(rel, done.finalPath)
        // 广播变更：恢复后其他标签页/页面的音乐库、收藏与歌单需要重新拉取
        notifyFilesChanged()
        // 恢复成功后刷新列表
        setRefresh((r) => r + 1)
      })
      .catch((e: unknown) => {
        setError(errorMessage(e))
      })
  }

  // 点击面包屑项导航到对应回收站子目录（'' 表示回收站根）；
  // path 段逐段编码，目录名含 # ? % 时不会被解析成 hash/query（API 仍用未编码的 path 状态）
  const goTo = (target: string) => {
    navigate(target === '' ? '/trash' : `/trash/${encodePathSegments(target)}`)
  }

  // 面包屑分段：根"回收站" + 逐级目录
  const segments = path === '' ? [] : path.split('/')

  return (
    <div className="trash-page">
      {/* 页面顶部固定提示：本服务删除即进回收站，无真删除 */}
      <p className="trash-hint">删除即移入回收站，不提供真删除</p>
      {/* 面包屑：根级与中间级可点击，最后一级为当前目录纯文本 */}
      <nav className="breadcrumb" aria-label="面包屑">
        <button type="button" className="breadcrumb-root" onClick={() => goTo('')}>
          回收站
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
      {/* 错误分支：列表加载失败或恢复失败，直接展示后端中文消息 */}
      {error !== '' && <p className="files-error">{error}</p>}
      {/* 加载分支：请求未返回且无错误时提示 */}
      {error === '' && entries === null && <p className="files-loading">加载中…</p>}
      {/* 列表分支：空站显示"回收站是空的"；有条目时复用 EntryList（trash 模式：原路径列 + 恢复按钮） */}
      {entries !== null && (
        entries.length === 0 ? (
          <p className="entry-empty">回收站是空的</p>
        ) : (
          <EntryList
            entries={entries}
            currentPath={path}
            mode="trash"
            // 回收站内不提供播放（裁决：隐藏播放入口），onPlay 传空实现满足必填签名
            onPlay={() => {}}
            onRestore={handleRestore}
          />
        )
      )}
    </div>
  )
}
