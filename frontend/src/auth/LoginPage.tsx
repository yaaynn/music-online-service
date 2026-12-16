// 登录页：用户名 + 密码表单；成功后跳转文件页，失败展示后端返回的中文错误消息。
// Electron 桌面端额外提供「服务器设置」折叠面板，可在登录前切换后端地址。
import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { ApiError } from '../api/client'
import { Button } from '../components/Button'
import { ServerSettingsForm } from '../settings/ServerSettingsForm'
import { useAuth } from './AuthContext'

export function LoginPage() {
  const { login } = useAuth()
  const navigate = useNavigate()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  // 待展示的错误消息（来自后端的中文消息）
  const [error, setError] = useState<string | null>(null)
  // 提交中标志：防止重复提交
  const [submitting, setSubmitting] = useState(false)
  // 桌面桥接只在 Electron 内存在；Web 端不显示服务器设置
  const isDesktop = typeof window !== 'undefined' && window.mosDesktop?.isDesktop === true
  // 折叠面板摘要里展示的服务器地址：
  // 桌面端页面来自内置资源的回环地址（127.0.0.1:随机端口），不能当作服务器地址展示，
  // 必须等主进程回填；浏览器里页面来源就是服务器地址
  const [currentServer, setCurrentServer] = useState(
    isDesktop || typeof window === 'undefined' ? '' : window.location.origin,
  )
  useEffect(() => {
    if (!isDesktop) return
    let cancelled = false
    window.mosDesktop?.getServerUrl?.()
      .then((url) => {
        if (!cancelled && typeof url === 'string' && url !== '') setCurrentServer(url)
      })
      .catch(() => {
        // 读取失败时摘要留空，展开面板里仍可手动填写
      })
    return () => { cancelled = true }
  }, [isDesktop])

  // 提交登录：成功后进入文件页；失败展示后端返回的错误消息
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await login(username, password)
      navigate('/files', { replace: true })
    } catch (err) {
      // 接口错误直接展示后端返回的中文消息；其他异常给统一提示
      setError(err instanceof ApiError ? err.message : '登录失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="login-page">
      {/* 登录框与桌面端服务器设置共用同一列布局 */}
      <div className="login-panel">
        <form className="login-card" onSubmit={handleSubmit}>
          <h1 className="login-title">家庭云音乐</h1>
          <div className="form-field">
            <label htmlFor="login-username">用户名</label>
            <input
              id="login-username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
            />
          </div>
          <div className="form-field">
            <label htmlFor="login-password">密码</label>
            <input
              id="login-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
          </div>
          {error !== null && (
            <p className="form-error" role="alert">{error}</p>
          )}
          <Button type="submit" block disabled={submitting}>
            登录
          </Button>
        </form>
        {/* 桌面端：登录前可切换后端地址；保存后主进程重载窗口到新服务器 */}
        {isDesktop && (
          <details className="login-server">
            <summary className="login-server-summary">
              <span>{'服务器设置'}</span>
              {currentServer !== '' && <span className="login-server-current">{currentServer}</span>}
            </summary>
            <ServerSettingsForm compact />
          </details>
        )}
      </div>
    </div>
  )
}
