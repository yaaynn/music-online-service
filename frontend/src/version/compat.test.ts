// 前端协议版本测试：与后端保持同一套解析与双向兼容规则。
import { describe, expect, it } from 'vitest'
import {
  APP_COMPAT,
  APP_VERSION,
  actionText,
  compatFromUnknown,
  formatCompat,
  negotiate,
  parseCompat,
  supports,
} from './compat'

describe('compat', () => {
  it('TestParseCompat', () => {
    expect(parseCompat('1.1.1')).toEqual({ current: 1, max: 1, min: 1 })
    expect(parseCompat('10.10.1')).toEqual({ current: 10, max: 10, min: 1 })
    expect(parseCompat('9.10.1')).toEqual({ current: 9, max: 10, min: 1 })
    expect(() => parseCompat('1.1')).toThrow()
    expect(() => parseCompat('a.b.c')).toThrow()
    expect(() => parseCompat('2.1.1')).toThrow()
    expect(() => parseCompat('1.1.2')).toThrow()
  })

  it('TestSupportsAndNegotiate', () => {
    const one = parseCompat('1.1.1')
    const newerServer = parseCompat('5.5.1')
    const oldServer = parseCompat('1.1.1')
    const clientRequiresFive = parseCompat('5.5.5')

    expect(supports(one, oldServer)).toBe(true)
    // 客户端声明最高支持 5，可接受服务端 5
    expect(supports(parseCompat('1.5.1'), newerServer)).toBe(true)
    expect(negotiate(parseCompat('1.5.1'), newerServer).compatible).toBe(true)
    // 客户端要求服务端至少为 5，服务端 1 过旧
    expect(negotiate(clientRequiresFive, oldServer)).toMatchObject({
      compatible: false,
      action: 'upgrade-server',
    })
    // 服务端要求协议 2，客户端只支持到 1
    expect(negotiate(one, parseCompat('2.2.2'))).toMatchObject({
      compatible: false,
      action: 'upgrade-client',
    })
  })

  it('TestCompatFromUnknown', () => {
    expect(compatFromUnknown({ current: 1, max: 1, min: 1 })).toEqual({ current: 1, max: 1, min: 1 })
    expect(compatFromUnknown({ current: 1, max: 1 })).toBeNull()
    expect(compatFromUnknown({ current: 2, max: 1, min: 1 })).toBeNull()
    expect(compatFromUnknown(null)).toBeNull()
  })

  it('TestBuildConstants', () => {
    // 构建注入的版本必须合法；产品版本由同一份 version.json 同步
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
    expect(formatCompat(APP_COMPAT)).toMatch(/^\d+\.\d+\.\d+$/)
    expect(actionText('upgrade-client')).toContain('客户端')
  })
})
