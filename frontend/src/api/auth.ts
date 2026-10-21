// 认证相关接口封装：登录 / 登出 / 当前用户
import { api, setToken } from './client'

// 登录响应：会话令牌与用户名
interface LoginResult {
  token: string
  username: string
}

// 登录：成功后把令牌存入 sessionStorage，后续请求自动附带 Bearer 头
export async function login(username: string, password: string): Promise<{ token: string; username: string }> {
  const result = await api<LoginResult>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
  setToken(result.token)
  return result
}

// 登出：请求服务端清除 Cookie 会话；无论结果如何都移除本地令牌
export async function logout(): Promise<void> {
  try {
    await api<{ message?: string }>('/api/auth/logout', { method: 'POST' })
  } finally {
    setToken(null)
  }
}

// 当前用户：凭 Bearer 令牌或 Cookie 任一凭证换取用户名
export function me(): Promise<{ username: string }> {
  return api<{ username: string }>('/api/auth/me')
}
