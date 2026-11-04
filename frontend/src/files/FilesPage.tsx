// 目录浏览页：面包屑导航 + 条目列表；URL（/files/<相对路径>）与目录状态保持同步；
// 点击条目"播放"接入播放器：音频把同目录全部音频按目录顺序入队，视频打开视频模态；
// 工具栏提供"新建文件夹"，勾选条目后追加"移动/删除"批量操作（对话框实现见 Dialogs.tsx）；
// 批量操作结果按"成功 n 项 + 失败列表逐条 error 文案"汇总展示
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { listFiles, trashFiles } from '../api/files'
import type { Entry, MoveResult } from '../api/files'
import { errorMessage } from '../api/client'
import { isAudio, isVideo } from '../api/media'
import { usePlayer } from '../player/PlayerContext'
import type { Track } from '../player/PlayerContext'
import { VideoModal } from '../player/VideoModal'
import { EntryList, encodePathSegments } from './EntryList'
import { MkdirDialog, RenameDialog, MoveDialog, ConfirmDialog, summarizeMoveResults } from './Dialogs'
import { UploadButton } from '../upload/UploadButton'
import { notifyFilesChanged, useFilesChanged } from './events'

// 把路由通配段规整为目录相对路径：去掉首尾斜杠，根目录为 ''
function normalizePath(wild: string | undefined): string {
  return (wild ?? '').replace(/^\/+|\/+$/g, '')
}

// 把条目转换为播放队列曲目：拼上当前目录前缀得到相对路径
function toTrack(currentPath: string, entry: Entry): Track {
  return {
    path: currentPath === '' ? entry.name : `${currentPath}/${entry.name}`,
    name: entry.name,
    media: entry.media,
  }
}

// 对话框状态：kind 区分四类对话框，null 表示全部关闭（同一时间至多打开一个）
type DialogState =
  | { kind: 'mkdir' }                    // 新建文件夹
  | { kind: 'rename'; relPath: string }  // 行内重命名（relPath 为原条目相对路径）
  | { kind: 'move'; paths: string[] }    // 批量移动（行内"移动"为单选快捷入口）
  | { kind: 'trash'; paths: string[] }   // 批量删除（确认后移入回收站）
  | null

