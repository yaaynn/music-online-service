// 统一按钮组件：集中管理主/次/危险三种视觉变体与两档尺寸，
// 避免各页面分别覆写内边距导致同类按钮样式分叉。
import type { ButtonHTMLAttributes } from 'react'

// 视觉变体：primary 主操作，secondary 次要操作，
// danger 破坏性操作，danger-outline 工具栏中的危险操作（描边弱化）
export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'danger-outline'

// 尺寸：md 用于页面与表单，sm 用于工具栏与卡片
export type ButtonSize = 'md' | 'sm'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  // 是否占满父容器宽度（表单提交、弹窗主按钮）
  block?: boolean
}

// 通用按钮：默认 type="button"，需要提交表单时必须显式传 type="submit"，
// 避免按钮放进表单后意外触发表单提交。
export function Button({
  variant = 'primary',
  size = 'md',
  block = false,
  type = 'button',
  className,
  ...rest
}: ButtonProps) {
  // className 只用于调用方的布局类（如靠右、占满一行），视觉样式由变体与尺寸决定
  const classes = [
    'ui-btn',
    `ui-btn--${variant}`,
    `ui-btn--${size}`,
    block ? 'ui-btn--block' : '',
    className ?? '',
  ]
    .filter((name) => name !== '')
    .join(' ')

  return <button {...rest} type={type} className={classes} />
}
