// 全局认证上下文：提供登录态、加载态与登录/登出动作；
// 启动时先刷新令牌再调用 me() 恢复会话，并监听 401 广播事件自动清除登录态
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import { UNAUTHORIZED_EVENT, refreshSession } from '../api/client'
import { login as apiLogin, logout as apiLogout, me } from '../api/auth'

// 常驻页面时的刷新间隔：每日续期一次，使 30 天访问令牌与 60 天刷新令牌都不会过期
const SESSION_REFRESH_INTERVAL = 24 * 60 * 60 * 1000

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
  // 请求纪元：登录/登出动作会自增，使启动 me() 的迟到结果（含其 401 广播）失效
  const epoch = useRef(0)
  // 启动 me() 是否仍在途：在途期间完成登录后，该旧请求迟到的 401 广播必须被忽略
  const initializing = useRef(true)

  // 登录：接口成功（内部已保存令牌）后记录用户名
  const login = useCallback(async (username: string, password: string) => {
    const result = await apiLogin(username, password)
    // 登录成功即推进纪元：此前启动的 me() 无论成功或 401 都不再影响新会话
    epoch.current += 1
    setUser(result.username)
    return result
  }, [])

  // 登出：无论服务端登出结果如何，本地登录态一律清除
  const logout = useCallback(async () => {
    // 登出同样推进纪元，避免在途初始化结果回写登录态
    epoch.current += 1
    try {
      await apiLogout()
    } finally {
      setUser(null)
    }
  }, [])

  useEffect(() => {
    // 标记组件卸载后迟到的响应不再写入状态
    let cancelled = false
    // 记录本次初始化对应的纪元：只有纪元未变时结果才可写入登录态
    const startEpoch = epoch.current
    // 启动恢复会话：先尝试刷新令牌——每次打开应用都轮换并续期双令牌，
    // 只要在 60 天内打开过，登录就不会丢失；无刷新令牌时 refreshSession 返回 false，
    // 随后由 me() 决定登录态（访问令牌仍有效时可继续使用）
    refreshSession()
      .then(() => me())
      .then((data) => {
        if (cancelled) return
        if (epoch.current === startEpoch) setUser(data.username)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        // 迟到 401：仅当纪元未变（期间未登录/登出）才清除登录态
        if (epoch.current === startEpoch) setUser(null)
        setLoading(false)
      })
      .finally(() => {
        // 初始化结束：此后真实的 401 广播应正常清除登录态
        initializing.current = false
      })
    // 收到 401 广播（令牌失效等）→ 清除登录态并结束加载，RequireAuth 据此跳登录页
    const handleUnauthorized = () => {
      // 启动 me() 在用户登录成功后才返回 401：这是旧请求的广播，
      // 忽略它以免把刚建立的会话清掉（初始化的 catch 同样会按纪元忽略）
      if (initializing.current && epoch.current !== startEpoch) return
      setUser(null)
      setLoading(false)
    }
    window.addEventListener(UNAUTHORIZED_EVENT, handleUnauthorized)
    return () => {
      cancelled = true
      window.removeEventListener(UNAUTHORIZED_EVENT, handleUnauthorized)
    }
  }, [])

  // 已登录且页面常驻时：每日续期一次，防止长期不关页面导致刷新令牌过期
  useEffect(() => {
    if (user === null) return
    const timer = setInterval(() => {
      // 定时刷新失败不主动登出：网络抖动不应打断使用，
      // 真正失效会在下一次业务请求 401 时统一处理
      void refreshSession()
    }, SESSION_REFRESH_INTERVAL)
    return () => clearInterval(timer)
  }, [user])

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
