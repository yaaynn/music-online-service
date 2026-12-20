// 热更新纯函数测试：版本比较、路径安全、清单校验与启动选目录。
// 下载流程依赖 Electron 网络栈，不在单测范围内（由端到端脚本覆盖）。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import hotUpdate from './hot-update.cjs'

const {
  compareVersions,
  isSafeRelativePath,
  validateManifest,
  resolveActiveDist,
} = hotUpdate

// 干净的 SHA-256 占位值：结构校验只要求 64 位小写十六进制
const DIGEST = 'a'.repeat(64)

// 临时目录集合：每个用例结束后统一删除
const tempDirs = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

// 创建临时目录并登记，供用例内构造缓存布局
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'hot-update-test-'))
  tempDirs.push(dir)
  return dir
}

// 写入一个可用的缓存目录：清单、就绪标记与入口页三者齐备
function writeCacheDir(root, version, options = {}) {
  const dir = join(root, version)
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), '<div id="root"></div>')
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)')
  const manifest = {
    schema: 1,
    version,
    compat: '1.1.1',
    files: [
      { path: 'index.html', size: 20, sha256: DIGEST },
      { path: 'assets/app.js', size: 14, sha256: DIGEST },
    ],
    ...options,
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  if (options.ready !== false) writeFileSync(join(dir, '.ready'), '2026-01-01T00:00:00Z')
  return dir
}

describe('hot-update', () => {
  it('TestCompareVersions', () => {
    // 必须按数字段比较，不能退化成字符串比较（0.1.10 大于 0.1.9）
    expect(compareVersions('0.1.10', '0.1.9')).toBe(1)
    expect(compareVersions('0.1.5', '0.1.5')).toBe(0)
    expect(compareVersions('0.1.4', '0.1.5')).toBe(-1)
    // 前缀 v 与非数字后缀按数字段解析
    expect(compareVersions('v0.2.0', '0.1.9')).toBe(1)
    expect(compareVersions('0.1.5-beta', '0.1.5')).toBe(0)
    // 段数不同时缺失段按 0 处理
    expect(compareVersions('1.0', '1.0.1')).toBe(-1)
  })

  it('TestIsSafeRelativePath', () => {
    expect(isSafeRelativePath('index.html')).toBe(true)
    expect(isSafeRelativePath('assets/app-1.js')).toBe(true)
    // 绝对路径、反斜杠、盘符、任意上下级跳转与空段一律拒绝
    expect(isSafeRelativePath('/etc/passwd')).toBe(false)
    expect(isSafeRelativePath('assets\\app.js')).toBe(false)
    expect(isSafeRelativePath('C:/windows/system32')).toBe(false)
    expect(isSafeRelativePath('../outside.js')).toBe(false)
    expect(isSafeRelativePath('assets/../../outside.js')).toBe(false)
    expect(isSafeRelativePath('assets//app.js')).toBe(false)
    expect(isSafeRelativePath('')).toBe(false)
  })

  it('TestValidateManifestAcceptsValidManifest', () => {
    const checked = validateManifest({
      schema: 1,
      version: '0.1.5',
      compat: '1.1.1',
      files: [{ path: 'index.html', size: 615, sha256: DIGEST }],
    }, '1.1.1')
    expect(checked.error).toBeUndefined()
    expect(checked.manifest.version).toBe('0.1.5')
    expect(checked.manifest.files).toHaveLength(1)
  })

  it('TestValidateManifestRejectsInvalidInput', () => {
    // 结构版本不支持：客户端无法解析，直接放弃
    expect(validateManifest({ schema: 2, version: '0.1.5', compat: '1.1.1', files: [] }, '1.1.1').error)
      .toContain('结构版本')
    // 协议不一致：界面与服务端接口契约不匹配
    expect(validateManifest({ schema: 1, version: '0.1.5', compat: '1.0.9', files: [{ path: 'a.js', size: 1, sha256: DIGEST }] }, '1.1.1').error)
      .toContain('协议版本不一致')
    // 版本号会作为目录名使用，必须限制字符集
    expect(validateManifest({ schema: 1, version: '../evil', compat: '1.1.1', files: [{ path: 'a.js', size: 1, sha256: DIGEST }] }, '1.1.1').error)
      .toContain('版本号不合法')
    // 路径穿越
    expect(validateManifest({ schema: 1, version: '0.1.5', compat: '1.1.1', files: [{ path: '../a.js', size: 1, sha256: DIGEST }] }, '1.1.1').error)
      .toContain('路径非法')
    // 摘要格式错误、大小非法、文件重复
    expect(validateManifest({ schema: 1, version: '0.1.5', compat: '1.1.1', files: [{ path: 'a.js', size: 1, sha256: 'xyz' }] }, '1.1.1').error)
      .toContain('摘要非法')
    expect(validateManifest({ schema: 1, version: '0.1.5', compat: '1.1.1', files: [{ path: 'a.js', size: -1, sha256: DIGEST }] }, '1.1.1').error)
      .toContain('大小非法')
    expect(validateManifest({
      schema: 1,
      version: '0.1.5',
      compat: '1.1.1',
      files: [{ path: 'a.js', size: 1, sha256: DIGEST }, { path: 'a.js', size: 1, sha256: DIGEST }],
    }, '1.1.1').error).toContain('文件重复')
  })

  it('TestResolveActiveDistPicksHighestValidVersion', () => {
    const root = makeTempDir()
    // 0.1.9 与 0.1.10 都有效：必须选数值更大的 0.1.10
    writeCacheDir(root, '0.1.9')
    writeCacheDir(root, '0.1.10')
    // 缺少就绪标记的目录不参与选择
    writeCacheDir(root, '0.2.0', { ready: false })
    // 暂存目录直接忽略
    mkdirSync(join(root, '.staging-0.3.0'), { recursive: true })

    const active = resolveActiveDist({ updateRoot: root, bundledDir: '/bundled', log: () => {} })
    expect(active.version).toBe('0.1.10')
    expect(active.dir).toBe(join(root, '0.1.10'))
  })

  it('TestResolveActiveDistIgnoresStaleCache', () => {
    const root = makeTempDir()
    // 缓存版本不高于安装包内置版本：重装新客户端后必须用内置前端，避免回退旧界面
    writeCacheDir(root, '0.1.4')
    expect(resolveActiveDist({
      updateRoot: root,
      bundledDir: '/bundled',
      bundledVersion: '0.1.4',
      log: () => {},
    })).toEqual({ dir: '/bundled', version: '' })

    // 缓存比内置版本新时仍然生效
    writeCacheDir(root, '0.1.6')
    const active = resolveActiveDist({
      updateRoot: root,
      bundledDir: '/bundled',
      bundledVersion: '0.1.4',
      log: () => {},
    })
    expect(active.version).toBe('0.1.6')
  })

  it('TestResolveActiveDistFallsBackToBundled', () => {
    // 缓存根不存在（首次启动）
    const missing = join(makeTempDir(), 'client-update')
    expect(resolveActiveDist({ updateRoot: missing, bundledDir: '/bundled', log: () => {} }))
      .toEqual({ dir: '/bundled', version: '' })

    // 目录存在但清单损坏：同样回退到内置版本
    const root = makeTempDir()
    writeCacheDir(root, '0.1.5')
    writeFileSync(join(root, '0.1.5', 'manifest.json'), '{ not json')
    expect(resolveActiveDist({ updateRoot: root, bundledDir: '/bundled', log: () => {} }))
      .toEqual({ dir: '/bundled', version: '' })
  })
})
