// 时间格式化共享工具：底部播放条与播放列表抽屉共用同一实现，避免两处格式漂移。
// 秒 → mm:ss（分钟不做小时拆分，如 3600 秒显示 60:00）；
// 非有限值（NaN/Infinity）或负数（时长未知）统一返回占位符 --:--
export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '--:--'
  const total = Math.floor(sec)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  // 分钟与秒都补足两位（如 03:07）
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}
