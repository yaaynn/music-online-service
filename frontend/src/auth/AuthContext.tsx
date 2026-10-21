// 全局认证上下文：提供登录态、加载态与登录/登出动作；
// 启动时调用 me() 恢复会话，并监听 401 广播事件自动清除登录态
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import { UNAUTHORIZED_EVENT } from '../api/client'
import { login as apiLogin, logout as apiLogout, me } from '../api/auth'

// 上下文值形状：user 为当前用户名（null 表示未登录），loading 表示会话恢复中
interface AuthContextValue {
  user: string | null
  loading: boolean
  login: typeof apiLogin
  logout: typeof apiLogout
}

const AuthContext = createContext<AuthContextValue | null>(null)

// 认证 Provider：包住整棵路由树，向下提供认证状态与动作
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  // 登录：接口成功（内部已保存令牌）后记录用户名
  const login = useCallback(async (username: string, password: string) => {
    const result = await apiLogin(username, password)
    setUser(result.username)
    return result
  }, [])

  // 登出：无论服务端登出结果如何，本地登录态一律清除
  const logout = useCallback(async () => {
    try {
      await apiLogout()
    } finally {
      setUser(null)
    }
  }, [])

  useEffect(() => {
    // 标记组件卸载后迟到的响应不再写入状态
    let cancelled = false
    // 启动恢复会话：me() 凭 sessionStorage 令牌或 Cookie 任一凭证成功即可
    me()
      .then((data) => {
        if (cancelled) return
        setUser(data.username)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setUser(null)
        setLoading(false)
      })
    // 收到 401 广播（令牌失效等）→ 清除登录态并结束加载，RequireAuth 据此跳登录页
    const handleUnauthorized = () => {
      setUser(null)
      setLoading(false)
    }
    window.addEventListener(UNAUTHORIZED_EVENT, handleUnauthorized)
    return () => {
      cancelled = true
      window.removeEventListener(UNAUTHORIZED_EVENT, handleUnauthorized)
    }
  }, [])

  // 上下文值随登录态变化重建
  const value = useMemo<AuthContextValue>(
    () => ({ user, loading, login, logout }),
    [user, loading, login, logout],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

// 读取认证上下文；必须在 AuthProvider 内使用
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) {
    throw new Error('useAuth 必须在 AuthProvider 内使用')
  }
  return ctx
}

// 路由守卫：加载中显示提示；未登录重定向登录页；已登录渲染受保护内容
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  if (loading) {
    return <div className="auth-loading">加载中…</div>
  }
  if (!user) {
    return <Navigate to="/login" replace />
  }
  return <>{children}</>
}
