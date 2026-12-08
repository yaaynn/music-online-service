// 播放模式图标：内联 SVG 线性图标，使用 currentColor 继承按钮颜色。
// 与播放控制图标一样不依赖 emoji 字体，保证各平台显示一致。
import type { ReactNode } from 'react'

// 所有模式图标共用的方形 viewBox
const VIEW_BOX = '0 0 24 24'

interface ModeIconProps {
  // 图标边长（像素）
  size?: number
}

// 线性图标外壳：统一描边宽度、圆角端点与无障碍隐藏（按钮自身已有 aria-label）
function Icon({ size = 18, children }: ModeIconProps & { children: ReactNode }) {
  return (
    <svg
      className="mode-icon"
      viewBox={VIEW_BOX}
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

// 顺序播放：三条横线表示按队列顺序播放，最后一条稍短以暗示队列
export function OrderedIcon({ size }: ModeIconProps) {
  return (
    <Icon size={size}>
      <path d="M4 6h16M4 12h16M4 18h10" />
    </Icon>
  )
}

// 列表循环：上下两条弧线与箭头首尾相接，表示整队循环
export function LoopIcon({ size }: ModeIconProps) {
  return (
    <Icon size={size}>
      <path d="M4 9V8a3 3 0 0 1 3-3h12" />
      <path d="M16 2l3 3-3 3" />
      <path d="M20 15v1a3 3 0 0 1-3 3H5" />
      <path d="M8 16l-3 3 3 3" />
    </Icon>
  )
}

// 单曲循环：环形箭头中间加数字 1，表示当前曲循环播放
export function SingleLoopIcon({ size }: ModeIconProps) {
  return (
    <Icon size={size}>
      <path d="M4 9V8a3 3 0 0 1 3-3h12" />
      <path d="M16 2l3 3-3 3" />
      <path d="M20 15v1a3 3 0 0 1-3 3H5" />
      <path d="M8 16l-3 3 3 3" />
      <path d="M11.5 10.2l1.7-1.2V15" />
    </Icon>
  )
}

// 随机播放：两条交叉的箭头，表示打乱队列顺序
export function ShuffleIcon({ size }: ModeIconProps) {
  return (
    <Icon size={size}>
      <path d="M3 6h3c5 0 7 12 12 12h3" />
      <path d="M18 15l3 3-3 3" />
      <path d="M3 18h3c1.9 0 3.4-1.7 4.8-3.9" />
      <path d="M13.2 9.9C14.6 7.7 16.1 6 18 6h3" />
      <path d="M18 3l3 3-3 3" />
    </Icon>
  )
}
