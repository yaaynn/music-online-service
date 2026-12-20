// 歌词桥接类型：桌面歌词页与歌词设置页共用同一份 preload API 定义。
// 两个页面各写一份 declare global 会导致同名属性类型冲突，因此集中在此声明。
import type { DesktopLyricsPayload } from './desktop'

// 布局方向：水平长条（现状）/ 垂直竖排（歌词卡片旋转 90°）
export type LyricsOrientation = 'horizontal' | 'vertical'

// 播放控制命令：歌词窗只允许发送这三类，主进程侧还会再做一次白名单校验
export type LyricsCommand = 'prev' | 'next' | 'toggle'

// 歌词外观设置：字段与主进程 lyrics-settings.cjs 的默认值一一对应
export interface LyricsConfig {
  // 字号（px），主进程限制在 12~200
  fontSize: number
  // 字体族预设，具体字体栈由渲染页映射
  fontFamily: 'system' | 'pingfang' | 'songti' | 'kaiti'
  // 当前行字重
  fontWeight: 'normal' | 'bold'
  // 歌词颜色预设：未唱/已唱由渲染页换算为对应的半透明与实色
  color: 'white' | 'yellow' | 'pink' | 'cyan'
  // 歌词对齐方式
  align: 'left' | 'center' | 'right'
  // 整窗不透明度（0.4~1）
  opacity: number
  // 显示项开关：标题、翻译、下一行、时间
  showTitle: boolean
  showTranslation: boolean
  showNext: boolean
  showTime: boolean
  // 窗口是否置顶
  alwaysOnTop: boolean
  // 布局方向
  orientation: LyricsOrientation
}

// 渲染载荷：播放字段由主窗口推送，窗口侧配置由主进程补充
export type LyricsRenderPayload = DesktopLyricsPayload & {
  // 兼容旧字段：字号（新代码统一读 config.fontSize）
  fontSize?: number
  // 当前是否处于点击穿透状态
  clickThrough?: boolean
  // 当前布局方向
  orientation?: LyricsOrientation
  // 完整的外观配置
  config?: LyricsConfig
}

// 预加载脚本暴露的白名单 API；Web 环境为 undefined
export interface LyricsDesktopApi {
  // 订阅主进程推送的渲染载荷；返回取消订阅函数
  onRender: (callback: (payload: LyricsRenderPayload) => void) => () => void
  // 请求切换点击穿透（主进程校验发送方必须是歌词窗）
  toggleClickThrough: () => void
  // 发送播放控制命令（上一首/下一首/播放暂停）
  sendCommand: (command: LyricsCommand) => void
  // 请求打开独立歌词设置窗口
  openSettings: () => void
  // 穿透模式下临时暂停/恢复整窗鼠标穿透：
  // 指针进入工具栏时暂停，使用户能点击「取消穿透」；离开后立即恢复
  setMousePassthrough: (ignore: boolean) => void
  // 手动拖动窗口：按下锚点记录屏幕坐标，移动时按偏移量移动窗口，松开结束。
  // 渲染层用事件实现，保证锚点有悬停/按下反馈，且穿透模式下也能拖动
  startWindowDrag: (screenX: number, screenY: number) => void
  moveWindowDrag: (screenX: number, screenY: number) => void
  endWindowDrag: () => void
  // 读取当前歌词设置
  getSettings: () => Promise<LyricsConfig>
  // 提交部分设置；返回归一化后的完整配置（调用方被拒绝时返回 null）
  updateSettings: (patch: Partial<LyricsConfig>) => Promise<LyricsConfig | null>
  // 打开独立歌词搜索窗；无当前曲目时主进程直接忽略
  openSearch: () => void
  // 歌词搜索窗绑定/解绑后请求主窗口刷新歌词
  refreshLyrics: () => void
  // 关闭当前歌词搜索窗（只对搜索窗自身生效）
  closeWindow: () => void
}

declare global {
  interface Window {
    // 可选：仅歌词窗/设置窗由 preload 注入，Web 环境为 undefined
    lyricsDesktop?: LyricsDesktopApi
  }
}
