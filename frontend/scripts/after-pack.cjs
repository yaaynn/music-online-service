// Electron 打包后置处理（macOS）：重新生成主二进制的 LC_UUID，并以应用自身
// Bundle ID 做 ad-hoc 重签。
//
// 背景：electron-builder 跳过证书签名（CSC_IDENTITY_AUTO_DISCOVERY=false）时会原样保留
// Electron 官方发行版自带的 ad-hoc 签名，签名标识是 Electron，与被签应用共用同一身份。
// macOS 的本地网络权限（TCC）按签名身份记账，身份不是本应用时授权无法归属，
// 表现为访问局域网地址被拒（EHOSTUNREACH / ERR_ADDRESS_UNREACHABLE）。
//
// 顺序要求：必须先改 LC_UUID 再签名，任何字节改动都会让原签名失效。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

// Mach-O load command：LC_UUID
const LC_UUID = 0x1b
// Mach-O 魔数（小端）：64 位与 32 位
const MH_MAGIC_64 = 0xfeedfacf
const MH_MAGIC_32 = 0xfeedface

// 用随机值替换主二进制的 LC_UUID，保留版本位（第 7 字节高 4 位），
// 其余随机填充；返回是否完成替换。universal（fat）二进制直接跳过。
function regenerateUuid(binaryPath) {
  const data = fs.readFileSync(binaryPath)
  const magic = data.readUInt32LE(0)
  if (magic !== MH_MAGIC_64 && magic !== MH_MAGIC_32) return false
  const headerSize = magic === MH_MAGIC_64 ? 32 : 28
  const ncmds = data.readUInt32LE(16)
  let offset = headerSize
  for (let i = 0; i < ncmds; i += 1) {
    if (offset + 8 > data.length) return false
    const cmd = data.readUInt32LE(offset)
    const cmdsize = data.readUInt32LE(offset + 4)
    if (cmd === LC_UUID && offset + 24 <= data.length) {
      const current = Buffer.from(data.subarray(offset + 8, offset + 24))
      const next = crypto.randomBytes(16)
      // 保留版本号，其余字节随机；第 9 字节按 UUID v4 规则设置变体位
      next[6] = (next[6] & 0x0f) | (current[6] & 0xf0)
      next[8] = (next[8] & 0x3f) | 0x80
      next.copy(data, offset + 8)
      fs.writeFileSync(binaryPath, data)
      return true
    }
    offset += cmdsize
  }
  return false
}

// 对整个 .app 做 ad-hoc 重签：不需要证书，也不需要访问钥匙串
function adhocSign(appPath, identifier) {
  execFileSync('/usr/bin/codesign', [
    '--force', '--deep', '--sign', '-', '--identifier', identifier, appPath,
  ], { stdio: 'inherit' })
}

// electron-builder 的 afterPack 钩子：在生成 dmg 之前修改并重签 .app
exports.default = async function afterPack(context) {
  // 只处理 macOS 产物，其他平台直接返回
  if (context.electronPlatformName !== 'darwin') return
  const appName = context.packager.appInfo.productFilename
  const appPath = path.join(context.appOutDir, `${appName}.app`)
  const binaryPath = path.join(appPath, 'Contents', 'MacOS', appName)
  const identifier = context.packager.appInfo.id || context.packager.config.appId

  if (regenerateUuid(binaryPath)) {
    console.log('  • after-pack: 已重新生成 LC_UUID')
  }
  adhocSign(appPath, identifier)
  console.log(`  • after-pack: 已用 ad-hoc 重新签发 ${identifier}`)
}
