// 桌面歌词设置页：由 Electron 设置窗通过 /desktop-lyrics-settings 路由加载。
// 页面不访问后端接口，只通过歌词预加载脚本的白名单 API 读写主进程保存的外观配置；
// 每次修改都即时提交，主进程归一化落盘后立刻重发载荷，歌词窗实时生效。
import { useEffect, useState } from 'react'
import type { LyricsConfig } from './lyricsBridge'

// 字号区间：与主进程 lyrics-settings.cjs 的 MIN_FONT_SIZE / MAX_FONT_SIZE 保持一致
const MIN_FONT_SIZE = 12
const MAX_FONT_SIZE = 200

// 字体族选项：值必须与主进程 lyrics-settings.cjs 的白名单一致
const FONT_FAMILY_OPTIONS: Array<{ value: LyricsConfig['fontFamily']; label: string }> = [
  { value: 'system', label: '系统默认' },
  { value: 'pingfang', label: '苹方' },
  { value: 'songti', label: '宋体' },
  { value: 'kaiti', label: '楷体' },
]

// 字重选项：只区分常规与加粗，避免设置项过细
const FONT_WEIGHT_OPTIONS: Array<{ value: LyricsConfig['fontWeight']; label: string }> = [
  { value: 'normal', label: '常规' },
  { value: 'bold', label: '加粗' },
]

// 对齐方式选项
const ALIGN_OPTIONS: Array<{ value: LyricsConfig['align']; label: string }> = [
  { value: 'left', label: '左对齐' },
  { value: 'center', label: '居中' },
  { value: 'right', label: '右对齐' },
]

// 布局选项：水平长条 / 垂直竖排（歌词卡片旋转 90°）
const ORIENTATION_OPTIONS: Array<{ value: LyricsConfig['orientation']; label: string }> = [
  { value: 'horizontal', label: '水平' },
  { value: 'vertical', label: '垂直' },
]

// 歌词颜色选项：色块用于预览，「已唱」颜色与渲染页保持一致
const COLOR_OPTIONS: Array<{ value: LyricsConfig['color']; label: string; sample: string }> = [
  { value: 'white', label: '白色', sample: '#ffffff' },
  { value: 'yellow', label: '浅黄', sample: '#ffd666' },
  { value: 'pink', label: '浅粉', sample: '#ff8ab3' },
  { value: 'cyan', label: '浅青', sample: '#7ee5ff' },
]

// 显示项开关：键名限定为 LyricsConfig 中的布尔字段
const TOGGLE_ITEMS: Array<{
  key: 'showTitle' | 'showTranslation' | 'showNext' | 'showTime'
  label: string
}> = [
  { key: 'showTitle', label: '标题与歌手' },
  { key: 'showTranslation', label: '翻译' },
  { key: 'showNext', label: '下一行' },
  { key: 'showTime', label: '播放时间' },
]

