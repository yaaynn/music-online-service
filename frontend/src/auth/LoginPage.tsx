// 登录页：用户名 + 密码表单；成功后跳转文件页，失败展示后端返回的中文错误消息
import { useState } from 'react'
import type { FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { ApiError } from '../api/client'
import { Button } from '../components/Button'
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
    </div>
  )
}
