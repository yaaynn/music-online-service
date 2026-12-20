// 插件自定义页面：用 sandbox iframe 承载插件 UI，插件无法读取令牌或父页面 DOM。
// 插件通过 postMessage 请求动作，父页面校验来源后代为调用后端接口。
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { errorMessage } from '../api/client'
import { fetchPlugin, runPluginAction, setPluginEnabled } from '../api/plugins'
import type { PluginInfo } from '../api/plugins'
import { Button } from '../components/Button'
import { PluginActionRunner } from './PluginActionRunner'

// 插件 UI 通过 postMessage 发来的动作请求
interface PluginActionMessage {
  type: 'mos-plugin-action'
  requestId: string
  action: string
  input?: unknown
}

// 判断消息是否符合插件动作协议
function isActionMessage(data: unknown): data is PluginActionMessage {
  if (typeof data !== 'object' || data === null) return false
  const msg = data as Record<string, unknown>
  return msg.type === 'mos-plugin-action'
    && typeof msg.requestId === 'string'
    && typeof msg.action === 'string'
}

export function PluginPage() {
  const { id = '' } = useParams<{ id: string }>()
  const [plugin, setPlugin] = useState<PluginInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [toggling, setToggling] = useState(false)
  // iframe 引用：用于校验消息来源并向插件页面回传结果
  const frameRef = useRef<HTMLIFrameElement>(null)

  // 加载插件信息；id 改变时重新拉取
  const load = useCallback(async (): Promise<void> => {
    if (id === '') {
      setError('插件不存在')
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      setPlugin(await fetchPlugin(id))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [id])

  useEffect(() => { void load() }, [load])

  // 监听插件页面的动作请求：只接受当前 iframe 发来的消息
  useEffect(() => {
    function onMessage(event: MessageEvent): void {
      const frame = frameRef.current
      if (frame === null || event.source !== frame.contentWindow) return
      if (!isActionMessage(event.data)) return
      const message = event.data
      const input =
        typeof message.input === 'object' && message.input !== null && !Array.isArray(message.input)
          ? (message.input as Record<string, unknown>)
          : {}
      const reply = (payload: Record<string, unknown>): void => {
        // sandbox 未开启 allow-same-origin，iframe 源为 "null"，只能用 "*" 回传；
        // 消息中只包含动作结果，不含任何令牌或敏感数据
        frame.contentWindow?.postMessage(payload, '*')
      }
      runPluginAction(id, message.action, input).then(
        (data) => { reply({ type: 'mos-plugin-result', requestId: message.requestId, ok: true, data }) },
        (err: unknown) => {
          reply({ type: 'mos-plugin-result', requestId: message.requestId, ok: false, error: errorMessage(err) })
        },
      )
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [id])

  // 启用/停用插件
  async function toggle(): Promise<void> {
    if (plugin === null || toggling) return
    setToggling(true)
    setError('')
    try {
      setPlugin(await setPluginEnabled(plugin.id, !plugin.enabled))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setToggling(false)
    }
  }

  return (
    <div className="plugin-page">
      <div className="plugin-page-head">
        <Link className="plugin-back" to="/plugins">← 返回插件列表</Link>
        {plugin !== null && (
          <div className="plugin-page-title">
            <h1>{plugin.name}</h1>
            <span className="plugin-version">v{plugin.version}</span>
          </div>
        )}
        <div className="plugin-page-actions">
          {plugin !== null && (
            <Button size="sm" variant="secondary" onClick={() => { void toggle() }} disabled={toggling}>
              {plugin.enabled ? '停用插件' : '启用插件'}
            </Button>
          )}
        </div>
      </div>

      {error !== '' && <p className="plugin-error">{error}</p>}
      {loading && <p className="plugins-empty">插件加载中…</p>}

      {!loading && plugin !== null && !plugin.enabled && (
        <div className="plugin-warning">
          插件尚未启用，页面中的动作会被后端拒绝。确认插件来源可信后再启用。
        </div>
      )}

      {!loading && plugin !== null && plugin.hasUI && (
        // sandbox 仅开启脚本：插件拿不到同源权限、Cookie、父页面 DOM 与令牌
        <iframe
          ref={frameRef}
          className="plugin-frame"
          sandbox="allow-scripts"
          src={`/plugin-ui/${encodeURIComponent(plugin.id)}/`}
          title={`${plugin.name} 插件页面`}
        />
      )}

      {!loading && plugin !== null && !plugin.hasUI && (
        <div className="plugin-no-ui">
          <p className="plugin-desc">该插件没有自定义页面，可直接运行动作。</p>
          {plugin.actions.length === 0 && <p className="plugins-empty">该插件没有可执行动作</p>}
          {plugin.actions.map((action) => (
            <PluginActionRunner key={action.id} pluginId={plugin.id} action={action} />
          ))}
        </div>
      )}
    </div>
  )
}
