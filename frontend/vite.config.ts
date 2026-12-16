// Vite 配置：开发期把 /api 代理到本地 Go 后端，构建产物直出后端 embed 目录
// 注意：defineConfig 取自 vitest/config，以便携带 vitest 的 test 配置段类型
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// 协议版本取后端同源的版本文件，两端必须完全一致；
// 产品版本取本包 package.json，允许客户端先行发版而服务端暂不跟随
const compatMeta = JSON.parse(
  readFileSync(fileURLToPath(new URL('../internal/version/version.json', import.meta.url)), 'utf8'),
) as { compat: string }
const packageMeta = JSON.parse(
  readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8'),
) as { version: string }

// 热更新元信息插件：构建结束（资源已全部落盘）后写 hot-update.json。
// 服务端读取该文件生成 /client-update/manifest.json 的版本与协议字段，
// 客户端据此判断服务端下发的前端是否比自己内置的更新。
// 之所以放在构建产物里而不是单独维护配置：版本号只有一处来源，不会与产物脱节。
function hotUpdateMetaPlugin(): Plugin {
  return {
    name: 'hot-update-meta',
    // writeBundle 在文件写出后触发，此时 outDir 已知（命令行参数 dir）
    writeBundle(options) {
      const outDir = options.dir ?? fileURLToPath(new URL('../web/dist', import.meta.url))
      const meta = {
        schema: 1,                       // 清单结构版本：结构变化时递增，旧客户端会忽略
        version: packageMeta.version,    // 本次构建的前端版本（决定是否下发）
        compat: compatMeta.compat,       // 协议版本：与客户端不一致时客户端不会采用
        builtAt: new Date().toISOString(), // 构建时间，仅用于排查
      }
      writeFileSync(join(outDir, 'hot-update.json'), `${JSON.stringify(meta, null, 2)}\n`)
    },
  }
}

export default defineConfig({
  // React 插件：负责 JSX 转换与开发期快速刷新
  plugins: [react(), hotUpdateMetaPlugin()],
  // 编译期常量：前端代码通过 __APP_VERSION__ / __APP_COMPAT__ 读取
  define: {
    __APP_VERSION__: JSON.stringify(packageMeta.version),
    __APP_COMPAT__: JSON.stringify(compatMeta.compat),
  },
  server: {
    // 开发期把 /api 与插件页面请求转发到本地后端，前端代码一律使用相对路径
    proxy: {
      '/api': 'http://localhost:8080',
      // 插件页面由后端从 plugins 目录直接托管，开发期同样需要代理，
      // 否则会被 Vite 的 SPA 回退吞掉而返回 index.html
      '/plugin-ui': 'http://localhost:8080',
    },
  },
  build: {
    // 产物输出到后端 go:embed 的静态目录，构建后由后端二进制直接同源托管
    outDir: '../web/dist',
    emptyOutDir: true,
  },
  test: {
    // 测试运行在 jsdom 环境，加载全局 setup（MSW 拦截层与浏览器 API 桩）
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
  },
})
