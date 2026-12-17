// 本地键值存储统一入口：桌面端经 preload 写入 userData 文件（回环端口每次启动随机，
// localStorage 按源隔离无法跨启动保留），浏览器端回退到 localStorage。
// 接口保持同步读取，兼容现有调用方式；存储不可用时静默降级，不影响播放与界面。
import type { MosDesktopApi } from '../player/desktop'

// 桥接对象类型：旧版 preload 可能没有 localState 字段
type LocalStateBridge = NonNullable<MosDesktopApi['localState']>

// 取桌面端本地状态桥接；浏览器环境或旧版 preload 返回 undefined
function bridge(): LocalStateBridge | undefined {
  return window.mosDesktop?.localState
}

// 读取字符串值：无记录或环境不可用时返回 null
export function getLocalItem(key: string): string | null {
  const store = bridge()
  if (store !== undefined) return store.get(key)
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

// 写入字符串值：存储不可用时静默忽略
export function setLocalItem(key: string, value: string): void {
  const store = bridge()
  if (store !== undefined) {
    store.set(key, value)
    return
  }
  try {
    localStorage.setItem(key, value)
  } catch {
    // 隐私模式/配额满：本次不持久化，但会话内仍生效
  }
}

// 删除某个键：存储不可用时静默忽略
export function removeLocalItem(key: string): void {
  const store = bridge()
  if (store !== undefined) {
    store.remove(key)
    return
  }
  try {
    localStorage.removeItem(key)
  } catch {
    // 忽略存储异常
  }
}
