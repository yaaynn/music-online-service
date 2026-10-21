// 视频播放模态：以 <video> 在线播放选中的视频文件；
// 加载/解码失败时切换为同款中文提示 + 下载兜底链接；关闭即卸载（video 元素随之移除、播放停止）
import { useState } from 'react'
import { downloadUrl } from '../api/files'
import { streamUrl } from '../api/media'
import type { Track } from './PlayerContext'

interface VideoModalProps {
  track: Track      // 要播放的视频曲目
  onClose: () => void  // 关闭回调（父组件清空状态完成卸载）
}

export function VideoModal({ track, onClose }: VideoModalProps) {
  // 视频加载/解码失败标记：true 时用下载兜底替代 video 元素
  const [failed, setFailed] = useState(false)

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
        {failed ? (
          /* 失败分支：不吞错，给出固定文案与下载链接 */
          <div className="video-modal-error" role="alert">
            <p>「{track.name}」该格式无法在线播放</p>
            <a href={downloadUrl(track.path)} download>下载该文件</a>
          </div>
        ) : (
          /* 播放分支：Cookie 鉴权由浏览器对同源请求自动携带，标签 src 无需附加令牌 */
          <video
            className="video-modal-player"
            controls
            autoPlay
            src={streamUrl(track.path)}
            onError={() => { setFailed(true) }}
          />
        )}
      </div>
    </div>
  )
}
