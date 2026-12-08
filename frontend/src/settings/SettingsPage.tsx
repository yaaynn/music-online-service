// 应用设置页：展示并修改运行时开关（离线模式、自动加载歌词）与客户端服务器地址。
// 开关立即调用后端保存；服务器地址属于 Electron 本地配置，保存后主窗口会重载。
import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '../api/client'
import { fetchSettings, updateSettings } from '../api/settings'
import type { AppSettings } from '../api/settings'

// 默认服务器地址：与主进程 main.cjs 的 DEFAULT_SERVER_URL 保持一致
const DEFAULT_SERVER_URL = 'http://localhost:8080'

// 单个开关行：标题 + 说明 + 开关控件
function SettingRow(props: {
  title: string
  description: string
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}) {
  const { title, description, checked, disabled, onChange } = props
  return (
    <label className="settings-row">
      <span className="settings-row-text">
        <span className="settings-row-title">{title}</span>
        <span className="settings-row-desc">{description}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        className="settings-switch"
        aria-label={title}
        checked={checked}
        disabled={disabled}
        onChange={(event) => { onChange(event.target.checked) }}
      />
    </label>
  )
}

// 服务器地址设置卡：
// - Electron 内可编辑，保存后写入 userData/settings.json 并重载主窗口；
// - 浏览器中只读展示当前来源，服务地址由部署方式决定，页面无法修改。
function ServerSettingsCard() {
  const api = typeof window !== 'undefined' ? window.mosDesktop : undefined
  const isDesktop = api?.isDesktop === true
  // 当前生效地址：浏览器直接取页面来源；Electron 之后由主进程返回值覆盖
  const [current, setCurrent] = useState(
    typeof window !== 'undefined' ? window.location.origin : DEFAULT_SERVER_URL,
  )
  // 输入框草稿：与生效地址分开，保存失败时保留用户输入
  const [draft, setDraft] = useState(current)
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
        setCurrent(url)
        setDraft(url)
      })
      .catch(() => {
        // 读取失败保持页面来源作为展示值，不影响用户手动修改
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
        setCurrent(result.url ?? value)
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
        setCurrent(result.url ?? DEFAULT_SERVER_URL)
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

  return (
    <section className="settings-card settings-server" aria-label="服务器地址">
      <div className="settings-server-head">
        <span className="settings-row-title">服务器地址</span>
        <span className="settings-row-desc">
          {isDesktop
            ? '客户端只负责显示，音乐与歌词由该地址上的服务提供。只支持 http/https 纯地址，不能带路径；保存后会自动重连。'
            : '服务地址由当前访问地址决定。桌面客户端可在本机设置中修改，浏览器页面无法修改。'}
        </span>
      </div>
      {isDesktop ? (
        <>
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
        </>
      ) : (
        <p className="settings-server-readonly">
          <code>{current}</code>
        </p>
      )}
    </section>
  )
}

export function SettingsPage() {
  // null 表示还在加载；加载完成前不渲染开关，避免闪现默认值
  const [value, setValue] = useState<AppSettings | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  // 「已保存」提示的定时器：卸载时清理，避免对已卸载组件设置状态
  const savedTimer = useRef<number | null>(null)

  useEffect(() => {
    fetchSettings()
      .then(setValue)
      .catch((err) => { setError(errorMessage(err)) })
  }, [])

  useEffect(() => () => {
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
  }, [])

  // 保存单个开关：先乐观更新界面，失败时回滚
  async function toggle(patch: Partial<AppSettings>): Promise<void> {
    if (value === null || saving) return
    const previous = value
    const next = { ...value, ...patch }
    setValue(next)
    setSaving(true)
    setError('')
    try {
      const persisted = await updateSettings(next)
      setValue(persisted)
      setSaved(true)
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current)
      savedTimer.current = window.setTimeout(() => { setSaved(false) }, 1500)
    } catch (err) {
      setValue(previous)
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-page">
      <header className="settings-header">
        <h1>设置</h1>
        <p>歌词相关开关保存在服务端，修改后立即生效；服务器地址保存在当前客户端。</p>
      </header>
      {error !== '' && <p className="library-error">{error}</p>}
      <ServerSettingsCard />
      {value === null ? (
        <p className="settings-status">加载中…</p>
      ) : (
        <div className="settings-card">
          <SettingRow
            title="离线模式"
            description="开启后只访问本地服务与本地文件，不再请求任何在线歌词源；歌词搜索、翻译与自动加载都只使用本地结果。"
            checked={value.offlineMode}
            disabled={saving}
            onChange={(checked) => { void toggle({ offlineMode: checked }) }}
          />
          <SettingRow
            title="自动加载歌词"
            description="播放没有歌词的歌曲时，自动搜索并绑定第一条可用歌词；离线模式下只尝试本地来源。"
            checked={value.autoLoadLyrics}
            disabled={saving}
            onChange={(checked) => { void toggle({ autoLoadLyrics: checked }) }}
          />
        </div>
      )}
      {saved && <p className="settings-status">已保存</p>}
    </div>
  )
}
