// 播放控制图标：内联 SVG，扁平实心风格。
// 使用 currentColor 继承按钮颜色，不依赖平台 emoji 字体，避免不同系统渲染成彩色或不同字形。
// 底部播放条、全屏播放页与桌面歌词控制条共用同一套图标。
import type { ReactNode } from 'react'

// 所有图标共用的方形 viewBox：24×24 便于按像素尺寸等比缩放
const VIEW_BOX = '0 0 24 24'

interface TransportIconProps {
  // 图标边长（像素）：按不同位置的按钮尺寸传入
  size?: number
}

// 图标外壳：统一尺寸、颜色继承与无障碍隐藏（按钮自身已有 aria-label）
function Icon({ size = 18, children }: TransportIconProps & { children: ReactNode }) {
  return (
    <svg
      className="transport-icon"
      viewBox={VIEW_BOX}
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

// 播放：向右的圆角三角形
export function PlayIcon({ size }: TransportIconProps) {
  return (
    <Icon size={size}>
      <path d="M8 5.5v13c0 .82.9 1.32 1.6.9l10-6.5a1.08 1.08 0 0 0 0-1.8l-10-6.5c-.7-.42-1.6.08-1.6.9Z" />
    </Icon>
  )
}

// 暂停：两条圆角竖条
export function PauseIcon({ size }: TransportIconProps) {
  return (
    <Icon size={size}>
      <rect x="6.5" y="5" width="4" height="14" rx="1" />
      <rect x="13.5" y="5" width="4" height="14" rx="1" />
    </Icon>
  )
}

// 停止：圆角方块
export function StopIcon({ size }: TransportIconProps) {
  return (
    <Icon size={size}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </Icon>
  )
}

// 上一首：左侧竖条 + 向左三角
export function PrevIcon({ size }: TransportIconProps) {
  return (
    <Icon size={size}>
      <rect x="5" y="5" width="2.6" height="14" rx="1" />
      <path d="M19 6.2v11.6c0 .82-.9 1.32-1.6.9l-8.6-5.8a1.08 1.08 0 0 1 0-1.8l8.6-5.8c.7-.42 1.6.08 1.6.9Z" />
    </Icon>
  )
}

// 下一首：向右三角 + 右侧竖条
export function NextIcon({ size }: TransportIconProps) {
  return (
    <Icon size={size}>
      <path d="M5 6.2v11.6c0 .82.9 1.32 1.6.9l8.6-5.8a1.08 1.08 0 0 0 0-1.8L6.6 5.3C5.9 4.88 5 5.38 5 6.2Z" />
      <rect x="16.4" y="5" width="2.6" height="14" rx="1" />
    </Icon>
  )
}
