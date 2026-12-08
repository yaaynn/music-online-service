// 桌面歌词搜索窗：由歌词窗的放大镜按钮打开，加载 /desktop-lyrics-search。
// 复用主窗口的 LyricsSearchDialog；绑定/解绑成功后通知主窗口刷新歌词并关闭本窗。
import { useSearchParams } from 'react-router-dom'
import { LyricsSearchDialog } from './LyricsSearchDialog'

export function DesktopLyricsSearchPage() {
  // 主进程把当前曲目信息放在 query 中：path 必需，歌名/歌手用于预填
  const [params] = useSearchParams()
  const path = params.get('path') ?? ''
  const title = params.get('title') ?? ''
  const artist = params.get('artist') ?? ''

  // 没有曲目时给出明确提示（正常入口不会打开该窗口）
  if (path === '') {
    return (
      <div className="desktop-lyrics-search-page">
        <p className="desktop-lyrics-search-empty">当前没有正在播放的歌曲。</p>
      </div>
    )
  }

  return (
    <div className="desktop-lyrics-search-page">
      <LyricsSearchDialog
        song={path}
        title={title}
        artist={artist}
        onClose={() => { window.lyricsDesktop?.closeWindow() }}
        onBound={() => {
          // 主窗口会重新拉取歌词并推送给歌词窗，随后关闭搜索窗
          window.lyricsDesktop?.refreshLyrics()
          window.lyricsDesktop?.closeWindow()
        }}
      />
    </div>
  )
}
