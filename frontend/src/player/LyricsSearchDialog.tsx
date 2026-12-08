// 歌词搜索弹窗：歌名/歌手分开输入，下拉框选择歌词源（默认自动：LRCLIB 优先），
// 本地结果始终返回；选中结果即绑定到当前歌曲。
import { useEffect, useRef, useState } from 'react'
import type { LyricsSearchResult, LyricsSource } from '../api/lyrics'
import { bindLyrics, searchLyrics, unbindLyrics } from '../api/lyrics'
import { Button } from '../components/Button'

// 弹窗入参：当前歌曲虚拟路径、标签歌名/歌手（用于预填）、关闭回调、绑定成功回调
interface LyricsSearchDialogProps {
  song: string
  title?: string
  artist?: string
  onClose: () => void
  onBound: () => void
}

// 结果类别对应的中文标签
const KIND_LABEL: Record<LyricsSearchResult['kind'], string> = {
  bound: '已关联',
  local: '本地文件',
  stored: '已下载',
  online: '在线',
}

// 在线来源展示名
const SOURCE_LABEL: Record<LyricsSource, string> = {
  local: '仅本地',
  auto: '自动',
  netease: '网易云',
  qq: 'QQ 音乐',
  kugou: '酷狗',
  lrclib: 'LRCLIB',
}

// 下拉框选项顺序：默认自动（LRCLIB 优先），其后为手动指定来源
const SOURCE_OPTIONS: LyricsSource[] = ['auto', 'netease', 'qq', 'kugou', 'lrclib', 'local']

