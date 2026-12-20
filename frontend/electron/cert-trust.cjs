// 证书信任工具：只做纯计算与错误归类，不读写配置，便于单元测试。
// 信任粒度是「地址 + SHA-256 指纹」，绝不全局忽略证书错误。
const crypto = require('node:crypto')

// 允许用户手动确认的证书错误：
// - 自签名/未知 CA；地址与证书不匹配；证书过期或尚未生效。
// 其他错误（吊销、签名无效等）不提供信任入口，直接拒绝。
const TRUSTABLE_CERT_ERRORS = [
  'ERR_CERT_AUTHORITY_INVALID',
  'ERR_CERT_COMMON_NAME_INVALID',
  'ERR_CERT_DATE_INVALID',
]

// 把各种来源的指纹归一化为 AA:BB:CC... 形式：
// 去掉非十六进制字符、转大写、每两个字符插入冒号；长度不是 64 位十六进制时返回空串。
function normalizeFingerprint(value) {
  const hex = String(value ?? '').replace(/[^0-9a-f]/gi, '').toUpperCase()
  if (hex.length !== 64) return ''
  return hex.match(/.{2}/g).join(':')
}

// 从 DER 字节计算 SHA-256 指纹（Node 的 getPeerCertificate().raw 与证书内容）
function fingerprintFromDer(der) {
  if (!Buffer.isBuffer(der) || der.length === 0) return ''
  return normalizeFingerprint(crypto.createHash('sha256').update(der).digest('hex'))
}

// 从 PEM 文本计算 SHA-256 指纹（Electron Certificate.data 为 PEM）
function fingerprintFromPem(pem) {
  const base64 = String(pem ?? '')
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '')
  if (base64 === '') return ''
  return fingerprintFromDer(Buffer.from(base64, 'base64'))
}

// 判断错误是否属于可以交给用户确认的证书错误
function isTrustableCertificateError(error) {
  const text = String(error ?? '')
  return TRUSTABLE_CERT_ERRORS.some((code) => text.includes(code))
}

// 把 Electron 的 net::ERR_CERT_* 错误翻译成可读原因
function describeCertificateError(error) {
  const text = String(error ?? '')
  if (text.includes('ERR_CERT_AUTHORITY_INVALID')) return '证书不是受信任机构签发（自签名或未知 CA）'
  if (text.includes('ERR_CERT_COMMON_NAME_INVALID')) return '证书与服务器地址不匹配'
  if (text.includes('ERR_CERT_DATE_INVALID')) return '证书已过期或尚未生效'
  return '服务器证书未通过系统校验'
}

// 把 Node TLS 的 authorizationError 翻译成可读原因
function describeTlsAuthorizationError(error) {
  const text = String(error ?? '')
  if (text.includes('SELF_SIGNED') || text.includes('DEPTH_ZERO')) {
    return '证书是自签名的，不属于系统信任的 CA'
  }
  if (text.includes('EXPIRED') || text.includes('NOT_YET_VALID')) {
    return '证书已过期或尚未生效'
  }
  if (text.includes('ALTNAME')) {
    return '证书与服务器地址不匹配'
  }
  return `证书校验失败（${text === '' ? '未知原因' : text}）`
}

// 归一化服务器地址为 origin；非法地址返回空串
function normalizeOrigin(url) {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

// 从 Electron Certificate 对象提取展示与固定所需信息
function certificateInfoFromElectron(certificate) {
  const cert = certificate ?? {}
  return {
    // 优先使用 data 自行计算，避免不同 Electron 版本 fingerprint 算法不一致
    fingerprint: fingerprintFromPem(cert.data) || normalizeFingerprint(cert.fingerprint),
    subject: String(cert.subjectName || cert.subject?.commonName || ''),
    issuer: String(cert.issuerName || cert.issuer?.commonName || ''),
    validStart: Number(cert.validStart) || 0,
    validExpiry: Number(cert.validExpiry) || 0,
  }
}

// 从 Node TLS 的 peer certificate 提取展示与固定所需信息
function certificateInfoFromPeer(peer) {
  const cert = peer ?? {}
  return {
    fingerprint: normalizeFingerprint(cert.fingerprint256) || fingerprintFromDer(cert.raw),
    subject: String(cert.subject?.CN || ''),
    issuer: String(cert.issuer?.CN || ''),
    // Node 返回的是可读时间字符串，转换为 Unix 秒；解析失败按 0 处理
    validStart: Math.floor((Date.parse(cert.valid_from) || 0) / 1000),
    validExpiry: Math.floor((Date.parse(cert.valid_to) || 0) / 1000),
  }
}

// 把 Unix 秒格式化为本地日期；0 表示未知
function formatCertificateDate(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '未知'
  return new Date(seconds * 1000).toLocaleString()
}

module.exports = {
  normalizeFingerprint,
  fingerprintFromDer,
  fingerprintFromPem,
  isTrustableCertificateError,
  describeCertificateError,
  describeTlsAuthorizationError,
  normalizeOrigin,
  certificateInfoFromElectron,
  certificateInfoFromPeer,
  formatCertificateDate,
}
