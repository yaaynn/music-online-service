// Vite 配置：开发期把 /api 代理到本地 Go 后端，构建产物直出后端 embed 目录
// 注意：defineConfig 取自 vitest/config，以便携带 vitest 的 test 配置段类型
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // React 插件：负责 JSX 转换与开发期快速刷新
  plugins: [react()],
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
