// 歌单数据变更广播：任一组件完成加曲/新建后，通知已打开的歌单页面重新拉取。
// 用 window 自定义事件实现，避免为「刷新计数」这一处需求引入额外的全局 Context。
import { useEffect, useRef } from 'react'

// 事件名：歌单条目或计数发生变化的操作成功后广播
const PLAYLISTS_CHANGED_EVENT = 'playlists-changed'

// 广播歌单数据已变更；监听方应重新拉取歌单列表/详情
export function notifyPlaylistsChanged(): void {
  window.dispatchEvent(new Event(PLAYLISTS_CHANGED_EVENT))
}

// 订阅歌单变更事件：事件触发时调用 handler（通常是重新拉取当前页面数据）。
// 用 ref 保存最新 handler，避免调用方必须用 useCallback 包裹才能避免重复订阅。
export function usePlaylistsChanged(handler: () => void): void {
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    // 事件本身不携带数据，监听方按自己的路由/ID 重新请求即可
    const listener = () => { handlerRef.current() }
    window.addEventListener(PLAYLISTS_CHANGED_EVENT, listener)
    return () => {
      window.removeEventListener(PLAYLISTS_CHANGED_EVENT, listener)
    }
  }, [])
}