export function DesktopLyricsSettingsPage() {
  // 当前配置：null 表示尚未读取完成
  const [config, setConfig] = useState<LyricsConfig | null>(null)
  // 字号输入框草稿：输入过程中允许空串等中间状态，失焦/回车时再校验提交
  const [fontDraft, setFontDraft] = useState('')
  // 错误提示：无桌面桥或读写失败时展示，不阻塞页面其余部分
  const [error, setError] = useState('')

  // 首次挂载读取配置：cancelled 标记丢弃严格模式下已卸载实例的迟到响应
  useEffect(() => {
    const api = window.lyricsDesktop
    if (!api) {
      setError('请在桌面应用中打开此页面')
      return
    }
    let cancelled = false
    api.getSettings()
      .then((next) => {
        if (cancelled) return
        if (next === null) {
          setError('读取设置失败')
          return
        }
        setConfig(next)
      })
      .catch(() => {
        if (!cancelled) setError('读取设置失败')
      })
    return () => { cancelled = true }
  }, [])

  // 提交单项修改：先在本地回填让控件即时响应，再以主进程返回的归一化结果覆盖；
  // 失败时保留本地值并提示，避免控件回到旧值造成「点了没反应」的错觉
  const update = (patch: Partial<LyricsConfig>) => {
    setConfig((prev) => (prev === null ? prev : { ...prev, ...patch }))
    const api = window.lyricsDesktop
    if (!api) return
    api.updateSettings(patch)
      .then((next) => {
        if (next !== null) setConfig(next)
      })
      .catch(() => { setError('保存设置失败') })
  }

  // 字号配置变化时同步输入框草稿：滑杆拖动、主进程回填或切换配置都以生效值为准
  useEffect(() => {
    if (config !== null) setFontDraft(String(config.fontSize))
  }, [config?.fontSize])

  // 提交手动输入的字号：非法内容回退当前值，越界值收敛到 12~200 后取整；
  // 与当前值相同则不重复提交，避免无效请求
  const commitFontSize = () => {
    if (config === null) return
    const value = Number(fontDraft.trim())
    if (fontDraft.trim() === '' || !Number.isFinite(value)) {
      setFontDraft(String(config.fontSize))
      return
    }
    const clamped = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(value)))
    setFontDraft(String(clamped))
    if (clamped !== config.fontSize) update({ fontSize: clamped })
  }

  return (
    <div className="lyrics-settings-page">
      {/* 标题区：说明修改即时生效，无需额外保存 */}
      <header className="lyrics-settings-header">
        <h1 className="lyrics-settings-title">桌面歌词设置</h1>
        <p className="lyrics-settings-subtitle">修改会立即同步到桌面歌词</p>
      </header>

      {error !== '' && <p className="lyrics-settings-error">{error}</p>}
      {config === null && error === '' && <p className="lyrics-settings-loading">正在读取设置…</p>}

      {config !== null && (
        <div className="lyrics-settings-body">
          {/* 字体：字号、字体族、字重、颜色、对齐 */}
          <section className="lyrics-settings-group">
            <h2 className="lyrics-settings-group-title">字体</h2>

            {/* 字号：滑杆拖动即时生效，右侧数字框支持手动输入（失焦或回车提交） */}
            <div className="lyrics-settings-row">
              <span className="lyrics-settings-label">字号</span>
              <input
                type="range"
                className="lyrics-settings-range"
                aria-label="字号"
                min={MIN_FONT_SIZE}
                max={MAX_FONT_SIZE}
                step={1}
                value={config.fontSize}
                onChange={(e) => { update({ fontSize: Number(e.target.value) }) }}
              />
              <input
                type="number"
                className="lyrics-settings-number"
                aria-label="字号数值"
                min={MIN_FONT_SIZE}
                max={MAX_FONT_SIZE}
                step={1}
                value={fontDraft}
                onChange={(e) => { setFontDraft(e.target.value) }}
                onBlur={commitFontSize}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitFontSize()
                }}
              />
              <span className="lyrics-settings-unit">px</span>
            </div>

            <label className="lyrics-settings-row">
              <span className="lyrics-settings-label">字体</span>
              <select
                className="lyrics-settings-select"
                aria-label="字体"
                value={config.fontFamily}
                onChange={(e) => { update({ fontFamily: e.target.value as LyricsConfig['fontFamily'] }) }}
              >
                {FONT_FAMILY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>

            <label className="lyrics-settings-row">
              <span className="lyrics-settings-label">字重</span>
              <select
                className="lyrics-settings-select"
                aria-label="字重"
                value={config.fontWeight}
                onChange={(e) => { update({ fontWeight: e.target.value as LyricsConfig['fontWeight'] }) }}
              >
                {FONT_WEIGHT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>

            <div className="lyrics-settings-row">
              <span className="lyrics-settings-label">颜色</span>
              <div className="lyrics-settings-swatches">
                {COLOR_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={`lyrics-settings-swatch${config.color === option.value ? ' is-active' : ''}`}
                    style={{ background: option.sample }}
                    aria-label={`颜色：${option.label}`}
                    aria-pressed={config.color === option.value}
                    onClick={() => { update({ color: option.value }) }}
                  />
                ))}
              </div>
            </div>

            <div className="lyrics-settings-row">
              <span className="lyrics-settings-label">对齐</span>
              <div className="lyrics-settings-segment">
                {ALIGN_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={`lyrics-settings-segment-btn${config.align === option.value ? ' is-active' : ''}`}
                    aria-pressed={config.align === option.value}
                    onClick={() => { update({ align: option.value }) }}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* 显示内容：四个独立开关 */}
          <section className="lyrics-settings-group">
            <h2 className="lyrics-settings-group-title">显示内容</h2>
            <div className="lyrics-settings-checks">
              {TOGGLE_ITEMS.map((item) => (
                <label key={item.key} className="lyrics-settings-check">
                  <input
                    type="checkbox"
                    checked={config[item.key]}
                    onChange={(e) => { update({ [item.key]: e.target.checked } as Partial<LyricsConfig>) }}
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>
          </section>

          {/* 窗口：透明度、置顶与布局 */}
          <section className="lyrics-settings-group">
            <h2 className="lyrics-settings-group-title">窗口</h2>

            <label className="lyrics-settings-row">
              <span className="lyrics-settings-label">不透明度</span>
              <input
                type="range"
                className="lyrics-settings-range"
                aria-label="不透明度"
                min={40}
                max={100}
                step={5}
                value={Math.round(config.opacity * 100)}
                onChange={(e) => { update({ opacity: Number(e.target.value) / 100 }) }}
              />
              <output className="lyrics-settings-value">{Math.round(config.opacity * 100)}%</output>
            </label>

            <label className="lyrics-settings-check lyrics-settings-check-standalone">
              <input
                type="checkbox"
                checked={config.alwaysOnTop}
                onChange={(e) => { update({ alwaysOnTop: e.target.checked }) }}
              />
              <span>窗口置顶</span>
            </label>

            <div className="lyrics-settings-row">
              <span className="lyrics-settings-label">布局</span>
              <div className="lyrics-settings-segment">
                {ORIENTATION_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={`lyrics-settings-segment-btn${config.orientation === option.value ? ' is-active' : ''}`}
                    aria-pressed={config.orientation === option.value}
                    onClick={() => { update({ orientation: option.value }) }}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
