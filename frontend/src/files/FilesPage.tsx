// 目录浏览页：面包屑导航 + 文件树；URL（/files/<相对路径>）与目录状态保持同步；
// 文件树懒加载并自动展开到 URL 指向的目录，只显示目录与音视频文件（其余文件不渲染）；
// 点击文件名直接播放：音频把同目录全部音频按目录顺序入队，视频打开视频模态；
// 工具栏提供"新建文件夹"，勾选条目后追加"移动/删除"批量操作（对话框实现见 Dialogs.tsx）；
// 批量操作结果按"成功 n 项 + 失败列表逐条 error 文案"汇总展示
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { trashFiles } from '../api/files'
import type { Entry, MoveResult } from '../api/files'
import { isAudio, isVideo } from '../api/media'
import { usePlayer } from '../player/PlayerContext'
import type { Track } from '../player/PlayerContext'
import { VideoModal } from '../player/VideoModal'
import { encodePathSegments } from './EntryList'
import { FileTree } from './FileTree'
import { MkdirDialog, RenameDialog, MoveDialog, ConfirmDialog, summarizeMoveResults } from './Dialogs'
import { DedupeDialog } from './DedupeDialog'
import type { DedupeFile, DedupeMoveResult } from '../api/dedupe'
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

// 对话框状态：kind 区分各类对话框，null 表示全部关闭（同一时间至多打开一个）
type DialogState =
  | { kind: 'mkdir' }                    // 新建文件夹
  | { kind: 'rename'; relPath: string }  // 行内重命名（relPath 为原条目相对路径）
  | { kind: 'move'; paths: string[] }    // 批量移动（行内"移动"为单选快捷入口）
  | { kind: 'trash'; paths: string[] }   // 批量删除（确认后移入回收站）
  | { kind: 'dedupe' }                   // 查找重复文件（扫描 → 人工确认 → 移动到备份目录）
  | null

// 目录浏览页组件
export function FilesPage() {
  // 通配段参数（react-router 中参数名为 '*'），如 /files/a/b → 'a/b'
  const params = useParams()
  const navigate = useNavigate()
  const { play, playing, toggle, relocatePaths } = usePlayer()
  // 目录元信息：键为目录相对路径，记录该目录是否位于只读库（只读库仅限制上传）。
  // 由文件树的加载完成回调写入；当前目录未就绪时工具栏隐藏，避免对未知权限目录发起写操作
  const [dirMeta, setDirMeta] = useState<Record<string, { readOnly: boolean }>>({})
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
  // 当前目录是否已加载完成：就绪前工具栏保持隐藏（树内就地展示加载/错误状态）
  const currentMeta = dirMeta[path]
  const ready = currentMeta !== undefined
  // 当前目录是否位于只读库：只读库仅限制上传，库内整理操作照常可用
  const readOnly = currentMeta?.readOnly ?? false

  // 刷新时清空目录元信息：文件树随后会重新加载并按最新 readOnly 回填，
  // 避免刷新期间工具栏沿用过期权限（如库被移出后仍显示上传入口）
  useEffect(() => {
    setDirMeta({})
  }, [refresh])

  // 目录加载完成：记录 readOnly 供工具栏判断上传入口是否渲染；
  // 目录加载失败时不写入，当前目录若失败则工具栏保持隐藏
  const handleDirLoaded = (relPath: string, ro: boolean) => {
    setDirMeta((prev) => ({ ...prev, [relPath]: { readOnly: ro } }))
  }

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

  // 文件树点击文件的播放接线：dirEntries 为该文件所在目录的完整条目（含被过滤掉的非媒体文件，
  // 但入队时只挑音频）。视频：暂停正在播放的音频后打开模态；音频：同目录全部音频按目录顺序入队，
  // 从被点击曲目开始播放
  const handlePlayFile = (dirPath: string, dirEntries: Entry[], entry: Entry) => {
    if (isVideo(entry.name)) {
      // 打开视频模态前先暂停正在播放的音频，避免两路声音叠加
      if (playing) toggle()
      setVideoTrack(toTrack(dirPath, entry))
      return
    }
    // 仅收音频进队列，保持目录顺序；起始下标即被点击曲目在音频子序列中的位置
    const tracks = dirEntries
      .filter((e) => !e.isDir && isAudio(e.name))
      .map((e) => toTrack(dirPath, e))
    const start = tracks.findIndex((t) => t.path === toTrack(dirPath, entry).path)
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
  // 去重面板不依赖写权限：任何目录都可打开（只读库内的文件同样允许移入备份目录）
  const openDedupe = () => setDialog({ kind: 'dedupe' })

  // 去重移动成功：播放队列跟随备份落位路径；有成功项时刷新当前目录并广播给其他页面
  const handleDedupeMoved = (result: DedupeMoveResult) => {
    for (const item of result.results) {
      if (item.ok && item.finalPath) relocatePaths(item.path, item.finalPath)
    }
    if (result.okCount > 0) {
      setNotice(`已移动 ${result.okCount} 个重复文件到 ${result.backupDir}`)
      notifyFilesChanged()
      setRefresh((r) => r + 1)
    }
  }

  // 定位到重复文件所在目录（面板随即关闭，由列表重新加载该目录）
  const revealDedupeFile = (relPath: string) => {
    const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : ''
    setDialog(null)
    goTo(dir)
  }

  // 试听重复文件：以单曲队列交给播放器，复用文件页已有的播放能力
  const playDedupeFile = (file: DedupeFile) => {
    play([{ path: file.path, name: file.name, media: file.media }], 0)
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
      {/* 工具栏："新建文件夹"始终可用（只读库内同样允许建目录）；
          "上传"仅在可写目录渲染（只读库名称的由来就是无法上传）；
          勾选条目后（多选模式）追加"移动/删除" */}
      <div className="files-toolbar">
        {/* 新建文件夹入口：当前目录加载完成即可渲染，加载中不可触发 */}
        {ready && (
          <button type="button" className="btn-toolbar" onClick={openNewFolder}>
            新建文件夹
          </button>
        )}
        {/* 上传入口：只读库仅限制上传，因此仅在此处保留 readOnly 判断 */}
        {ready && !readOnly && (
          <UploadButton currentPath={path} onUploaded={() => setRefresh((r) => r + 1)} />
        )}
        {/* 去重入口：任何目录都可用（扫描是只读操作，移动项由面板按文件选择决定） */}
        {ready && (
          <button type="button" className="btn-toolbar" onClick={openDedupe}>
            查找重复文件
          </button>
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
      {/* 文件树：根层及展开目录懒加载；加载/错误/空目录状态都在树内就地展示，
          非音视频文件由树过滤后不渲染 */}
      <FileTree
        path={path}
        refreshToken={refresh}
        selected={selected}
        onToggleSelect={handleToggleSelect}
        onDirLoaded={handleDirLoaded}
        onPlayFile={handlePlayFile}
        onRename={openRename}
        onMove={(relPath) => openMove([relPath])}
        onDelete={(relPath) => openTrash([relPath])}
      />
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
      {/* 去重面板：扫描范围默认为当前目录；移动成功后刷新并通知其他页面 */}
      {dialog?.kind === 'dedupe' && (
        <DedupeDialog
          currentPath={path}
          onClose={() => setDialog(null)}
          onMoved={handleDedupeMoved}
          onPlay={playDedupeFile}
          onReveal={revealDedupeFile}
        />
      )}
    </div>
  )
}
