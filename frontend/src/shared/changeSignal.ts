// 通用数据变更信号：让「某一类数据已变化」通知到所有相关页面。
// 三条通道：
// - 本标签页：window 自定义事件（storage 事件不会派发给写入方自身）
// - 其他标签页：写入 localStorage 触发 storage 事件（同源标签页共享）
// - 其他设备：浏览器无推送通道，切回页面（focus / 重新可见）时补一次刷新
// 文件、歌单、收藏三类数据各自持有一个独立信标，互不串扰。
import { useEffect, useRef } from 'react'

// 事件合并窗口：批量操作会连续广播多次，合并为一次刷新（300ms）
const EVENT_DEBOUNCE_MS = 300
// 焦点刷新节流间隔：30 秒内最多补刷一次，避免频繁切窗重复请求
const FOCUS_REFRESH_MS = 30_000

// 订阅选项：refreshOnFocus 关闭跨设备补刷；ignoreLocal 跳过本页广播
export interface ChangeSubscribeOptions {
  refreshOnFocus?: boolean
  ignoreLocal?: boolean
}

// 广播选项：skipLocal 为 true 时只写跨标签页信标，不派发本页事件
export interface ChangeNotifyOptions {
  skipLocal?: boolean
}

// 一类数据的变更信号：notify 由写入方调用，useChanged 由读取方订阅
export interface ChangeSignal {
  notify: (opts?: ChangeNotifyOptions) => void
  useChanged: (handler: () => void, opts?: ChangeSubscribeOptions) => void
}

// 创建一类数据的变更信号：storageKey 为跨标签页信标，eventName 为本页事件名
export function createChangeSignal(storageKey: string, eventName: string): ChangeSignal {
  // 广播数据已变更；调用方应在「有成功项」的操作完成后调用
  function notify(opts?: ChangeNotifyOptions): void {
    try {
      // 写入时间戳：其他标签页凭 storage 事件感知本次变更
      localStorage.setItem(storageKey, String(Date.now()))
    } catch {
      // localStorage 不可用（隐私模式配额受限等）时降级为仅本标签页生效，
      // 不抛出异常影响业务操作本身
    }
    // 调用方已就地刷新本页数据：跳过本页事件，避免重复请求与加载态闪烁；
    // 跨标签页信标已写入，不影响其他标签页刷新
    if (opts?.skipLocal === true) return
    window.dispatchEvent(new Event(eventName))
  }

  // 订阅数据变更：事件触发时调用 handler（通常是重新拉取当前页面数据）。
  // opts.refreshOnFocus 默认 true：切回本页时补一次刷新，覆盖其他设备的修改。
  // opts.ignoreLocal 默认 false：为 true 时跳过本页广播。
  function useChanged(handler: () => void, opts?: ChangeSubscribeOptions): void {
    // 用 ref 保存最新 handler，避免调用方必须 useCallback 包裹才能避免重复订阅
    const handlerRef = useRef(handler)
    handlerRef.current = handler
    // 最近一次刷新时刻：初始化为挂载时刻，避免首帧聚焦与首次加载重复请求
    const lastRefreshRef = useRef(Date.now())
    // 是否在聚焦/页面重新可见时刷新（默认开启，覆盖跨设备场景）
    const refreshOnFocus = opts?.refreshOnFocus ?? true
    // 是否忽略本页广播（默认不忽略）
    const ignoreLocal = opts?.ignoreLocal ?? false

    useEffect(() => {
      // 事件合并定时器：窗口期内的多次触发只执行最后一次
      let timer: ReturnType<typeof setTimeout> | null = null
      const schedule = () => {
        if (timer !== null) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          // 记录刷新时刻，使紧随其后的聚焦补刷被节流跳过
          lastRefreshRef.current = Date.now()
          handlerRef.current()
        }, EVENT_DEBOUNCE_MS)
      }

      // 本标签页广播：当前页面内的操作完成后通知
      const onLocalChange = () => {
        // 本页操作已就地刷新数据，跳过本页广播可避免二次请求与加载态闪烁
        if (ignoreLocal) return
        schedule()
      }

      // 其他标签页广播：key 为 null 表示 localStorage.clear()，一并视为数据变更
      const onStorage = (e: StorageEvent) => {
        if (e.key === null || e.key === storageKey) schedule()
      }

      // 聚焦/可见性恢复：无推送通道时补刷；已有事件刷新排队时并入该次
      const maybeRefreshOnFocus = () => {
        if (!refreshOnFocus) return
        if (timer !== null) return
        const now = Date.now()
        // 30 秒节流：focus 与 visibilitychange 常连续触发，避免发出两次请求
        if (now - lastRefreshRef.current < FOCUS_REFRESH_MS) return
        lastRefreshRef.current = now
        handlerRef.current()
      }

      // 页面重新可见视为一次聚焦（切换标签页/从后台返回）
      const onVisibilityChange = () => {
        if (document.visibilityState === 'visible') maybeRefreshOnFocus()
      }

      window.addEventListener(eventName, onLocalChange)
      window.addEventListener('storage', onStorage)
      window.addEventListener('focus', maybeRefreshOnFocus)
      document.addEventListener('visibilitychange', onVisibilityChange)
      return () => {
        // 卸载时取消排队中的刷新，避免向已卸载页面写状态
        if (timer !== null) clearTimeout(timer)
        window.removeEventListener(eventName, onLocalChange)
        window.removeEventListener('storage', onStorage)
        window.removeEventListener('focus', maybeRefreshOnFocus)
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }, [refreshOnFocus, ignoreLocal])
  }

  return { notify, useChanged }
}