// 从歌曲路径取默认关键字（去掉目录与扩展名）
function defaultQuery(song: string): string {
  const name = song.slice(song.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

export function LyricsSearchDialog({ song, title, artist, onClose, onBound }: LyricsSearchDialogProps) {
  // 歌名默认取标签标题，缺失时回退文件名；歌手默认取标签，可清空以搜索所有歌手
  const [titleQuery, setTitleQuery] = useState(() => title?.trim() || defaultQuery(song))
  const [artistQuery, setArtistQuery] = useState(() => artist?.trim() ?? '')
  // 当前在线来源：默认自动（LRCLIB 优先，失败时回退到非官方源）
  const [source, setSource] = useState<LyricsSource>('auto')
  const [results, setResults] = useState<LyricsSearchResult[]>([])
  const [warning, setWarning] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  // 正在绑定的结果 ID（空串表示空闲），用于禁用重复点击
  const [bindingId, setBindingId] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)
  // 请求序号：切换来源可能连续触发搜索，只接受最后一次响应，避免旧结果覆盖新结果
  const requestSeq = useRef(0)

  // 执行搜索：歌名、歌手与在线来源一起提交
  async function runSearch(nextTitle: string, nextArtist: string, nextSource: LyricsSource) {
    const seq = ++requestSeq.current
    setLoading(true)
    setError('')
    setWarning('')
    try {
      const resp = await searchLyrics(song, nextTitle, nextArtist, nextSource)
      if (seq !== requestSeq.current) return
      setResults(resp.results)
      setWarning(resp.warning ?? '')
    } catch (err) {
      if (seq !== requestSeq.current) return
      setError(err instanceof Error ? err.message : '搜索失败')
      setResults([])
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }

  // 打开弹窗即按默认来源（网易云）搜索一次，并聚焦歌名输入框
  useEffect(() => {
    void runSearch(titleQuery, artistQuery, source)
    inputRef.current?.focus()
    // 只在挂载时执行：后续搜索由表单提交或切换来源触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Esc 关闭弹窗
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [onClose])

  // 绑定选中结果：成功后通知父组件刷新歌词并关闭
  async function handleBind(resultId: string) {
    setBindingId(resultId)
    setError('')
    try {
      await bindLyrics(song, resultId)
      onBound()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '绑定失败')
    } finally {
      setBindingId('')
    }
  }

  // 解除当前关联：回到同名 .lrc / 内嵌歌词
  async function handleUnbind() {
    setBindingId('unbind')
    setError('')
    try {
      await unbindLyrics(song)
      onBound()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '解除关联失败')
    } finally {
      setBindingId('')
    }
  }

  // 当前歌曲是否已有歌词关联（用于显示解除入口）
  const hasBound = results.some((r) => r.kind === 'bound' && r.song === song)

  return (
    <>
      {/* 遮罩：点击关闭 */}
      <div className="lyrics-dialog-backdrop" onClick={onClose} />
      <div className="lyrics-dialog" role="dialog" aria-modal="true" aria-label="搜索歌词">
        <header className="lyrics-dialog-header">
          <h2 className="lyrics-dialog-title">搜索歌词</h2>
          <button type="button" className="lyrics-dialog-close" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </header>

        <form
          className="lyrics-dialog-search"
          onSubmit={(e) => {
            e.preventDefault()
            void runSearch(titleQuery, artistQuery, source)
          }}
        >
          {/* 歌名与歌手分开输入：同名歌曲靠歌手区分，避免匹配到别人的歌词 */}
          <div className="lyrics-dialog-fields">
            <input
              ref={inputRef}
              className="lyrics-dialog-input"
              aria-label="歌曲名称"
              placeholder="歌曲名称"
              value={titleQuery}
              onChange={(e) => { setTitleQuery(e.target.value) }}
            />
            <input
              className="lyrics-dialog-input"
              aria-label="歌手"
              placeholder="歌手（可留空）"
              value={artistQuery}
              onChange={(e) => { setArtistQuery(e.target.value) }}
            />
          </div>
          <div className="lyrics-dialog-actions">
            <label className="lyrics-dialog-source">
              歌词源
              <select
                aria-label="歌词源"
                value={source}
                onChange={(e) => {
                  // 切换来源立即按当前歌名/歌手重搜，避免再点一次搜索
                  const next = e.target.value as LyricsSource
                  setSource(next)
                  void runSearch(titleQuery, artistQuery, next)
                }}
              >
                {SOURCE_OPTIONS.map((value) => (
                  <option key={value} value={value}>
                    {value === 'auto' ? '自动（官方优先）' : SOURCE_LABEL[value]}
                  </option>
                ))}
              </select>
            </label>
            <Button type="submit" disabled={loading}>
              {loading ? '搜索中…' : '搜索'}
            </Button>
          </div>
        </form>

        {warning !== '' && <p className="lyrics-dialog-warning">{warning}</p>}
        {error !== '' && <p className="form-error">{error}</p>}

        <div className="lyrics-dialog-results">
          {!loading && results.length === 0 && (
            <p className="lyrics-dialog-hint">没有匹配的歌词；可切换歌词源或调整歌名/歌手再试</p>
          )}
          {results.map((item) => (
            <div className="lyrics-result" key={item.id}>
              <div className="lyrics-result-main">
                <p className="lyrics-result-title">{item.title || item.file || item.id}</p>
                <p className="lyrics-result-meta">
                  <span className="lyrics-result-kind">
                    {KIND_LABEL[item.kind]}
                    {item.source != null ? ` · ${SOURCE_LABEL[item.source]}` : ''}
                  </span>
                  {item.artist !== '' && <span>{item.artist}</span>}
                  {/* 在线候选未拉取预览时同步状态未知，不显示会误导的“纯文本” */}
                  {(item.kind !== 'online' || (item.preview?.length ?? 0) > 0) && (
                    <span>{item.synced ? '同步歌词' : '纯文本'}</span>
                  )}
                  {item.hasTranslation && <span>含翻译</span>}
                </p>
                {item.preview !== null && item.preview.length > 0 && (
                  <p className="lyrics-result-preview">
                    {item.preview.map((line) => line.text).join(' / ')}
                  </p>
                )}
              </div>
              <button
                type="button"
                className="lyrics-result-use"
                disabled={bindingId !== ''}
                onClick={() => { void handleBind(item.id) }}
              >
                {bindingId === item.id ? '绑定中…' : '使用'}
              </button>
            </div>
          ))}
        </div>

        {hasBound && (
          <button
            type="button"
            className="lyrics-dialog-unbind"
            disabled={bindingId !== ''}
            onClick={() => { void handleUnbind() }}
          >
            解除当前关联
          </button>
        )}
      </div>
    </>
  )
}
