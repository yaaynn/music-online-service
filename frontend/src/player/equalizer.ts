// 均衡器纯逻辑：频段与预设定义、增益钳制、本机持久化、Web Audio 图构建与应用。
// 与 React 解耦，便于在无浏览器音频能力的单测环境中验证数值逻辑。

// 10 段中心频率（Hz）：31Hz ~ 16kHz，接近一倍频程分布
export const EQ_BANDS = [
  { freq: 31, label: '31' },
  { freq: 62, label: '62' },
  { freq: 125, label: '125' },
  { freq: 250, label: '250' },
  { freq: 500, label: '500' },
  { freq: 1000, label: '1k' },
  { freq: 2000, label: '2k' },
  { freq: 4000, label: '4k' },
  { freq: 8000, label: '8k' },
  { freq: 16000, label: '16k' },
] as const

// 每段允许的提升/衰减上限（dB）
export const EQ_GAIN_LIMIT = 12
// 预增益范围（dB）：负数整体衰减、正数整体提升，正值过大可能削波
export const EQ_PREAMP_MIN = -12
export const EQ_PREAMP_MAX = 12
// 滤波器 Q 值：10 段分布下取略大于 1 的平滑值
const FILTER_Q = 1.1

// 预设标识：custom 表示用户手动改过增益，只用于回显，不在下拉列表中提供
export type EqPresetId =
  | 'flat' | 'pop' | 'rock' | 'classical' | 'jazz' | 'bass' | 'vocal'
  | 'electronic' | 'hiphop' | 'folk' | 'metal' | 'night' | 'custom'

export interface EqPreset {
  id: EqPresetId
  label: string
  // 各段增益（dB），顺序与 EQ_BANDS 一致
  gains: readonly number[]
}

// 内置预设：增益值均在 ±EQ_GAIN_LIMIT 范围内
export const EQ_PRESETS: readonly EqPreset[] = [
  { id: 'flat', label: '平直', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { id: 'pop', label: '流行', gains: [-1, 0, 1, 2, 3, 2, 1, 0, -1, -2] },
  { id: 'rock', label: '摇滚', gains: [4, 3, 1, -1, -2, -1, 1, 3, 4, 4] },
  { id: 'classical', label: '古典', gains: [3, 2, 1, 0, -1, -1, 0, 2, 3, 4] },
  { id: 'jazz', label: '爵士', gains: [3, 2, 1, 2, -1, -1, 0, 1, 2, 3] },
  { id: 'bass', label: '低音增强', gains: [6, 5, 4, 2, 1, 0, 0, 0, 0, 0] },
  { id: 'vocal', label: '人声', gains: [-3, -2, 0, 2, 4, 4, 3, 1, 0, -1] },
  { id: 'electronic', label: '电子', gains: [5, 4, 1, 0, -2, 2, 1, 1, 4, 5] },
  { id: 'hiphop', label: '嘻哈', gains: [5, 4, 2, 1, -1, -1, 1, 2, 3, 2] },
  { id: 'folk', label: '民谣', gains: [2, 1, 0, 1, 3, 3, 2, 0, 1, 1] },
  { id: 'metal', label: '重金属', gains: [5, 4, 2, 0, -2, -1, 2, 4, 5, 4] },
  { id: 'night', label: '夜间', gains: [-2, -1, 0, 1, 2, 2, 1, 0, -1, -2] },
]

// 均衡器设置：enabled 控制是否生效；preset 仅用于回显当前来源
export interface EqSettings {
  enabled: boolean
  preset: EqPresetId
  gains: number[]
  // 预增益（dB），范围 [EQ_PREAMP_MIN, EQ_PREAMP_MAX]
  preamp: number
}

// 本机存储键：均衡器属于设备本地设置，不随账号跨端同步
export const EQ_STORAGE_KEY = 'music-online-eq'

// 默认设置：关闭、平直、无预增益
export function defaultEqSettings(): EqSettings {
  return {
    enabled: false,
    preset: 'flat',
    gains: EQ_BANDS.map(() => 0),
    preamp: 0,
  }
}

// 把任意数值钳制到 [-limit, limit]，非法值按 0 处理
export function clampGain(value: number, limit = EQ_GAIN_LIMIT): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(limit, Math.max(-limit, Math.round(value)))
}

// 按预设标识取增益表：custom 视为全 0（调用方不应把 custom 传给这里做选择）
export function presetGains(id: EqPresetId): number[] {
  const preset = EQ_PRESETS.find((p) => p.id === id)
  return EQ_BANDS.map((_, i) => clampGain(preset?.gains[i] ?? 0))
}

