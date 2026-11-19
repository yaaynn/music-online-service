// 均衡器纯逻辑测试：频段/预设结构、增益钳制、存储解析与往返、旁路归零、节点写入
import { describe, expect, it } from 'vitest'
import {
  EQ_BANDS,
  EQ_GAIN_LIMIT,
  EQ_PREAMP_MAX,
  EQ_PREAMP_MIN,
  EQ_PRESETS,
  EQ_STORAGE_KEY,
  applyEqSettings,
  clampGain,
  dbToLinear,
  defaultEqSettings,
  effectiveGains,
  isBuiltinPreset,
  parseEqSettings,
  presetGains,
  readEqSettings,
  writeEqSettings,
} from './equalizer'

describe('均衡器逻辑', () => {
  it('TestBandsAndPresetsWellFormed', () => {
    // 10 段且频率递增；每个内置预设的增益数量与频段一致、数值不越界
    expect(EQ_BANDS).toHaveLength(10)
    const freqs = EQ_BANDS.map((b) => b.freq)
    expect([...freqs].sort((a, b) => a - b)).toEqual(freqs)
    for (const preset of EQ_PRESETS) {
      expect(preset.gains).toHaveLength(EQ_BANDS.length)
      for (const g of preset.gains) {
        expect(Math.abs(g)).toBeLessThanOrEqual(EQ_GAIN_LIMIT)
      }
    }
    // custom 不是内置预设，不能作为可选下拉项
    expect(isBuiltinPreset('rock')).toBe(true)
    expect(isBuiltinPreset('custom')).toBe(false)
  })

  it('TestClampGain', () => {
    // 越界钳制、小数取整、非法值归零
    expect(clampGain(20)).toBe(EQ_GAIN_LIMIT)
    expect(clampGain(-20)).toBe(-EQ_GAIN_LIMIT)
    expect(clampGain(3.4)).toBe(3)
    expect(clampGain(Number.NaN)).toBe(0)
    expect(clampGain(Number.POSITIVE_INFINITY)).toBe(0)
  })

  it('TestDisabledBypassesGains', () => {
    // 关闭均衡器时生效增益全为 0（旁路），与用户保存的增益无关
    const gains = presetGains('rock')
    expect(effectiveGains({ enabled: false, preset: 'rock', gains, preamp: 0 }))
      .toEqual(EQ_BANDS.map(() => 0))
    expect(effectiveGains({ enabled: true, preset: 'rock', gains, preamp: 0 })).toEqual(gains)
  })

  it('TestParseEqSettings', () => {
    // 无存储/非法 JSON/增益数组不完整 → 全量默认值
    expect(parseEqSettings(null)).toEqual(defaultEqSettings())
    expect(parseEqSettings('not json')).toEqual(defaultEqSettings())
    expect(parseEqSettings(JSON.stringify({ gains: [1, 2] }))).toEqual(defaultEqSettings())
    // 越界值逐项钳制：增益到 ±12、预增益到 -12..0
    const parsed = parseEqSettings(JSON.stringify({
      enabled: true, preset: 'rock', gains: Array(10).fill(30), preamp: -30,
    }))
    expect(parsed.enabled).toBe(true)
    expect(parsed.preset).toBe('rock')
    expect(parsed.gains.every((g) => g === EQ_GAIN_LIMIT)).toBe(true)
    expect(parsed.preamp).toBe(EQ_PREAMP_MIN)
    // 未知预设名回退平直
    expect(parseEqSettings(JSON.stringify({ preset: 'unknown', gains: Array(10).fill(0) })).preset)
      .toBe('flat')
  })

  it('TestPreampAllowsBoost', () => {
    // 预增益支持正值提升：+6 原样保留，越界 +20 钳制到上限
    const base = { gains: Array(10).fill(0) }
    expect(parseEqSettings(JSON.stringify({ ...base, preamp: 6 })).preamp).toBe(6)
    expect(parseEqSettings(JSON.stringify({ ...base, preamp: 20 })).preamp).toBe(EQ_PREAMP_MAX)
  })

  it('TestStorageRoundTrip', () => {
    // 写入后读取应得到完全一致的设置
    const settings = { enabled: true, preset: 'bass' as const, gains: presetGains('bass'), preamp: -3 }
    writeEqSettings(settings)
    expect(JSON.parse(localStorage.getItem(EQ_STORAGE_KEY)!)).toEqual(settings)
    expect(readEqSettings()).toEqual(settings)
  })

  it('TestApplyEqSettingsWritesNodes', () => {
    // 启用：各段增益与预增益按设置写入（预增益为 dB 转线性）
    const filters = EQ_BANDS.map(() => ({ gain: { value: 99 } }))
    const preamp = { gain: { value: 99 } }
    const gains = presetGains('rock')
    applyEqSettings(filters, preamp, { enabled: true, preset: 'rock', gains, preamp: -6 })
    expect(filters.map((f) => f.gain.value)).toEqual(gains)
    expect(preamp.gain.value).toBeCloseTo(dbToLinear(-6), 5)
    // 关闭：所有增益归零、预增益回到 1（不改变音色）
    applyEqSettings(filters, preamp, { enabled: false, preset: 'rock', gains, preamp: 0 })
    expect(filters.every((f) => f.gain.value === 0)).toBe(true)
    expect(preamp.gain.value).toBe(1)
  })
})
