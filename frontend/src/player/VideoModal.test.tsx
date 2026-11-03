// 视频字幕模态测试：字幕探测命中时渲染 <track>，无字幕时不渲染空轨道；
// 同时回归视频加载失败时的「文件缺失 / 格式不支持」提示分支。
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { downloadUrl } from '../api/files'
import { subtitleUrl } from '../api/media'
import type { Track } from './PlayerContext'
import { server } from '../test/msw-handlers'
import { VideoModal } from './VideoModal'

// 测试视频：路径含空格与中文，顺带验证字幕地址的 query 编码
const videoTrack: Track = { path: 'movies/片段 1.mp4', name: '片段 1.mp4', media: null }

describe('视频字幕', () => {
  it('TestSubtitleTrackRenderedWhenProbeHits', async () => {
    // 字幕探测命中：组件异步探测后应挂载一个默认开启的中文字幕轨道
    server.use(
      http.head('*/api/media/subtitle', () => new HttpResponse(null, { status: 200 })),
    )
    render(<VideoModal track={videoTrack} onClose={() => {}} />)

    expect(document.querySelector('video')).not.toBeNull()
    await waitFor(() => {
      expect(document.querySelector('track')).not.toBeNull()
    })

    const track = document.querySelector('track')!
    expect(track).toHaveAttribute('kind', 'subtitles')
    expect(track).toHaveAttribute('srcLang', 'zh')
    expect(track).toHaveAttribute('label', '字幕')
    expect(track).toHaveAttribute('default')
    expect(track.getAttribute('src')).toBe(subtitleUrl(videoTrack.path))
  })

  it('TestNoTrackWhenSubtitleMissing', async () => {
    // 无字幕：待探测请求确实完成后，页面不应出现 <track>
    let probed = false
    server.use(
      http.head('*/api/media/subtitle', () => {
        probed = true
        return new HttpResponse(null, { status: 404 })
      }),
    )
    render(<VideoModal track={videoTrack} onClose={() => {}} />)

    await waitFor(() => { expect(probed).toBe(true) })
    expect(document.querySelector('track')).toBeNull()
  })

  it('TestMissingFileBranch', async () => {
    // 文件缺失：HEAD 流接口 404 时只提示文件名与路径，不展示格式错误/下载链接
    server.use(
      http.head('*/api/media/stream', () => new HttpResponse(null, { status: 404 })),
    )
    render(<VideoModal track={videoTrack} onClose={() => {}} />)

    fireEvent.error(document.querySelector('video')!)
    expect(await screen.findByText(/文件已不存在/)).toBeInTheDocument()
    expect(screen.queryByText(/无法在线播放/)).toBeNull()
  })

  it('TestUnsupportedBranch', async () => {
    // 格式不支持：流接口存在（默认 200）但 video 触发 error，应给出下载兜底
    render(<VideoModal track={videoTrack} onClose={() => {}} />)

    fireEvent.error(document.querySelector('video')!)
    expect(await screen.findByText(/无法在线播放/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '下载该文件' }))
      .toHaveAttribute('href', downloadUrl(videoTrack.path))
  })
})
