// 证书信任纯函数测试：指纹归一化、PEM/DER 计算、错误归类与证书信息提取。
import { describe, expect, it } from 'vitest'
import certTrust from './cert-trust.cjs'

const {
  normalizeFingerprint,
  fingerprintFromDer,
  fingerprintFromPem,
  isTrustableCertificateError,
  describeCertificateError,
  normalizeOrigin,
  certificateInfoFromElectron,
  certificateInfoFromPeer,
} = certTrust

// 固定的 SHA-256，用于验证 DER/PEM 两条路径得到同一结果
const EXPECTED = 'E4:74:81:3E:FC:73:E9:A3:08:4D:BD:40:C5:2B:D8:37:06:3A:44:06:71:A7:00:77:AD:BF:D5:D4:C1:BD:06:9E'
const DER = Buffer.from('test-certificate-payload')
const PEM = `-----BEGIN CERTIFICATE-----\n${DER.toString('base64')}\n-----END CERTIFICATE-----`

describe('cert-trust', () => {
  it('TestNormalizeFingerprint', () => {
    // 带冒号、小写、无分隔符都应归一化为同一种展示形式
    expect(normalizeFingerprint(EXPECTED)).toBe(EXPECTED)
    expect(normalizeFingerprint(EXPECTED.replaceAll(':', '').toLowerCase())).toBe(EXPECTED)
    expect(normalizeFingerprint('AA:BB')).toBe('')
    expect(normalizeFingerprint('')).toBe('')
  })

  it('TestFingerprintFromDerAndPem', () => {
    // DER 与 PEM 必须算出同一个 SHA-256 指纹
    expect(fingerprintFromDer(DER)).toBe(EXPECTED)
    expect(fingerprintFromPem(PEM)).toBe(EXPECTED)
    expect(fingerprintFromPem('')).toBe('')
  })

  it('TestCertificateErrorClassification', () => {
    // 只允许自签名、地址不匹配、过期三类进入用户确认流程
    expect(isTrustableCertificateError('net::ERR_CERT_AUTHORITY_INVALID')).toBe(true)
    expect(isTrustableCertificateError('net::ERR_CERT_COMMON_NAME_INVALID')).toBe(true)
    expect(isTrustableCertificateError('net::ERR_CERT_DATE_INVALID')).toBe(true)
    expect(isTrustableCertificateError('net::ERR_CONNECTION_REFUSED')).toBe(false)
    expect(isTrustableCertificateError('net::ERR_CERT_REVOKED')).toBe(false)
    expect(describeCertificateError('net::ERR_CERT_AUTHORITY_INVALID')).toContain('自签名')
  })

  it('TestNormalizeOrigin', () => {
    // origin 只保留协议、主机与端口，忽略路径
    expect(normalizeOrigin('https://192.168.1.10:50700/login')).toBe('https://192.168.1.10:50700')
    expect(normalizeOrigin('not a url')).toBe('')
  })

  it('TestCertificateInfoFromElectron', () => {
    // Electron 只提供 PEM 时也能算出指纹，并提取主体/颁发者/有效期
    const info = certificateInfoFromElectron({
      data: PEM,
      subjectName: 'music-online-service',
      issuerName: 'music-online-service',
      validStart: 100,
      validExpiry: 200,
    })
    expect(info).toEqual({
      fingerprint: EXPECTED,
      subject: 'music-online-service',
      issuer: 'music-online-service',
      validStart: 100,
      validExpiry: 200,
    })
  })

  it('TestCertificateInfoFromPeer', () => {
    // Node TLS 的 fingerprint256 与 subject/issuer/时间字段都要转换正确
    const info = certificateInfoFromPeer({
      fingerprint256: EXPECTED,
      subject: { CN: 'server' },
      issuer: { CN: 'ca' },
      valid_from: 'Jan 1 2026 00:00:00 GMT',
      valid_to: 'Jan 1 2027 00:00:00 GMT',
    })
    expect(info.fingerprint).toBe(EXPECTED)
    expect(info.subject).toBe('server')
    expect(info.issuer).toBe('ca')
    expect(info.validStart).toBeGreaterThan(0)
    expect(info.validExpiry).toBeGreaterThan(info.validStart)
  })
})
