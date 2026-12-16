// 当前曲目跟随滚动：切歌或列表数据更新后，把标记为当前项的行滚动到可视区。
// 采用最小滚动（block: 'nearest'）：当前项已在视野内时不会移动列表，避免打断用户位置。
import { useEffect } from 'react'
import type { RefObject } from 'react'

/**
 * @param containerRef 列表容器引用，内部按 [data-current-track="true"] 查找当前行
 * @param currentPath  当前播放曲目的虚拟路径；为空表示没有在播放
 * @param revision     列表数据版本（队列引用、条目数量等），用于列表异步加载完成后重新定位
 * @param enabled      是否启用：如队列面板关闭时传 false，避免对隐藏容器做无意义滚动
 */
export function useCurrentTrackScroll(
  containerRef: RefObject<HTMLElement | null>,
  currentPath: string | null,
  revision: unknown,
  enabled = true,
) {
  useEffect(() => {
    if (!enabled || currentPath === null || currentPath === '') return
    const container = containerRef.current
    if (container === null) return
    const row = container.querySelector<HTMLElement>('[data-current-track="true"]')
    // 测试环境（jsdom）没有实现 scrollIntoView，缺失时直接跳过，不影响渲染
    if (row === null || typeof row.scrollIntoView !== 'function') return
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [containerRef, currentPath, revision, enabled])
}
