// 歌词变更事件：歌词绑定/解绑成功后广播，让播放页与桌面歌词桥接同步刷新。
// 只用于同一渲染进程内；桌面歌词搜索窗在独立窗口，需经主进程 IPC 转发。
type LyricsChangedListener = () => void

// 订阅者集合：通常只有桌面桥接一个，使用 Set 避免重复注册
const listeners = new Set<LyricsChangedListener>()

// 广播歌词已变更；遍历副本，允许回调中取消订阅
export function notifyLyricsChanged(): void {
  for (const listener of [...listeners]) listener()
}

// 订阅歌词变更，返回取消订阅函数
export function subscribeLyricsChanged(listener: LyricsChangedListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
