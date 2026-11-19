// 歌词搜索弹窗：默认只搜本地（关联索引、歌词目录、库内 .lrc），
// 勾选「在线搜索」后才请求 LRCLIB；选中结果即绑定到当前歌曲。
import { useEffect, useRef, useState } from 'react'
import type { LyricsSearchResult } from '../api/lyrics'
import { bindLyrics, searchLyrics, unbindLyrics } from '../api/lyrics'

// 弹窗入参：当前歌曲虚拟路径、关闭回调、绑定成功回调（用于刷新歌词）
interface LyricsSearchDialogProps {
  song: string
  onClose: () => void
  onBound: () => void
}

// 结果类别对应的中文标签
const KIND_LABEL: Record<LyricsSearchResult['kind'], string> = {
  bound: '已关联',
  local: '本地文件',
  stored: '已下载',
  online: '在线 LRCLIB',
}

// 从歌曲路径取默认关键字（去掉目录与扩展名）
function defaultQuery(song: string): string {
  const name = song.slice(song.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

export function LyricsSearchDialog({ song, onClose, onBound }: LyricsSearchDialogProps) {
  const [query, setQuery] = useState(() => defaultQuery(song))
  const [online, setOnline] = useState(false)
  const [results, setResults] = useState<LyricsSearchResult[]>([])
  const [warning, setWarning] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  // 正在绑定的结果 ID（空串表示空闲），用于禁用重复点击
  const [bindingId, setBindingId] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  // 执行搜索：勾选在线时才传 online=true，后端据此决定是否访问外网
  async function runSearch(q: string, useOnline: boolean) {
    setLoading(true)
    setError('')
    setWarning('')
    try {
      const resp = await searchLyrics(song, q, useOnline)
      setResults(resp.results)
      setWarning(resp.warning ?? '')
    } catch (err) {
      setError(err instanceof Error ? err.message : '搜索失败')
      setResults([])
    } finally {
      setLoading(false)
    }
  }

  // 打开弹窗即用默认关键字做一次本地搜索，并聚焦输入框
  useEffect(() => {
    void runSearch(defaultQuery(song), false)
    inputRef.current?.focus()
    // 只在挂载时执行：后续搜索由表单提交触发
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
            void runSearch(query, online)
          }}
        >
          <input
            ref={inputRef}
            className="lyrics-dialog-input"
            aria-label="搜索关键字"
            placeholder="歌名 / 歌手 / 文件名"
            value={query}
            onChange={(e) => { setQuery(e.target.value) }}
          />
          <label className="lyrics-dialog-online">
            <input
              type="checkbox"
              checked={online}
              onChange={(e) => { setOnline(e.target.checked) }}
            />
            在线搜索
          </label>
          <button type="submit" className="btn-primary lyrics-dialog-submit" disabled={loading}>
            {loading ? '搜索中…' : '搜索'}
          </button>
        </form>

        {warning !== '' && <p className="lyrics-dialog-warning">{warning}</p>}
        {error !== '' && <p className="form-error">{error}</p>}

        <div className="lyrics-dialog-results">
          {!loading && results.length === 0 && (
            <p className="lyrics-dialog-hint">没有匹配的歌词；可勾选「在线搜索」再试</p>
          )}
          {results.map((item) => (
            <div className="lyrics-result" key={item.id}>
              <div className="lyrics-result-main">
                <p className="lyrics-result-title">{item.title || item.file || item.id}</p>
                <p className="lyrics-result-meta">
                  <span className="lyrics-result-kind">{KIND_LABEL[item.kind]}</span>
                  {item.artist !== '' && <span>{item.artist}</span>}
                  <span>{item.synced ? '同步歌词' : '纯文本'}</span>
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
