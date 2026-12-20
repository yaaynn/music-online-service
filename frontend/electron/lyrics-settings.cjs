// 桌面歌词外观设置：集中定义默认值、合法枚举与归一化规则。
// 歌词窗（应用设置）与设置窗口（读写设置）共用这一份实现，
// 避免两处校验口径不一致导致「界面显示 A、实际渲染 B」。
const { loadSettings, updateSettings } = require('./settings.cjs')

// 字号区间：设置页滑杆/手动输入与歌词窗字号变量共用同一范围
const MIN_FONT_SIZE = 12
const MAX_FONT_SIZE = 200
const DEFAULT_FONT_SIZE = 24

// 各枚举字段的合法值：非法值一律回退默认，避免脏数据把样式写成异常状态
const FONT_FAMILIES = ['system', 'pingfang', 'songti', 'kaiti']
const FONT_WEIGHTS = ['normal', 'bold']
const COLORS = ['white', 'yellow', 'pink', 'cyan']
const ALIGNS = ['left', 'center', 'right']
const ORIENTATIONS = ['horizontal', 'vertical']

// 默认设置：与改造前的歌词窗表现保持一致
// （标题/翻译/下一行/时间全显示、居中、白色、加粗、不透明、水平、置顶）
const DEFAULT_SETTINGS = {
  fontSize: DEFAULT_FONT_SIZE,
  fontFamily: 'system',
  fontWeight: 'bold',
  color: 'white',
  align: 'center',
  opacity: 1,
  showTitle: true,
  showTranslation: true,
  showNext: true,
  showTime: true,
  alwaysOnTop: true,
  orientation: 'horizontal',
}

// 读取 lyrics 原始对象：缺失或类型非法时返回空对象。
// 该对象还包含窗口几何（width/height/x/y/layouts）与穿透状态，设置模块只认领自己的字段
function readRawLyrics() {
  const stored = loadSettings().lyrics
  return typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? stored : {}
}

// 枚举归一化：只接受白名单内的值，其余回退默认
function pickEnum(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback
}

// 字号归一化：非数字回退默认，越界收敛到区间并取整
function normalizeFontSize(value) {
  if (!Number.isFinite(value)) return DEFAULT_FONT_SIZE
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(value)))
}

// 透明度归一化：0.4~1，非法值回退 1；保留两位小数便于滑杆步进
function normalizeOpacity(value) {
  if (!Number.isFinite(value)) return 1
  return Math.min(1, Math.max(0.4, Math.round(value * 100) / 100))
}

// 布尔归一化：只接受真正的 boolean，避免字符串 "false" 被当成真值
function normalizeBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

// 归一化整份设置：入参可以是磁盘内容、IPC 补丁或两者合并结果
function normalizeSettings(raw) {
  const source = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}
  return {
    fontSize: normalizeFontSize(source.fontSize),
    fontFamily: pickEnum(source.fontFamily, FONT_FAMILIES, DEFAULT_SETTINGS.fontFamily),
    fontWeight: pickEnum(source.fontWeight, FONT_WEIGHTS, DEFAULT_SETTINGS.fontWeight),
    color: pickEnum(source.color, COLORS, DEFAULT_SETTINGS.color),
    align: pickEnum(source.align, ALIGNS, DEFAULT_SETTINGS.align),
    opacity: normalizeOpacity(source.opacity),
    showTitle: normalizeBoolean(source.showTitle, DEFAULT_SETTINGS.showTitle),
    showTranslation: normalizeBoolean(source.showTranslation, DEFAULT_SETTINGS.showTranslation),
    showNext: normalizeBoolean(source.showNext, DEFAULT_SETTINGS.showNext),
    showTime: normalizeBoolean(source.showTime, DEFAULT_SETTINGS.showTime),
    alwaysOnTop: normalizeBoolean(source.alwaysOnTop, DEFAULT_SETTINGS.alwaysOnTop),
    orientation: pickEnum(source.orientation, ORIENTATIONS, DEFAULT_SETTINGS.orientation),
  }
}

// 读取并归一化当前设置：磁盘缺失或损坏时返回默认值
function readLyricsSettings() {
  return normalizeSettings(readRawLyrics())
}

// 更新设置：只覆盖设置相关字段，保留 width/height/x/y/layouts/clickThrough 等窗口状态；
// 返回归一化后的完整设置，供 IPC 调用方回填界面
function updateLyricsSettings(patch) {
  const raw = readRawLyrics()
  const merged = typeof patch === 'object' && patch !== null && !Array.isArray(patch)
    ? { ...raw, ...patch }
    : raw
  const next = normalizeSettings(merged)
  // 浅合并写盘：next 只包含设置字段，不会抹掉窗口几何与穿透状态
  updateSettings({ lyrics: { ...raw, ...next } })
  return next
}

module.exports = {
  MIN_FONT_SIZE,
  MAX_FONT_SIZE,
  DEFAULT_FONT_SIZE,
  FONT_FAMILIES,
  FONT_WEIGHTS,
  COLORS,
  ALIGNS,
  ORIENTATIONS,
  DEFAULT_SETTINGS,
  readRawLyrics,
  readLyricsSettings,
  updateLyricsSettings,
  normalizeSettings,
}
