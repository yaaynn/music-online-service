// 图标生成脚本：从 public/logo.svg 生成 electron-builder 所需的全套图标。
// 依赖 macOS 自带工具：qlmanage（把 SVG 渲染成 PNG）、sips（缩放）、iconutil（打包 icns）。
// 用法：pnpm icons
import { execFileSync } from 'node:child_process'
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 脚本位于 frontend/scripts，向上取到 frontend 根目录
const scriptDir = dirname(fileURLToPath(import.meta.url))
const frontendDir = resolve(scriptDir, '..')
const buildDir = join(frontendDir, 'build')
const svgPath = join(frontendDir, 'public', 'logo.svg')

// 调用外部命令并吞掉输出：失败时抛出带命令名的错误，便于定位是哪个工具缺失
function run(command, args) {
  try {
    execFileSync(command, args, { stdio: 'ignore' })
  } catch (err) {
    throw new Error(`执行 ${command} 失败：${err.message}`)
  }
}

// 把 SVG 渲染为 1024×1024 PNG：
// qlmanage 按 SVG 的 width/height 决定画布，因此先把 64 的尺寸替换成 1024，
// 否则图标只会缩在画布左上角。
// qlmanage 会在圆角矩形外补白底，渲染后再按 SVG 的圆角范围抠成透明，避免 Dock 出现白方块。
function renderMaster(tmpDir) {
  const svg = readFileSync(svgPath, 'utf8').replace('width="64" height="64"', 'width="1024" height="1024"')
  const scaledSvg = join(tmpDir, 'logo-1024.svg')
  writeFileSync(scaledSvg, svg)
  run('qlmanage', ['-t', '-s', '1024', '-o', tmpDir, scaledSvg])
  const master = join(tmpDir, 'logo-1024.svg.png')
  transparentize(master)
  return master
}

// 清除 qlmanage 补的白色背景：按 SVG 的圆角矩形（x=4 y=4 56×56 rx=16）生成遮罩，
// 只保留圆角矩形内部的像素，外部统一设为完全透明。
function transparentize(file) {
  const script = [
    'import sys',
    'from PIL import Image, ImageDraw',
    'src, dest = sys.argv[1], sys.argv[2]',
    'im = Image.open(src).convert("RGBA")',
    'w, h = im.size',
    'scale = w / 64.0',
    'mask = Image.new("L", (w, h), 0)',
    'draw = ImageDraw.Draw(mask)',
    'x, y = 4 * scale, 4 * scale',
    'size, radius = 56 * scale, 16 * scale',
    'draw.rounded_rectangle([x, y, x + size, y + size], radius=radius, fill=255)',
    'im.putalpha(mask)',
    'im.save(dest)',
  ].join('\n')
  try {
    // 传入 src 与 dest 两个参数；dest 覆盖原文件，后续 resize 直接读取透明主图
    execFileSync('python3', ['-c', script, file, file], { stdio: 'ignore' })
  } catch (err) {
    throw new Error(`去除图标白底失败：${err.message}（需要 python3 与 Pillow）`)
  }
}

// 用 sips 把主图缩放到指定尺寸并写到目标路径
function resize(master, size, dest) {
  run('sips', ['-z', String(size), String(size), master, '--out', dest])
}

// 生成 macOS iconset：文件名必须符合 iconutil 的约定（1x / 2x 成对）
function buildIconset(master, iconsetDir) {
  mkdirSync(iconsetDir, { recursive: true })
  const entries = [
    [16, 'icon_16x16.png'],
    [32, 'icon_16x16@2x.png'],
    [32, 'icon_32x32.png'],
    [64, 'icon_32x32@2x.png'],
    [128, 'icon_128x128.png'],
    [256, 'icon_128x128@2x.png'],
    [256, 'icon_256x256.png'],
    [512, 'icon_256x256@2x.png'],
    [512, 'icon_512x512.png'],
    [1024, 'icon_512x512@2x.png'],
  ]
  for (const [size, name] of entries) {
    resize(master, size, join(iconsetDir, name))
  }
}

// 生成 Linux 用 PNG 集合：electron-builder 约定 `build/icons/<宽>x<高>.png`
function buildLinuxIcons(master) {
  const iconsDir = join(buildDir, 'icons')
  rmSync(iconsDir, { recursive: true, force: true })
  mkdirSync(iconsDir, { recursive: true })
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
    resize(master, size, join(iconsDir, `${size}x${size}.png`))
  }
}

// 手工封装 ICO：Windows Vista+ 支持在 ICO 中直接存放 PNG 数据，
// 因此无需额外安装 ImageMagick。每个条目 16 字节目录 + PNG 原始字节。
function buildIco(images) {
  const headerSize = 6
  const entrySize = 16
  let offset = headerSize + entrySize * images.length
  const header = Buffer.alloc(headerSize)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(images.length, 4)

  const entries = images.map(({ size, data }) => {
    const entry = Buffer.alloc(entrySize)
    // 宽高为 0 表示 256（ICO 目录项的字段只有 1 字节）
    entry.writeUInt8(size >= 256 ? 0 : size, 0)
    entry.writeUInt8(size >= 256 ? 0 : size, 1)
    entry.writeUInt8(0, 2) // 调色板数量
    entry.writeUInt8(0, 3) // reserved
    entry.writeUInt16LE(1, 4) // color planes
    entry.writeUInt16LE(32, 6) // 位深：RGBA
    entry.writeUInt32LE(data.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += data.length
    return entry
  })

  return Buffer.concat([header, ...entries, ...images.map((image) => image.data)])
}

// 生成 Windows ICO：覆盖资源管理器与任务栏常见尺寸
function buildWindowsIcon(master, tmpDir) {
  const images = []
  for (const size of [16, 24, 32, 48, 64, 128, 256]) {
    const file = join(tmpDir, `ico-${size}.png`)
    resize(master, size, file)
    images.push({ size, data: readFileSync(file) })
  }
  writeFileSync(join(buildDir, 'icon.ico'), buildIco(images))
}

// 主流程：渲染 → 生成 icns / ico / Linux PNG → 拷贝 512 主图供开发期 Dock 使用
function main() {
  mkdirSync(buildDir, { recursive: true })
  const tmpDir = mkdtempSync(join(tmpdir(), 'mos-icons-'))
  try {
    const master = renderMaster(tmpDir)

    // macOS：iconset → icon.icns
    const iconsetDir = join(buildDir, 'icon.iconset')
    rmSync(iconsetDir, { recursive: true, force: true })
    buildIconset(master, iconsetDir)
    run('iconutil', ['-c', 'icns', iconsetDir, '-o', join(buildDir, 'icon.icns')])

    buildLinuxIcons(master)
    buildWindowsIcon(master, tmpDir)

    // 开发模式 Dock 图标与 Windows 窗口图标直接使用 512 PNG
    resize(master, 512, join(buildDir, 'icon.png'))

    // 生成完的中间 iconset 不再需要；保留 icns/ico/png/icons 供 electron-builder 使用
    rmSync(iconsetDir, { recursive: true, force: true })
    console.log('图标已生成：build/icon.icns、build/icon.ico、build/icon.png、build/icons/')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

main()
