// 打包前同步内置前端：把仓库根目录的前端构建产物复制到客户端目录，
// 让 Electron 内置一份可本地加载的页面（/api 由主进程的本地服务转发）。
//
// 必须在 electron-builder 读取 files 之前完成，因此挂在 beforePack 上。
const fs = require('node:fs')
const path = require('node:path')

module.exports = async function syncDist(context) {
  // beforePack 的上下文里没有 appDir，项目目录要从 packager 取（frontend/）
  const appDir = context.packager.projectDir
  const source = path.resolve(appDir, '..', 'web', 'dist')
  const target = path.resolve(appDir, 'dist')

  const indexFile = path.join(source, 'index.html')
  if (!fs.existsSync(indexFile)) {
    throw new Error(`前端产物不存在：${source}，请先执行 pnpm build`)
  }
  // 仓库里提交的是占位入口页，直接打包会导致客户端内置一个空白页面
  const html = fs.readFileSync(indexFile, 'utf8')
  if (!html.includes('<div id="root"></div>')) {
    throw new Error('前端产物是占位页，请先执行 pnpm build 再打包客户端')
  }

  // 全量覆盖：避免旧构建残留的资源被打进包里
  fs.rmSync(target, { recursive: true, force: true })
  fs.cpSync(source, target, { recursive: true })
  console.log(`已同步内置前端：${source} -> ${target}`)
}
