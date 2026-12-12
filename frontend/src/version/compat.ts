// 前后端协议版本工具：与 Go 的 internal/version 保持同一套判定规则。
// 协议格式 current.max.min：
//   - current：本端实现的协议版本；
//   - max：愿意接受的对方最高协议版本；
//   - min：愿意接受的对方最低协议版本。
// 兼容必须双向判断：双方都要能接受对方的 current。

// 协议三元组
export interface Compat {
  current: number
  max: number
  min: number
}

// 不兼容时建议升级的一端
export type UpgradeAction = '' | 'upgrade-client' | 'upgrade-server' | 'upgrade-both'

// 双向兼容判断结果
export interface Negotiation {
  compatible: boolean
  action: UpgradeAction
  client: Compat
  server: Compat
}

// 服务端 /api/version 的响应
export interface ServerVersionInfo {
  appVersion: string
  compat: Compat
  compatCode: string
  capabilities: string[]
}

// 当前前端构建的产品版本与协议版本，由 Vite 在构建时注入
export const APP_VERSION = __APP_VERSION__
export const APP_COMPAT = parseCompat(__APP_COMPAT__)

// 解析 "1.1.1" 形式的协议编码，三位必须为非负整数且 min <= current <= max
export function parseCompat(code: string): Compat {
  const parts = code.trim().split('.')
  if (parts.length !== 3) {
    throw new Error(`协议版本 ${code} 必须是 current.max.min 三段格式`)
  }
  const values = parts.map((part) => Number(part))
  if (values.some((value) => !Number.isInteger(value) || value < 0)) {
    throw new Error(`协议版本 ${code} 包含非负整数以外的内容`)
  }
  const [current, max, min] = values
  if (min > current || current > max) {
    throw new Error(`协议版本 ${code} 必须满足 min <= current <= max`)
  }
  return { current, max, min }
}

// 返回 current.max.min 形式
export function formatCompat(compat: Compat): string {
  return `${compat.current}.${compat.max}.${compat.min}`
}

// 本端是否接受对方版本：对方 current 必须落在本端 [min, max] 内
export function supports(self: Compat, peer: Compat): boolean {
  return peer.current >= self.min && peer.current <= self.max
}

// 同时从客户端与服务端视角判断兼容性，并给出升级方向
export function negotiate(client: Compat, server: Compat): Negotiation {
  // 服务端要求更新的客户端：客户端过旧，或服务端超出客户端声明的最高版本
  const needUpgradeClient = client.current < server.min || server.current > client.max
  // 客户端要求更新的服务端：服务端过旧，或客户端超出服务端声明的最高版本
  const needUpgradeServer = server.current < client.min || client.current > server.max

  let action: UpgradeAction = ''
  if (needUpgradeClient && needUpgradeServer) action = 'upgrade-both'
  else if (needUpgradeClient) action = 'upgrade-client'
  else if (needUpgradeServer) action = 'upgrade-server'

  return {
    compatible: !needUpgradeClient && !needUpgradeServer,
    action,
    client,
    server,
  }
}

// 校验并转换服务端返回的 compat 对象；字段非法时返回 null
export function compatFromUnknown(value: unknown): Compat | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const current = Number(record.current)
  const max = Number(record.max)
  const min = Number(record.min)
  if (![current, max, min].every((item) => Number.isInteger(item) && item >= 0)) return null
  if (min > current || current > max) return null
  return { current, max, min }
}

// 把升级动作翻译成给用户看的文案
export function actionText(action: UpgradeAction): string {
  switch (action) {
    case 'upgrade-client': return '请升级桌面客户端'
    case 'upgrade-server': return '请升级服务端'
    case 'upgrade-both': return '客户端与服务端都需要升级'
    default: return '版本兼容'
  }
}