// 目录浏览页组件
export function FilesPage() {
  // 通配段参数（react-router 中参数名为 '*'），如 /files/a/b → 'a/b'
  const params = useParams()
  const navigate = useNavigate()
  const { play, playing, toggle, relocatePaths } = usePlayer()
  // 当前目录条目列表（null 表示加载中）与错误消息
  const [entries, setEntries] = useState<Entry[] | null>(null)
  // 当前目录是否位于只读库：为 true 时隐藏新建/上传/移动/删除等写操作
  const [readOnly, setReadOnly] = useState(false)
  const [error, setError] = useState('')
  // 正在播放的视频曲目（null 表示模态关闭）
  const [videoTrack, setVideoTrack] = useState<Track | null>(null)
  // 多选状态：已勾选条目的相对路径集合
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // 当前打开的对话框（null 表示全部关闭）
  const [dialog, setDialog] = useState<DialogState>(null)
  // 批量操作结果提示（成功 n 项 + 失败列表逐条 error 文案）
  const [notice, setNotice] = useState('')
  // 刷新计数：操作成功后 +1 触发重新拉取列表
  const [refresh, setRefresh] = useState(0)
  // URL 通配段 → 目录相对路径
  const path = normalizePath(params['*'])

  useEffect(() => {
    // 标记组件卸载或路径变化后，迟到的响应不再写入状态
    let cancelled = false
    setEntries(null)
    // 加载期间先按可写处理并清空错误；响应返回后再以 readOnly 标记覆盖，
    // 工具栏按钮同时受 entries !== null 约束，加载中不可触发写操作
    setReadOnly(false)
    setError('')
    listFiles(path)
      .then((res) => {
        if (cancelled) return
        setEntries(res.entries)
        setReadOnly(res.readOnly)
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

  // 切换目录时清空多选与批量操作提示（跨目录语境已失效；操作触发的刷新不经过这里）
  useEffect(() => {
    setSelected(new Set())
    setNotice('')
  }, [path])

  // 其他标签页/设备完成文件操作后重拉当前目录；
  // 本页操作已在各入口就地刷新，忽略本页广播避免重复请求与加载态闪烁
  useFilesChanged(() => {
    // 外部变更可能让已勾选路径失效，先清空多选再重拉列表
    setSelected(new Set())
    setRefresh((r) => r + 1)
  }, { ignoreLocal: true })

  // 点击面包屑项导航到对应目录（'' 表示根目录）；
  // path 段逐段编码，目录名含 # ? % 时不会被解析成 hash/query（API 仍用未编码的 path 状态）
  const goTo = (target: string) => {
    navigate(target === '' ? '/files' : `/files/${encodePathSegments(target)}`)
  }

  // 播放按钮接线：视频打开模态；音频把同目录全部音频按目录顺序入队并从被点击曲目开始
  const handlePlay = (entry: Entry, relPath: string) => {
    if (entries === null) return
    if (isVideo(entry.name)) {
      // 打开视频模态前先暂停正在播放的音频，避免两路声音叠加
      if (playing) toggle()
      setVideoTrack(toTrack(path, entry))
      return
    }
    // 仅收音频进队列，保持目录顺序；起始下标即被点击曲目在音频子序列中的位置
    const tracks = entries
      .filter((e) => !e.isDir && isAudio(e.name))
      .map((e) => toTrack(path, e))
    const start = tracks.findIndex((t) => t.path === relPath)
    if (start !== -1) {
      play(tracks, start)
    }
  }

  // 勾选/取消勾选单个条目（多选集合以相对路径为键）
  const handleToggleSelect = (relPath: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(relPath)
      else next.delete(relPath)
      return next
    })
  }

  // 批量操作（移动/进回收站）完成：汇总提示 + 刷新列表 + 清空多选
  // followPaths=true 时把成功项的新路径同步给播放队列；
  // 移入回收站不迁移路径（沿用断点 4 的保留队列与缺失提示策略）
  const handleBatchDone = (results: MoveResult[], okLabel: string, followPaths = false) => {
    // 结果为空（理论上不会发生）时不展示空提示
    if (results.length > 0) setNotice(summarizeMoveResults(results, okLabel))
    // 移动成功项让播放队列跟随实际落位路径（冲突改名后的 finalPath 同样生效）；
    // 目录移动由 relocatePaths 的前缀规则一次性覆盖目录下全部曲目
    if (followPaths) {
      for (const r of results) {
        if (r.ok && r.finalPath) relocatePaths(r.src, r.finalPath)
      }
    }
    // 有成功项时广播文件变更：其他标签页/页面需要重新拉取音乐库、收藏与歌单
    if (results.some((r) => r.ok)) notifyFilesChanged()
    setRefresh((r) => r + 1)
    setSelected(new Set())
  }

  // 打开各对话框：批量操作以勾选集合（展开为相对路径数组）为入参
  const openNewFolder = () => setDialog({ kind: 'mkdir' })
  const openRename = (relPath: string) => setDialog({ kind: 'rename', relPath })
  const openMove = (paths: string[]) => setDialog({ kind: 'move', paths })
  const openTrash = (paths: string[]) => setDialog({ kind: 'trash', paths })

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
      {/* 工具栏："新建文件夹"与"上传"仅在可写目录渲染；勾选条目后（多选模式）追加"移动/删除" */}
      <div className="files-toolbar">
        {/* 写入口仅在目录数据就绪且位于可写存储根时渲染：
            加载中不可触发，"只读库"内隐藏新建文件夹与上传 */}
        {entries !== null && !readOnly && (
          <>
            <button type="button" className="btn-toolbar" onClick={openNewFolder}>
              新建文件夹
            </button>
            {/* 上传入口：选择文件分片上传到当前目录，全部处理完后刷新列表 */}
            <UploadButton currentPath={path} onUploaded={() => setRefresh((r) => r + 1)} />
          </>
        )}
        {selected.size > 0 && (
          <>
            {/* 展开集合为数组：Set 保持勾选顺序，即请求体中 paths 的顺序 */}
            <button type="button" className="btn-toolbar" onClick={() => openMove([...selected])}>
              移动
            </button>
            <button type="button" className="btn-toolbar btn-toolbar-danger" onClick={() => openTrash([...selected])}>
              删除
            </button>
          </>
        )}
      </div>
      {/* 批量操作结果提示（成功 n 项 + 失败列表逐条 error 文案） */}
      {notice !== '' && <p className="files-notice">{notice}</p>}
      {/* 错误分支：直接展示后端中文消息 */}
      {error !== '' && <p className="files-error">{error}</p>}
      {/* 加载分支：请求未返回且无错误时提示 */}
      {error === '' && entries === null && <p className="files-loading">加载中…</p>}
      {/* 列表分支：条目就绪后渲染（空数组时由 EntryList 显示"空目录"） */}
      {entries !== null && (
        <EntryList
          entries={entries}
          currentPath={path}
          onPlay={handlePlay}
          selected={selected}
          onToggleSelect={handleToggleSelect}
          onRename={openRename}
          onMove={(relPath) => openMove([relPath])}
          onDelete={(relPath) => openTrash([relPath])}
        />
      )}
      {/* 视频模态：关闭即卸载（video 元素移除、播放停止） */}
      {videoTrack !== null && <VideoModal track={videoTrack} onClose={() => setVideoTrack(null)} />}

      {/* 对话框区：同一时间至多一个；成功后统一刷新列表（移动/删除经 handleBatchDone 附带汇总提示） */}
      {dialog?.kind === 'mkdir' && (
        <MkdirDialog
          currentPath={path}
          onClose={() => setDialog(null)}
          onDone={() => setRefresh((r) => r + 1)}
        />
      )}
      {dialog?.kind === 'rename' && (
        <RenameDialog
          relPath={dialog.relPath}
          onClose={() => setDialog(null)}
          onDone={(newPath) => {
            // 重命名成功后先迁移播放队列，再刷新当前目录列表
            relocatePaths(dialog.relPath, newPath)
            // 广播变更：其他标签页的音乐库/收藏/歌单需要按新路径重新拉取
            notifyFilesChanged()
            setRefresh((r) => r + 1)
          }}
        />
      )}
      {dialog?.kind === 'move' && (
        <MoveDialog
          paths={dialog.paths}
          onClose={() => setDialog(null)}
          onDone={(results) => handleBatchDone(results, '已移动', true)}
        />
      )}
      {dialog?.kind === 'trash' && (
        <ConfirmDialog
          title="删除"
          message={`确定将选中的 ${dialog.paths.length} 项移入回收站吗？`}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            // 失败时抛出 ApiError（中文消息）由确认框就地显示；成功则汇总结果并刷新
            const results = await trashFiles(dialog.paths)
            handleBatchDone(results, '已移入回收站')
          }}
        />
      )}
    </div>
  )
}
