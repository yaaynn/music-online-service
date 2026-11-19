// 均衡器面板：启用开关、预设选择、10 段竖向增益滑块与预增益；
// 打开时锁定 Tab 焦点、支持 Esc 与遮罩关闭，关闭后把焦点还给打开前的元素
import { useEffect, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { EQ_BANDS, EQ_PRESETS } from './equalizer'
import type { EqPresetId } from './equalizer'
import { EQ_GAIN_LIMIT, EQ_PREAMP_MAX, EQ_PREAMP_MIN, useEqualizer } from './EqualizerContext'

// dB 文案：正数带 + 号，0 显示 0 dB
function formatDb(value: number): string {
  return `${value > 0 ? '+' : ''}${value} dB`
}

// 刻度文案：只保留数值与符号，避免刻度列过宽
function formatTick(value: number): string {
  return value > 0 ? `+${value}` : String(value)
}

// 刻度值：最大值、±10、±5、0、最小值；点击即可把滑块设为该值
const GAIN_TICKS = [EQ_GAIN_LIMIT, 10, 5, 0, -5, -10, -EQ_GAIN_LIMIT]
const PREAMP_TICKS = [EQ_PREAMP_MAX, 10, 5, 0, -5, -10, EQ_PREAMP_MIN]

// 滚轮微调：每格 ±1；使用非被动监听以阻止页面跟随滚动。
// 回调经 ref 读取，避免每次渲染重建监听。
function useWheelStep(
  ref: React.RefObject<HTMLInputElement | null>,
  onStep: (delta: number) => void,
): void {
  const callbackRef = useRef(onStep)
  callbackRef.current = onStep
  useEffect(() => {
    const el = ref.current
    if (el === null) return
    const handler = (e: WheelEvent) => {
      e.preventDefault()
      // deltaY < 0 表示向上滚动：数值 +1
      callbackRef.current(e.deltaY < 0 ? 1 : -1)
    }
    el.addEventListener('wheel', handler, { passive: false })
    return () => {
      el.removeEventListener('wheel', handler)
    }
  }, [ref])
}

// 单个频段列：数值、竖向滑块、右侧可点击刻度、频率标签
function BandColumn({ band, value, disabled, onChange }: {
  band: { freq: number; label: string }
  value: number
  disabled: boolean
  onChange(value: number): void
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  // 滚轮步进 1dB（越界由 Provider 钳制）
  useWheelStep(inputRef, (delta) => { onChange(value + delta) })
  // 把 dB 值换算成刻度在滑轨上的百分比位置
  const range = EQ_GAIN_LIMIT * 2
  return (
    <div className="eq-band">
      <span className="eq-band-value">{formatDb(value)}</span>
      <div className="eq-band-slider">
        <input
          ref={inputRef}
          type="range"
          aria-label={`${band.label} Hz`}
          min={-EQ_GAIN_LIMIT}
          max={EQ_GAIN_LIMIT}
          step={1}
          value={value}
          disabled={disabled}
          onChange={(e) => { onChange(Number(e.target.value)) }}
        />
        {/* 右侧刻度：点击直接设置该 dB 值 */}
        <div className="eq-band-scale">
          {GAIN_TICKS.map((tick) => (
            <button
              key={tick}
              type="button"
              className="eq-tick"
              style={{ top: `${((EQ_GAIN_LIMIT - tick) / range) * 100}%` }}
              disabled={disabled}
              aria-label={`${band.label} Hz 设为 ${formatDb(tick)}`}
              title={`设为 ${formatDb(tick)}`}
              onClick={() => { onChange(tick) }}
            >
              <span className="eq-tick-mark" aria-hidden="true" />
              <span>{formatTick(tick)}</span>
            </button>
          ))}
        </div>
      </div>
      <span className="eq-band-label">{band.label}</span>
    </div>
  )
}

// 预增益：横向滑块 + 下方刻度（同样支持滚轮与点击设置）
function PreampControl({ value, disabled, onChange }: {
  value: number
  disabled: boolean
  onChange(value: number): void
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  useWheelStep(inputRef, (delta) => { onChange(value + delta) })
  const range = EQ_PREAMP_MAX - EQ_PREAMP_MIN
  return (
    <div className="eq-preamp" title="预增益用于整体提升/衰减，正值过大可能削波">
      <span>预增益</span>
      <div className="eq-preamp-slider">
        <input
          ref={inputRef}
          type="range"
          aria-label="预增益"
          min={EQ_PREAMP_MIN}
          max={EQ_PREAMP_MAX}
          step={1}
          value={value}
          disabled={disabled}
          onChange={(e) => { onChange(Number(e.target.value)) }}
        />
        <div className="eq-preamp-scale">
          {PREAMP_TICKS.map((tick) => (
            <button
              key={tick}
              type="button"
              className="eq-tick eq-tick-horizontal"
              style={{ left: `${((tick - EQ_PREAMP_MIN) / range) * 100}%` }}
              disabled={disabled}
              aria-label={`预增益设为 ${formatDb(tick)}`}
              title={`设为 ${formatDb(tick)}`}
              onClick={() => { onChange(tick) }}
            >
              <span className="eq-tick-mark" aria-hidden="true" />
              <span>{formatTick(tick)}</span>
            </button>
          ))}
        </div>
      </div>
      <span className="eq-band-value">{formatDb(value)}</span>
    </div>
  )
}

export function EqualizerPanel() {
  const {
    settings, supported, panelOpen, closePanel,
    setEnabled, selectPreset, setBandGain, setPreamp, reset,
  } = useEqualizer()
  // 面板容器引用：焦点陷阱需要在其内部查询可聚焦控件
  const panelRef = useRef<HTMLElement | null>(null)
  // 关闭按钮引用：面板打开后焦点先落到这里
  const closeRef = useRef<HTMLButtonElement | null>(null)
  // 打开前的焦点元素：关闭时恢复，避免焦点丢失到 document.body
  const previousFocusRef = useRef<HTMLElement | null>(null)

  // 打开/关闭时的焦点转移：打开记下原焦点并聚焦关闭按钮，关闭（含卸载）时恢复原焦点
  useEffect(() => {
    if (!panelOpen) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    closeRef.current?.focus()
    return () => {
      previousFocusRef.current?.focus()
    }
  }, [panelOpen])

  // Esc 关闭：仅在面板打开时监听 document 的 keydown
  useEffect(() => {
    if (!panelOpen) return
    const handleDocumentKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePanel()
    }
    document.addEventListener('keydown', handleDocumentKeyDown)
    return () => {
      document.removeEventListener('keydown', handleDocumentKeyDown)
    }
  }, [panelOpen, closePanel])

  // 简易焦点陷阱：Tab / Shift+Tab 在面板内首尾循环，不把焦点移出对话框
  const handlePanelKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab') return
    const panel = panelRef.current
    if (panel === null) return
    // 收集所有可用控件（滑块在未启用时禁用，需排除 disabled）
    const focusables = Array.from(
      panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled])'),
    )
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement
    if (!focusables.includes(active as HTMLElement)) {
      e.preventDefault()
      first.focus()
      return
    }
    if (e.shiftKey && active === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }

  // 面板关闭时不渲染任何内容
  if (!panelOpen) return null

  return (
    // 遮罩：点击空白处关闭；面板内部点击阻止冒泡，避免误关
    <div className="eq-overlay" onClick={closePanel}>
      <section
        ref={panelRef}
        className="eq-panel"
        role="dialog"
        aria-modal="true"
        aria-label="均衡器"
        onKeyDown={handlePanelKeyDown}
        onClick={(e) => { e.stopPropagation() }}
      >
        <header className="eq-header">
          <h2 className="eq-title">均衡器</h2>
          <button
            ref={closeRef}
            type="button"
            className="eq-close"
            aria-label="关闭均衡器"
            onClick={closePanel}
          >
            ×
          </button>
        </header>

        {/* 环境不支持 Web Audio 时只显示说明，不渲染任何控件 */}
        {!supported ? (
          <p className="eq-hint">当前环境不支持 Web Audio，均衡器不可用。</p>
        ) : (
          <>
            <div className="eq-controls">
              {/* 启用开关：关闭时各段滑块禁用，避免"调了但没效果"的困惑 */}
              <label className="eq-switch">
                <input
                  type="checkbox"
                  aria-label="启用均衡器"
                  checked={settings.enabled}
                  onChange={(e) => { setEnabled(e.target.checked) }}
                />
                启用
              </label>
              <label className="eq-preset">
                预设
                <select
                  aria-label="均衡器预设"
                  value={settings.preset}
                  disabled={!settings.enabled}
                  onChange={(e) => { selectPreset(e.target.value as EqPresetId) }}
                >
                  {EQ_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>{preset.label}</option>
                  ))}
                  {/* 手动调整后预设显示为「自定义」，该项不可选 */}
                  {settings.preset === 'custom' && (
                    <option value="custom" disabled>自定义</option>
                  )}
                </select>
              </label>
            </div>

            {/* 10 段竖向滑块：上方显示当前 dB，下方为频率标签，右侧为可点击刻度 */}
            <div className="eq-bands">
              {EQ_BANDS.map((band, i) => (
                <BandColumn
                  key={band.freq}
                  band={band}
                  value={settings.gains[i] ?? 0}
                  disabled={!settings.enabled}
                  onChange={(v) => { setBandGain(i, v) }}
                />
              ))}
            </div>

            <footer className="eq-footer">
              {/* 预增益：整体提升或衰减，正值过大可能削波 */}
              <PreampControl
                value={settings.preamp}
                disabled={!settings.enabled}
                onChange={setPreamp}
              />
              <div className="eq-footer-actions">
                <span className="eq-hint">设置仅保存在本机，不随账号同步</span>
                <button type="button" className="eq-reset" onClick={reset}>重置</button>
              </div>
            </footer>
          </>
        )}
      </section>
    </div>
  )
}
