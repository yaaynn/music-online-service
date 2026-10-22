// 测试全局 setup：加载 jest-dom 断言扩展、启动 MSW 拦截层、补齐 jsdom 缺失的浏览器 API
import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'
import { server } from './msw-handlers'

// 启动 MSW：拦截测试中的所有网络请求，未匹配到 handler 的请求直接报错，
// 避免用例静默打到真实网络造成不可复现的结果
// （MSW 3 将原 onUnhandledRequest 选项更名为 onUnhandledFrame，语义不变）
server.listen({ onUnhandledFrame: 'error' })

// 每个用例结束后：卸载已渲染组件、恢复默认 handlers、清理会话/本地存储避免用例间串扰
// （localStorage 会保存播放器队列等持久化状态，不清理会让上一个用例的状态泄漏到下一个）
// （Vitest 未开启 globals 时 RTL 的自动 cleanup 不生效，须显式调用）
afterEach(() => {
  cleanup()
  server.resetHandlers()
  sessionStorage.clear()
  localStorage.clear()
})

// jsdom 未实现 HTMLMediaElement 的播放控制，补空桩供后续播放器相关测试使用
HTMLMediaElement.prototype.play = () => Promise.resolve()
HTMLMediaElement.prototype.pause = () => {}
HTMLMediaElement.prototype.load = () => {}
