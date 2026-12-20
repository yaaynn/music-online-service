// 通用插件动作执行器：输入 JSON 参数、调用后端动作接口、展示返回结果。
// 插件列表页与无自定义页面的插件详情页共用同一组件。
import { useState } from 'react'
import { errorMessage } from '../api/client'
import { runPluginAction } from '../api/plugins'
import type { PluginAction } from '../api/plugins'
import { Button } from '../components/Button'

interface Props {
  // 插件 id
  pluginId: string
  // 要执行的动作
  action: PluginAction
}

export function PluginActionRunner({ pluginId, action }: Props) {
  // 参数草稿：默认空对象，用户可粘贴任意 JSON 对象
  const [input, setInput] = useState('{}')
  const [busy, setBusy] = useState(false)
  // 成功结果（格式化 JSON）与错误消息分开保存
  const [result, setResult] = useState('')
  const [error, setError] = useState('')

  async function run(): Promise<void> {
    if (busy) return
    let parsed: unknown
    try {
      parsed = JSON.parse(input.trim() === '' ? '{}' : input)
    } catch {
      setError('参数必须是合法 JSON')
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      setError('参数必须是 JSON 对象')
      return
    }
    setBusy(true)
    setError('')
    setResult('')
    try {
      const data = await runPluginAction(pluginId, action.id, parsed as Record<string, unknown>)
      setResult(JSON.stringify(data ?? null, null, 2))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="plugin-action">
      <div className="plugin-action-head">
        <span className="plugin-action-name">{action.name}</span>
        <code className="plugin-action-id">{action.id}</code>
      </div>
      {action.description !== '' && <p className="plugin-action-desc">{action.description}</p>}
      <textarea
        className="plugin-action-input"
        aria-label={`${action.name} 参数`}
        value={input}
        spellCheck={false}
        onChange={(event) => { setInput(event.target.value) }}
      />
      <div className="plugin-action-bar">
        <Button size="sm" onClick={() => { void run() }} disabled={busy}>
          {busy ? '执行中…' : '执行'}
        </Button>
        {error !== '' && <span className="plugin-action-error">{error}</span>}
      </div>
      {result !== '' && <pre className="plugin-action-result">{result}</pre>}
    </div>
  )
}
