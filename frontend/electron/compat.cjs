// 桌面壳协议工具：与 Go/前端保持同一套 current.max.min 判定规则。
// 单独放在这里是因为 Electron 主进程不能直接引用前端 TypeScript 模块。

// 解析 "1.1.1" 形式的协议编码；非法时返回 null
function parseCompat(code) {
  const parts = String(code ?? '').trim().split('.')
  if (parts.length !== 3) return null
  const values = parts.map((part) => Number(part))
  if (values.some((value) => !Number.isInteger(value) || value < 0)) return null
  const [current, max, min] = values
  if (min > current || current > max) return null
  return { current, max, min }
}

// 返回 current.max.min
function formatCompat(compat) {
  return `${compat.current}.${compat.max}.${compat.min}`
}

// 双向兼容判断：双方都要能接受对方的 current
function negotiate(client, server) {
  const needUpgradeClient = client.current < server.min || server.current > client.max
  const needUpgradeServer = server.current < client.min || client.current > server.max

  let action = ''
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

// 升级动作的可读文案
function actionText(action) {
  if (action === 'upgrade-client') return '请升级桌面客户端'
  if (action === 'upgrade-server') return '请升级服务端'
  if (action === 'upgrade-both') return '客户端与服务端都需要升级'
  return '版本兼容'
}

module.exports = { parseCompat, formatCompat, negotiate, actionText }
