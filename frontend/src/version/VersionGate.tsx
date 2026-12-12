// 版本门禁：读取服务端 /api/version，与前端/桌面客户端协议双向比对。
// 兼容时只提示版本差异；真正不兼容时展示阻断页并说明该升级哪一端。
import { useEffect, useState, type ReactNode } from 'react'
import type { DesktopVersionInfo } from '../player/desktop'
import {
  APP_COMPAT,
  APP_VERSION,
  actionText,
  compatFromUnknown,
  formatCompat,
  negotiate,
  type Compat,
  type ServerVersionInfo,
  type UpgradeAction,
} from './compat'

// 服务端版本读取状态
type ServerState =
  | { phase: 'loading' }
  | { phase: 'ready'; info: ServerVersionInfo | null; legacy: boolean; error: string }

// 不兼容时的展示信息
interface BlockedInfo {
  action: UpgradeAction
  client: Compat
  server: Compat
  clientVersion: string
  serverVersion: string
}

// 校验 /api/version 响应，字段缺失或协议非法时返回 null
function parseServerInfo(data: unknown): ServerVersionInfo | null {
  if (data === null || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  const appVersion = typeof record.appVersion === 'string' ? record.appVersion : ''
  const compat = compatFromUnknown(record.compat)
  if (appVersion === '' || compat === null) return null
  const capabilities = Array.isArray(record.capabilities)
    ? record.capabilities.filter((item): item is string => typeof item === 'string')
    : []
  return {
    appVersion,
    compat,
    compatCode: typeof record.compatCode === 'string' ? record.compatCode : formatCompat(compat),
    capabilities,
  }
}

// 桌面壳版本信息：浏览器端没有该对象
function readShellVersion(): DesktopVersionInfo | undefined {
  if (typeof window === 'undefined') return undefined
  return window.mosDesktop?.versionInfo
}

export function VersionGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ServerState>({ phase: 'loading' })
  const [dismissed, setDismissed] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/version', { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        // 旧服务端没有该接口：未匹配路由会落到 /api/ 鉴权返回 401，
        // 也可能直接返回 404；两种情况都按“无法协商”处理，但不阻断旧页面使用
        if (response.status === 404 || response.status === 401) {
          setState({ phase: 'ready', info: null, legacy: true, error: '' })
          return
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const info = parseServerInfo(await response.json())
        if (info === null) throw new Error('响应格式非法')
        setState({ phase: 'ready', info, legacy: false, error: '' })
      })
      .catch((error: unknown) => {
        // 组件卸载或请求被取消时不再更新状态
        if (error instanceof DOMException && error.name === 'AbortError') return
        setState({ phase: 'ready', info: null, legacy: false, error: '无法读取服务端版本信息' })
      })
    return () => { controller.abort() }
  }, [])

  const isDesktop = typeof window !== 'undefined' && window.mosDesktop?.isDesktop === true
  const shell = readShellVersion()
  const banners: string[] = []
  let blocked: BlockedInfo | null = null

  if (state.phase === 'ready') {
    if (state.legacy) {
      banners.push('服务端版本较旧，不支持版本协商；部分新功能可能不可用，建议升级服务端。')
    } else if (state.error !== '') {
      banners.push(`${state.error}，已跳过版本检查。`)
    } else if (state.info !== null) {
      // 前端页面由服务端下发，正常情况下与服务端协议一致；
      // 若不一致，说明静态资源与接口来自不同版本，必须阻断。
      const frontendNegotiation = negotiate(APP_COMPAT, state.info.compat)
      if (!frontendNegotiation.compatible) {
        blocked = {
          action: frontendNegotiation.action === '' ? 'upgrade-both' : frontendNegotiation.action,
          client: APP_COMPAT,
          server: state.info.compat,
          clientVersion: APP_VERSION,
          serverVersion: state.info.appVersion,
        }
      } else if (isDesktop) {
        if (shell === undefined) {
          // 旧版 preload 没有 versionInfo：页面能跑，但无法确认桌面壳协议
          banners.push('桌面客户端版本较旧，无法进行版本协商；请升级客户端。')
        } else {
          const shellNegotiation = negotiate(shell.compat, state.info.compat)
          if (!shellNegotiation.compatible) {
            blocked = {
              action: shellNegotiation.action === '' ? 'upgrade-both' : shellNegotiation.action,
              client: shell.compat,
              server: state.info.compat,
              clientVersion: shell.appVersion,
              serverVersion: state.info.appVersion,
            }
          } else if (shell.appVersion !== state.info.appVersion) {
            banners.push(`客户端 ${shell.appVersion} / 服务端 ${state.info.appVersion}，版本不同但协议兼容。`)
          }
        }
      }
    }
  }

  if (blocked !== null) {
    return (
      <div className="version-gate-page">
        <div className="version-gate-card" role="alert">
          <h1>版本不兼容</h1>
          <p className="version-gate-action">{actionText(blocked.action)}</p>
          <dl className="version-gate-meta">
            <div>
              <dt>客户端</dt>
              <dd>{blocked.clientVersion}（协议 {formatCompat(blocked.client)}）</dd>
            </div>
            <div>
              <dt>服务端</dt>
              <dd>{blocked.serverVersion}（协议 {formatCompat(blocked.server)}）</dd>
            </div>
          </dl>
          <p className="version-gate-hint">
            客户端与服务端需要兼容的协议版本。升级后请重新打开或刷新页面。
          </p>
          <button type="button" className="version-gate-retry" onClick={() => { window.location.reload() }}>
            重试
          </button>
        </div>
      </div>
    )
  }

  const banner = banners[0] ?? ''

  return (
    <>
      {banner !== '' && dismissed !== banner && (
        <div className="version-gate-banner" role="status">
          <span>{banner}</span>
          <button type="button" onClick={() => { setDismissed(banner) }}>知道了</button>
        </div>
      )}
      {children}
    </>
  )
}