// 判断标识是否为内置预设（不含 custom）
export function isBuiltinPreset(id: string): id is EqPresetId {
  return EQ_PRESETS.some((p) => p.id === id)
}

// 解析存储的 JSON：结构不合法时整体回退默认值，字段越界时逐项钳制
export function parseEqSettings(raw: string | null): EqSettings {
  if (raw === null) return defaultEqSettings()
  let data: unknown
  try {
    data = JSON.parse(raw) as unknown
  } catch {
    return defaultEqSettings()
  }
  if (typeof data !== 'object' || data === null) return defaultEqSettings()
  const record = data as Record<string, unknown>
  const gains = Array.isArray(record.gains) ? record.gains : null
  // 增益数组必须是数字且长度与频段数一致，否则视为损坏
  if (gains === null || gains.length !== EQ_BANDS.length
    || !gains.every((g) => typeof g === 'number' && Number.isFinite(g))) {
    return defaultEqSettings()
  }
  const preset = typeof record.preset === 'string'
    && (isBuiltinPreset(record.preset) || record.preset === 'custom')
    ? record.preset
    : 'flat'
  const preampRaw = typeof record.preamp === 'number' && Number.isFinite(record.preamp)
    ? record.preamp
    : 0
  return {
    enabled: record.enabled === true,
    preset,
    gains: gains.map((g) => clampGain(g as number)),
    preamp: Math.min(EQ_PREAMP_MAX, Math.max(EQ_PREAMP_MIN, Math.round(preampRaw))),
  }
}

// 读取本机设置：无存储或环境不支持 localStorage 时返回默认值
export function readEqSettings(): EqSettings {
  try {
    return parseEqSettings(localStorage.getItem(EQ_STORAGE_KEY))
  } catch {
    return defaultEqSettings()
  }
}

// 写回本机设置：存储不可用时静默忽略（不影响播放）
export function writeEqSettings(settings: EqSettings): void {
  try {
    localStorage.setItem(EQ_STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // 隐私模式/配额满：设置不持久化，但本次会话内仍生效
  }
}

// 实际生效的增益：关闭均衡器时全部归零（旁路），不拆卸音频节点
export function effectiveGains(settings: EqSettings): number[] {
  if (!settings.enabled) return EQ_BANDS.map(() => 0)
  return settings.gains.map((g) => clampGain(g))
}

// dB 转线性增益：预增益用 pow(10, db/20)
export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20)
}

// 可被填充的可变增益目标：既接受 Web Audio 节点，也便于单测传轻量桩对象
export interface GainTarget {
  gain: { value: number }
}

// 把设置写入滤波器与预增益节点：关闭时写 0（旁路）
export function applyEqSettings(
  filters: GainTarget[],
  preamp: GainTarget,
  settings: EqSettings,
): void {
  const gains = effectiveGains(settings)
  filters.forEach((filter, i) => {
    filter.gain.value = gains[i] ?? 0
  })
  preamp.gain.value = dbToLinear(settings.preamp)
}

// 构建完成的音频图：source 只创建一次，之后复用
export interface EqGraph {
  context: AudioContext
  source: MediaElementAudioSourceNode
  filters: BiquadFilterNode[]
  preamp: GainNode
}

// 当前环境是否具备 Web Audio（极旧浏览器/测试环境可能没有）
export function isWebAudioSupported(): boolean {
  return typeof AudioContext !== 'undefined'
}

// 构建音频图：源 → 10 段峰值滤波（串联）→ 预增益 → 输出。
// 参数为 HTMLMediaElement，音乐 <audio> 与视频 <video> 共用同一套构建逻辑。
// 调用方负责保证同一元素只调用一次（MediaElementSource 只能创建一次）。
export function createEqGraph(media: HTMLMediaElement, context?: AudioContext): EqGraph {
  const ctx = context ?? new AudioContext()
  const source = ctx.createMediaElementSource(media)
  const filters = EQ_BANDS.map((band) => {
    const filter = ctx.createBiquadFilter()
    filter.type = 'peaking'
    filter.frequency.value = band.freq
    filter.Q.value = FILTER_Q
    filter.gain.value = 0
    return filter
  })
  const preamp = ctx.createGain()
  preamp.gain.value = 1
  // 串联各段滤波器后再接预增益，最后输出到扬声器
  let node: AudioNode = source
  for (const filter of filters) {
    node.connect(filter)
    node = filter
  }
  node.connect(preamp)
  preamp.connect(ctx.destination)
  return { context: ctx, source, filters, preamp }
}
