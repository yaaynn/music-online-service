// 服务器地址表单：设置页与登录页共用。
// 仅在 Electron 桌面壳内渲染可编辑控件，通过 preload 暴露的白名单 IPC
// 读取、测试、保存或恢复后端服务地址；Web 端由页面来源决定，不显示表单。
import { useEffect, useState } from 'react'

// 默认服务器地址：与主进程 main.cjs 的 DEFAULT_SERVER_URL 保持一致
export const DEFAULT_SERVER_URL = 'http://localhost:8080'

// compact：登录页使用紧凑排版，由外层折叠面板控制显隐
export function ServerSettingsForm({ compact = false }: { compact?: boolean }) {
  // 桌面桥接只在 Electron 内存在；Web 端为 undefined
  const api = typeof window !== 'undefined' ? window.mosDesktop : undefined
  const isDesktop = api?.isDesktop === true

  // 输入框草稿：桌面端留空，等主进程回填真实生效地址。
  // 不能用 window.location.origin：桌面端页面来自内置资源的回环地址
  // （http://127.0.0.1:<随机端口>），把它当服务器地址会直接连不上。
  // Web 端没有桌面桥接，页面来源就是服务器地址，才用它
  const [draft, setDraft] = useState(
    typeof window === 'undefined' || isDesktop ? '' : window.location.origin,
  )
  const [busy, setBusy] = useState(false)
  // 测试连接进行中：与保存互不影响，但期间禁用重复测试
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // 回填主进程持有的地址：可能与当前页面来源不同（例如刚从旧地址切换过来）
  useEffect(() => {
    if (!isDesktop) return
    let cancelled = false
    api?.getServerUrl?.()
      .then((url) => {
        if (cancelled || typeof url !== 'string' || url === '') return
        setDraft(url)
      })
      .catch(() => {
        // 读取失败保持默认值，不影响用户手动修改
      })
    return () => { cancelled = true }
  }, [isDesktop, api])

  // 测试连接：只探测输入地址，不保存、不影响当前连接。
  // 无论成功失败都只更新提示，不改变「保存并连接」的可用性
  async function test(): Promise<void> {
    if (!isDesktop || busy || testing) return
    const value = draft.trim()
    if (value === '') {
      setError('请输入服务器地址')
      return
    }
    if (api?.testServerUrl === undefined) {
      setError('当前桌面版本不支持测试连接')
      return
    }
    setTesting(true)
    setError('')
    setNotice('')
    try {
      const result = await api.testServerUrl(value)
      if (result.ok) {
        setNotice(result.message)
      } else {
        setError(result.message)
      }
    } catch {
      setError('测试连接失败，请重试')
    } finally {
      setTesting(false)
    }
  }

  // 保存地址：主进程会归一化并校验，成功后重载主窗口到新地址
  async function save(): Promise<void> {
    if (!isDesktop || busy || testing) return
    const value = draft.trim()
    if (value === '') {
      setError('请输入服务器地址')
      return
    }
    if (api?.setServerUrl === undefined) {
      setError('当前桌面版本不支持修改服务器地址')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await api.setServerUrl(value)
      if (result.ok) {
        // 使用主进程归一化后的地址回填，让用户看到最终生效值
        setDraft(result.url ?? value)
        setNotice('已保存，正在连接新地址…')
      } else {
        setError(result.error ?? '保存失败，请检查地址格式')
      }
    } catch {
      // 主窗口可能在响应返回前就被重载，invoke 随即中断；此时按已提交处理
      setNotice('已保存，正在连接新地址…')
    } finally {
      setBusy(false)
    }
  }

  // 恢复默认地址：与保存同一套主进程校验与重载流程
  async function reset(): Promise<void> {
    if (!isDesktop || busy || testing) return
    if (api?.resetServerUrl === undefined) {
      setError('当前桌面版本不支持修改服务器地址')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await api.resetServerUrl()
      if (result.ok) {
        setDraft(result.url ?? DEFAULT_SERVER_URL)
        setNotice('已恢复默认地址，正在连接…')
      } else {
        setError(result.error ?? '恢复默认地址失败')
      }
    } catch {
      setNotice('已恢复默认地址，正在连接…')
    } finally {
      setBusy(false)
    }
  }

  // Web 端没有桌面桥接：不渲染任何可编辑控件
  if (!isDesktop) return null

  return (
    <div className={compact ? 'server-settings-form is-compact' : 'server-settings-form'}>
      {compact && (
        <p className="settings-server-hint">
          只支持 http/https 纯地址，不能带路径；保存后会自动重连。
        </p>
      )}
      <div className="settings-server-controls">
        <input
          type="text"
          className="settings-server-input"
          aria-label="服务器地址"
          spellCheck={false}
          placeholder={DEFAULT_SERVER_URL}
          value={draft}
          disabled={busy || testing}
          onChange={(event) => {
            setDraft(event.target.value)
            // 输入变化后旧结果已失效，清空提示避免误导
            setError('')
            setNotice('')
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void test()
          }}
        />
        <button
          type="button"
          className="settings-server-button"
          disabled={busy || testing}
          onClick={() => { void test() }}
        >
          {testing ? '测试中…' : '测试连接'}
        </button>
        <button
          type="button"
          className="settings-server-button primary"
          disabled={busy || testing}
          onClick={() => { void save() }}
        >
          保存并连接
        </button>
        <button
          type="button"
          className="settings-server-button"
          disabled={busy || testing}
          onClick={() => { void reset() }}
        >
          恢复默认
        </button>
      </div>
      {error !== '' && <p className="settings-server-error">{error}</p>}
      {notice !== '' && <p className="settings-server-notice">{notice}</p>}
    </div>
  )
}
