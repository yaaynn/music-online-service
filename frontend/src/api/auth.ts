// 认证相关接口封装：登录 / 登出 / 当前用户
// 令牌由后端写入 HttpOnly Cookie，前端不读取、不保存
import { api } from './client'

// 登录响应：访问令牌（供命令行等非浏览器客户端使用）与用户名
interface LoginResult {
  token: string
  username: string
}

// 登录：成功后后端下发访问令牌与刷新令牌 Cookie，后续请求自动携带
export async function login(username: string, password: string): Promise<{ token: string; username: string }> {
  return api<LoginResult>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
}

// 登出：服务端清除两个会话 Cookie；Cookie 由响应头失效，本地无需额外清理
export async function logout(): Promise<void> {
  await api<{ message?: string }>('/api/auth/logout', { method: 'POST' })
}

// 当前用户：凭 Cookie 换取用户名（访问令牌过期时 api() 会自动刷新并重放）
export function me(): Promise<{ username: string }> {
  return api<{ username: string }>('/api/auth/me')
}
