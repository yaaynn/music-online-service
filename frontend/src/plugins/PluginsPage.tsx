// 插件列表页：展示已安装插件，支持启停、配置、查看日志与运行动作。
// 带自定义页面的插件可从卡片进入沙箱页面（PluginPage）。
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { errorMessage } from '../api/client'
import {
  fetchPluginLogs,
  fetchPlugins,
  savePluginConfig,
  setPluginEnabled,
} from '../api/plugins'
import type { PluginConfigField, PluginInfo, PluginLog } from '../api/plugins'
import { Button } from '../components/Button'
import { PluginActionRunner } from './PluginActionRunner'

// 权限的中文说明
function permissionLabel(permission: string): string {
  switch (permission) {
    case 'http':
      return '网络下载'
    case 'import':
      return '导入文件'
    default:
      return permission
  }
}

// 把配置值转换为表单草稿：布尔保持布尔，其余统一转字符串
function draftFrom(plugin: PluginInfo): Record<string, string | boolean> {
  const draft: Record<string, string | boolean> = {}
  for (const field of plugin.config) {
    const value = field.value ?? field.default
    draft[field.key] = field.type === 'bool' ? Boolean(value) : String(value ?? '')
  }
  return draft
}

// 单个配置项的输入控件
function ConfigInput(props: {
  field: PluginConfigField
  value: string | boolean
  disabled: boolean
  onChange: (value: string | boolean) => void
}) {
  const { field, value, disabled, onChange } = props
  if (field.type === 'bool') {
    return (
      <input
        type="checkbox"
        role="switch"
        className="settings-switch"
        aria-label={field.label}
        checked={Boolean(value)}
        disabled={disabled}
        onChange={(event) => { onChange(event.target.checked) }}
      />
    )
  }
  return (
    <input
      className="plugin-config-input"
      type={field.type === 'number' ? 'number' : 'text'}
      aria-label={field.label}
      value={String(value)}
      disabled={disabled}
      onChange={(event) => { onChange(event.target.value) }}
    />
  )
}

