// 通用按钮组件测试：覆盖默认值、变体/尺寸/整宽组合、className 透传与禁用行为
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Button } from './Button'

describe('Button 通用按钮', () => {
  it('TestDefaultsToTypeButtonAndPrimaryMd', () => {
    render(<Button>确定</Button>)
    const button = screen.getByRole('button', { name: '确定' })
    // 默认不提交表单，避免放进 form 后误触发
    expect(button).toHaveAttribute('type', 'button')
    expect(button.className).toContain('ui-btn--primary')
    expect(button.className).toContain('ui-btn--md')
    expect(button.className).not.toContain('ui-btn--block')
  })

  it('TestVariantSizeBlockAndClassName', () => {
    render(
      <Button variant="danger" size="sm" block className="layout-class">
        删除
      </Button>,
    )
    const button = screen.getByRole('button', { name: '删除' })
    expect(button.className).toContain('ui-btn--danger')
    expect(button.className).toContain('ui-btn--sm')
    expect(button.className).toContain('ui-btn--block')
    // 调用方的布局类必须保留
    expect(button.className).toContain('layout-class')
  })

  it('TestSubmitClickAndDisabled', async () => {
    const onClick = vi.fn()
    const user = userEvent.setup()
    const { rerender } = render(
      <Button type="submit" onClick={onClick}>提交</Button>,
    )
    await user.click(screen.getByRole('button', { name: '提交' }))
    expect(onClick).toHaveBeenCalledTimes(1)

    // 禁用后点击不再触发回调
    rerender(<Button type="submit" disabled onClick={onClick}>提交</Button>)
    await user.click(screen.getByRole('button', { name: '提交' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
