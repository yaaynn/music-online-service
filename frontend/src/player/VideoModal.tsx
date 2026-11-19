// 视频播放模态：以 <video> 在线播放选中的视频文件；
// 打开时探测同目录同名外挂字幕（后端把 .srt/.vtt 统一转成 WebVTT），
// 存在则挂载 <track>（默认开启，可在原生控件中关闭）；
// 加载/解码失败时先用 HEAD 探测区分「文件已不存在」与「格式不支持」：
// 文件缺失只提示文件名与路径（便于排查目录重构，不给无效的下载链接），
// 其他情况沿用原有中文提示 + 下载兜底；关闭即卸载（video 元素随之移除、播放停止）
import { useEffect, useRef, useState } from 'react'
import { downloadUrl } from '../api/files'
import { ensureAuthorized } from '../api/client'
import { probeMissingFile, probeSubtitle, streamUrl, subtitleUrl } from '../api/media'
import type { Track } from './PlayerContext'
// 视频均衡器：启用时给当前 <video> 挂独立音频链，关闭模态时释放
import { useElementEqualizer } from './EqualizerContext'

interface VideoModalProps {
  track: Track      // 要播放的视频曲目
  onClose: () => void  // 关闭回调（父组件清空状态完成卸载）
}

// 失败类型：missing=文件不存在；unsupported=格式无法在线播放；null=尚未失败
type Failure = 'missing' | 'unsupported' | null

export function VideoModal({ track, onClose }: VideoModalProps) {
  // 播放失败类型：null 时正常渲染 video 元素
  const [failure, setFailure] = useState<Failure>(null)
  // 是否存在同名外挂字幕：探测完成前为 false（不渲染空 <track>）
  const [hasSubtitle, setHasSubtitle] = useState(false)
  // 组件是否仍挂载：探测是异步的，弹窗关闭后不再写状态
  const mountedRef = useRef(true)
  // 是否已有探测在飞：同一轮失败可能连续触发 error，只探测一次
  const probingRef = useRef(false)
  // 视频元素本身：回调 ref 存入 state，均衡器链需要真实元素（ref 对象变化不触发渲染）
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null)
  // 均衡器：启用时建链、关闭时旁路、模态关闭时释放
  useElementEqualizer(videoEl)

  // 挂载状态标记：卸载时置 false，供异步探测判断结果是否还可落地
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // 字幕探测：切换视频先复位，迟到结果用 active 标记丢弃，避免串片
  useEffect(() => {
    let active = true
    setHasSubtitle(false)
    void (async () => {
      const exists = await probeSubtitle(track.path)
      if (active) setHasSubtitle(exists)
    })()
    return () => { active = false }
  }, [track.path])

  // 视频出错回调：先校验会话（401 走全局登录跳转），再异步判定失败类型
  const handleError = () => {
    if (probingRef.current || failure !== null) return
    probingRef.current = true
    void ensureAuthorized()
    void (async () => {
      const missing = await probeMissingFile(track.path)
      // 弹窗已关闭：结果作废，避免卸载后继续设置状态
      if (!mountedRef.current) return
      probingRef.current = false
      setFailure(missing ? 'missing' : 'unsupported')
    })()
  }

  return (
    /* 遮罩层：点击空白处也可关闭 */
    <div className="video-modal-backdrop" onClick={onClose}>
      <div
        className="video-modal"
        role="dialog"
        aria-label={`视频播放：${track.name}`}
        onClick={(e) => { e.stopPropagation() }}
      >
        <header className="video-modal-header">
          <span className="video-modal-title">{track.name}</span>
          <button type="button" className="video-modal-close" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </header>
        {failure === 'missing' ? (
          /* 文件缺失分支：只提示文件名与完整路径，不提供下载（源文件已不存在） */
          <div className="video-modal-error" role="status">
            <p>「{track.name}」文件已不存在：{track.path}</p>
            <p>可能已被移动或删除，请检查文件是否还在原位置。</p>
          </div>
        ) : failure === 'unsupported' ? (
          /* 格式不支持分支：不吞错，给出固定文案与下载链接 */
          <div className="video-modal-error" role="alert">
            <p>「{track.name}」该格式无法在线播放</p>
            <a href={downloadUrl(track.path)} download>下载该文件</a>
          </div>
        ) : (
          /* 播放分支：Cookie 鉴权由浏览器对同源请求自动携带，标签 src 无需附加令牌；
             有外挂字幕时挂 <track>，default 默认开启，用户可在原生控件关闭 */
          <video
            ref={setVideoEl}
            className="video-modal-player"
            controls
            autoPlay
            src={streamUrl(track.path)}
            onError={handleError}
          >
            {hasSubtitle && (
              <track
                kind="subtitles"
                src={subtitleUrl(track.path)}
                srcLang="zh"
                label="字幕"
                default
              />
            )}
          </video>
        )}
      </div>
    </div>
  )
}