// 单个插件卡片：配置草稿、日志与启停状态都收敛在卡片内部
function PluginCard(props: { plugin: PluginInfo; onUpdated: (info: PluginInfo) => void }) {
  const { plugin, onUpdated } = props
  const [draft, setDraft] = useState<Record<string, string | boolean>>(() => draftFrom(plugin))
  const [saving, setSaving] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [showLogs, setShowLogs] = useState(false)
  const [logs, setLogs] = useState<PluginLog[]>([])
  const [logsLoading, setLogsLoading] = useState(false)
  const [logsError, setLogsError] = useState('')

  // 插件信息刷新后同步配置草稿，避免展示旧值
  useEffect(() => {
    setDraft(draftFrom(plugin))
  }, [plugin])

  // 启用/停用：成功后用后端返回的信息替换卡片数据
  async function toggle(next: boolean): Promise<void> {
    if (toggling) return
    setToggling(true)
    setError('')
    try {
      onUpdated(await setPluginEnabled(plugin.id, next))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setToggling(false)
    }
  }

  // 保存配置：按声明类型转换后一次性提交
  async function save(): Promise<void> {
    if (saving) return
    const values: Record<string, unknown> = {}
    for (const field of plugin.config) {
      const raw = draft[field.key]
      if (field.type === 'bool') {
        values[field.key] = Boolean(raw)
      } else if (field.type === 'number') {
        const num = Number(raw)
        if (raw === '' || !Number.isFinite(num)) {
          setError(`配置项「${field.label}」必须是数字`)
          return
        }
        values[field.key] = num
      } else {
        values[field.key] = String(raw ?? '')
      }
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      onUpdated(await savePluginConfig(plugin.id, values))
      setNotice('配置已保存')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  // 加载日志：每次展开都重新拉取，保证看到最新运行情况
  async function loadLogs(): Promise<void> {
    setLogsLoading(true)
    setLogsError('')
    try {
      setLogs(await fetchPluginLogs(plugin.id))
    } catch (err) {
      setLogsError(errorMessage(err))
    } finally {
      setLogsLoading(false)
    }
  }

  function toggleLogs(): void {
    if (!showLogs) {
      void loadLogs()
    }
    setShowLogs(!showLogs)
  }

  return (
    <article className="plugin-card">
      <div className="plugin-card-head">
        <div className="plugin-card-title">
          <div className="plugin-title-row">
            <h2>{plugin.name}</h2>
            <span className="plugin-version">v{plugin.version}</span>
          </div>
          <p className="plugin-desc">{plugin.description !== '' ? plugin.description : '暂无描述'}</p>
        </div>
        <label className="plugin-toggle">
          <input
            type="checkbox"
            role="switch"
            className="settings-switch"
            aria-label={`启用 ${plugin.name}`}
            checked={plugin.enabled}
            disabled={toggling}
            onChange={(event) => { void toggle(event.target.checked) }}
          />
        </label>
      </div>

      <div className="plugin-meta">
        {plugin.author !== '' && <span className="plugin-author">作者：{plugin.author}</span>}
        {plugin.permissions.map((permission) => (
          <span className="plugin-badge" key={permission}>{permissionLabel(permission)}</span>
        ))}
        {!plugin.enabled && <span className="plugin-badge plugin-badge--muted">未启用</span>}
      </div>

      {plugin.config.length > 0 && (
        <section className="plugin-section">
          <h3>配置</h3>
          <div className="plugin-config-grid">
            {plugin.config.map((field) => (
              <label className="plugin-config-field" key={field.key}>
                <span className="plugin-config-label">{field.label}</span>
                <ConfigInput
                  field={field}
                  value={draft[field.key] ?? ''}
                  disabled={saving}
                  onChange={(value) => { setDraft((prev) => ({ ...prev, [field.key]: value })) }}
                />
                {field.description !== '' && (
                  <span className="plugin-config-desc">{field.description}</span>
                )}
              </label>
            ))}
          </div>
          <div className="plugin-config-bar">
            <Button size="sm" onClick={() => { void save() }} disabled={saving}>
              {saving ? '保存中…' : '保存配置'}
            </Button>
            {notice !== '' && <span className="plugin-notice">{notice}</span>}
          </div>
        </section>
      )}

      {plugin.actions.length > 0 && (
        <section className="plugin-section">
          <h3>动作</h3>
          <div className="plugin-actions">
            {plugin.actions.map((action) => (
              <details className="plugin-action-details" key={action.id}>
                <summary>{action.name}</summary>
                <PluginActionRunner pluginId={plugin.id} action={action} />
              </details>
            ))}
          </div>
        </section>
      )}

      {error !== '' && <p className="plugin-error">{error}</p>}

      <div className="plugin-card-footer">
        {plugin.hasUI && (
          <Link className="plugin-open-link" to={`/plugins/${plugin.id}`}>打开插件页面</Link>
        )}
        <Button size="sm" variant="secondary" onClick={toggleLogs}>
          {showLogs ? '隐藏日志' : '查看日志'}
        </Button>
      </div>

      {showLogs && (
        <div className="plugin-logs">
          {logsLoading && <p className="plugin-logs-empty">日志加载中…</p>}
          {logsError !== '' && <p className="plugin-error">{logsError}</p>}
          {!logsLoading && logsError === '' && logs.length === 0 && (
            <p className="plugin-logs-empty">暂无日志</p>
          )}
          {logs.map((log, index) => (
            <div className="plugin-log" key={`${log.time}-${index}`}>
              <span className={`plugin-log-level plugin-log-level--${log.level}`}>{log.level}</span>
              <span className="plugin-log-time">{new Date(log.time).toLocaleString()}</span>
              <span className="plugin-log-message">{log.message}</span>
            </div>
          ))}
        </div>
      )}
    </article>
  )
}

export function PluginsPage() {
  const [plugins, setPlugins] = useState<PluginInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  // 拉取插件列表；失败时展示错误并提供重试按钮
  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError('')
    try {
      setPlugins(await fetchPlugins())
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  // 卡片状态变化后用后端返回的最新信息替换
  const replace = useCallback((info: PluginInfo): void => {
    setPlugins((prev) => prev.map((item) => (item.id === info.id ? info : item)))
  }, [])

  return (
    <div className="plugins-page">
      <div className="plugins-header">
        <div>
          <h1>插件</h1>
          <p>插件在独立 WASM 沙箱中运行，只能通过声明过的能力下载与导入文件。</p>
        </div>
        <Button size="sm" variant="secondary" onClick={() => { void load() }} disabled={loading}>
          刷新
        </Button>
      </div>

      {error !== '' && <p className="plugin-error">{error}</p>}
      {loading && <p className="plugins-empty">插件加载中…</p>}
      {!loading && error === '' && plugins.length === 0 && (
        <p className="plugins-empty">
          暂无插件。将插件目录放入服务器的 plugins 目录后刷新即可发现。
        </p>
      )}

      <div className="plugins-list">
        {plugins.map((plugin) => (
          <PluginCard key={plugin.id} plugin={plugin} onUpdated={replace} />
        ))}
      </div>
    </div>
  )
}
