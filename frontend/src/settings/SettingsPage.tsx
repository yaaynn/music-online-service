// 应用设置页：展示并修改运行时开关（离线模式、自动加载歌词）与客户端服务器地址。
// 开关立即调用后端保存；服务器地址属于 Electron 本地配置，保存后主窗口会重载。
import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '../api/client'
import { fetchSettings, updateSettings } from '../api/settings'
import type { AppSettings } from '../api/settings'
import type { TrustedCertificate } from '../player/desktop'
import { readAutoSkipUnplayable, writeAutoSkipUnplayable } from '../player/state'
import { ServerSettingsForm } from './ServerSettingsForm'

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
// - Electron 内渲染可编辑表单，保存后写入 userData/settings.json 并重载主窗口；
// - 浏览器中只读展示当前来源，服务地址由部署方式决定，页面无法修改。
function ServerSettingsCard() {
  const isDesktop = typeof window !== 'undefined' && window.mosDesktop?.isDesktop === true
  // 浏览器直接取页面来源；测试与桌面端渲染均可用
  const current = typeof window !== 'undefined' ? window.location.origin : ''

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
        <ServerSettingsForm />
      ) : (
        <p className="settings-server-readonly">
          <code>{current}</code>
        </p>
      )}
    </section>
  )
}

// 已信任证书卡：展示应用内按指纹信任的服务器证书，并允许撤销。
// 这些记录只影响当前客户端，不会修改系统钥匙串。
function TrustedCertificatesCard() {
  const api = typeof window !== 'undefined' ? window.mosDesktop : undefined
  const isDesktop = api?.isDesktop === true
  const [items, setItems] = useState<TrustedCertificate[] | null>(null)
  const [error, setError] = useState('')
  // 正在撤销的 origin：只禁用对应按钮，避免重复点击
  const [revoking, setRevoking] = useState('')

  useEffect(() => {
    if (!isDesktop) return
    // 旧版 preload 没有该能力时按空列表处理
    if (api?.listTrustedCertificates === undefined) {
      setItems([])
      return
    }
    let cancelled = false
    api.listTrustedCertificates()
      .then((list) => {
        if (!cancelled) setItems(Array.isArray(list) ? list : [])
      })
      .catch(() => {
        if (!cancelled) {
          setError('读取已信任证书失败')
          setItems([])
        }
      })
    return () => { cancelled = true }
  }, [isDesktop, api])

  // 撤销某个地址的信任：成功后从列表移除，下次连接会重新确认证书
  async function revoke(origin: string): Promise<void> {
    if (api?.revokeTrustedCertificate === undefined || revoking !== '') return
    setRevoking(origin)
    setError('')
    try {
      const result = await api.revokeTrustedCertificate(origin)
      if (!result.ok) {
        setError(result.error ?? '撤销证书信任失败')
        return
      }
      setItems((prev) => prev?.filter((item) => item.origin !== origin) ?? [])
    } catch {
      setError('撤销证书信任失败，请重试')
    } finally {
      setRevoking('')
    }
  }

  // 浏览器端没有本地证书信任，不展示该卡片
  if (!isDesktop) return null

  return (
    <section className="settings-card trusted-cert-card" aria-label="服务器证书">
      <div className="settings-server-head">
        <span className="settings-row-title">服务器证书</span>
        <span className="settings-row-desc">
          仅对当前客户端生效。信任记录按服务器地址与 SHA-256 指纹固定；服务器换证书后需要重新确认。
        </span>
      </div>
      {error !== '' && <p className="settings-server-error">{error}</p>}
      {items === null ? (
        <p className="settings-status">加载中…</p>
      ) : items.length === 0 ? (
        <p className="settings-server-readonly">尚未信任任何自定义证书。</p>
      ) : (
        <ul className="trusted-cert-list">
          {items.map((item) => (
            <li className="trusted-cert-item" key={item.origin}>
              <div className="trusted-cert-main">
                <code className="trusted-cert-origin">{item.origin}</code>
                <span className="trusted-cert-meta">
                  {item.subject === '' ? '未知主体' : item.subject}
                  {item.expiresAt > 0 ? ` · 有效期至 ${new Date(item.expiresAt * 1000).toLocaleDateString()}` : ''}
                </span>
                <code className="trusted-cert-fingerprint">{item.fingerprint}</code>
              </div>
              <button
                type="button"
                className="settings-server-button"
                disabled={revoking !== ''}
                onClick={() => { void revoke(item.origin) }}
              >
                {revoking === item.origin ? '撤销中…' : '撤销'}
              </button>
            </li>
          ))}
        </ul>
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
  // 无法播放时自动切换下一首：客户端本地偏好，默认关闭
  const [autoSkip, setAutoSkip] = useState(readAutoSkipUnplayable)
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
        <p>离线模式与自动加载歌词保存在服务端；自动跳过与服务器地址保存在当前客户端。</p>
      </header>
      {error !== '' && <p className="library-error">{error}</p>}
      <ServerSettingsCard />
      <TrustedCertificatesCard />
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
          <SettingRow
            title="无法播放时自动切换下一首"
            description="播放失败（格式不支持或文件缺失）时自动跳过当前曲目；全部失败时停止播放并提示。默认关闭，开启后不再逐条弹出错误提示。"
            checked={autoSkip}
            disabled={false}
            onChange={(checked) => {
              setAutoSkip(checked)
              writeAutoSkipUnplayable(checked)
            }}
          />
        </div>
      )}
      {saved && <p className="settings-status">已保存</p>}
    </div>
  )
}
