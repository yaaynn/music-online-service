// 目录浏览页：面包屑导航 + 条目列表；URL（/files/<相对路径>）与目录状态保持同步；
// 点击条目"播放"接入播放器：音频把同目录全部音频按目录顺序入队，视频打开视频模态
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { listFiles } from '../api/files'
import type { Entry } from '../api/files'
import { isAudio, isVideo } from '../api/media'
import { usePlayer } from '../player/PlayerContext'
import type { Track } from '../player/PlayerContext'
import { VideoModal } from '../player/VideoModal'
import { EntryList } from './EntryList'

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

// 目录浏览页组件
export function FilesPage() {
  // 通配段参数（react-router 中参数名为 '*'），如 /files/a/b → 'a/b'
  const params = useParams()
  const navigate = useNavigate()
  const { play } = usePlayer()
  // 当前目录条目列表（null 表示加载中）与错误消息
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [error, setError] = useState('')
  // 正在播放的视频曲目（null 表示模态关闭）
  const [videoTrack, setVideoTrack] = useState<Track | null>(null)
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

  // 播放按钮接线：视频打开模态；音频把同目录全部音频按目录顺序入队并从被点击曲目开始
  const handlePlay = (entry: Entry, relPath: string) => {
    if (entries === null) return
    if (isVideo(entry.name)) {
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
      {entries !== null && <EntryList entries={entries} currentPath={path} onPlay={handlePlay} />}
      {/* 视频模态：关闭即卸载（video 元素移除、播放停止） */}
      {videoTrack !== null && <VideoModal track={videoTrack} onClose={() => setVideoTrack(null)} />}
    </div>
  )
}
