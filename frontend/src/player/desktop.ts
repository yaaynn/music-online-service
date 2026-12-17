// 桌面桥接：仅在 Electron 壳内（window.mosDesktop 存在）把当前曲目与歌词行推送给主进程；
// Web 端不请求歌词、不挂定时器，行为与接入前完全一致
import { useCallback, useEffect, useRef, useState } from 'react'
import type { LyricLine } from '../api/media'
import { fetchLyrics } from '../api/media'
import { usePlayer } from './PlayerContext'
import { lineEndTime, lineProgress, translationAt } from './lyricsTiming'
import { subscribeLyricsChanged } from './lyricsEvents'
import type { Compat } from '../version/compat'

// 推送给主进程的载荷形状（桌面歌词窗消费）
export interface DesktopLyricsPayload {
  // 当前曲目的虚拟路径：桌面歌词窗用它打开歌词搜索
  path: string
  title: string
  artist: string
  album: string
  position: number
  duration: number
  playing: boolean
  currentLyric: string
  nextLyric: string
  // 当前行对应翻译；无翻译或翻译行数不匹配时为空串
  currentTranslation: string
  // 当前行卡拉 OK 填充比例（0~1）；无同步歌词或未进入首行时为 0
  lineProgress: number
}

// 桌面客户端版本信息：由 preload 同步注入，供版本门禁协商
export interface DesktopVersionInfo {
  // 客户端产品版本，例如 0.1.3
  appVersion: string
  // 客户端协议三元组
  compat: Compat
  // 客户端原生能力清单（证书信任、服务器设置、桌面歌词等）
  capabilities: string[]
}

// 预加载脚本暴露的桌面能力：只含白名单方法，不含任何 Node 能力
export interface MosDesktopApi {
  isDesktop: true
  // 旧版 preload 没有该字段时，前端按“客户端过旧”提示
  versionInfo?: DesktopVersionInfo
  updateLyrics(payload: DesktopLyricsPayload): void
  toggleLyricsWindow(): void
  // 订阅歌词窗转发的播放控制命令；返回取消订阅函数。
  // 可选：旧版 preload 未提供该方法时桥接自动跳过
  onPlayerCommand?: (callback: (command: 'prev' | 'next' | 'toggle') => void) => () => void
  // 查询桌面歌词窗当前是否可见：主窗口刷新后回填「词」按钮状态
  getLyricsWindowState?: () => Promise<boolean>
  // 订阅桌面歌词窗显隐变化；返回取消订阅函数
  onLyricsWindowState?: (callback: (visible: boolean) => void) => () => void
  // 订阅歌词变更（如桌面歌词搜索窗完成绑定）；返回取消订阅函数
  onLyricsChanged?: (callback: () => void) => () => void
  // 读取客户端当前连接的服务器地址（设置页回填）；可选：旧版 preload 未提供
  getServerUrl?: () => Promise<string>
  // 保存服务器地址：主进程归一化为纯 origin 后持久化并重载主窗口。
  // 页面可能在响应到达前就被重载，因此返回值只用于展示错误
  setServerUrl?: (url: string) => Promise<ServerUrlResult>
  // 恢复正常配置的默认服务器地址 http://localhost:8080
  resetServerUrl?: () => Promise<ServerUrlResult>
  // 测试服务器地址是否可访问（只探测、不保存）；返回可直接展示的结论
  testServerUrl?: (url: string) => Promise<ServerTestResult>
  // 读取应用内已信任的服务器证书（按 origin + SHA-256 指纹固定）
  listTrustedCertificates?: () => Promise<TrustedCertificate[]>
  // 撤销某个地址的证书信任；只改客户端本地记录，不影响系统钥匙串
  revokeTrustedCertificate?: (origin: string) => Promise<CertificateRevokeResult>
  // 本地状态存储：桌面端经主进程写入 userData 文件，跨启动保留；
  // 可选：旧版 preload 未提供时回退 localStorage
  localState?: {
    get(key: string): string | null
    set(key: string, value: string): void
    remove(key: string): void
  }
}

// 服务器地址保存结果：成功时返回实际生效地址，失败时返回可直接展示的错误文案
export interface ServerUrlResult {
  ok: boolean
  url?: string
  error?: string
}

// 连接测试结果：ok 表示确认连到本音乐服务；message 含状态码或失败原因
export interface ServerTestResult {
  ok: boolean
  message: string
}

// 应用内已信任的服务器证书：按 origin + SHA-256 指纹固定
export interface TrustedCertificate {
  // 协议 + 主机 + 端口，例如 https://192.168.1.10:8080
  origin: string
  // 归一化后的 SHA-256 指纹（AA:BB:...）
  fingerprint: string
  // 证书主体与颁发者常用名
  subject: string
  issuer: string
  // 信任写入时间（ISO 字符串）
  addedAt: string
  // 证书到期时间（Unix 秒）；未知时为 0
  expiresAt: number
}

// 撤销证书信任结果
export interface CertificateRevokeResult {
  ok: boolean
  error?: string
}

declare global {
  interface Window {
    // 可选：仅 Electron 壳内由 preload 注入，Web 环境为 undefined
    mosDesktop?: MosDesktopApi
  }
}

// 进度推送间隔：500ms 兼顾桌面歌词逐字填充的平滑度与 IPC 频率
const POSITION_PUSH_INTERVAL = 500

// 二分查找当前歌词行：取最后一个 time <= position 的行；
// position 早于首行时返回 -1（与 Lyrics 组件同一规则）
function activeLineIndex(lines: LyricLine[], position: number): number {
  let low = 0
  let high = lines.length - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (lines[mid].time <= position) {
      found = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return found
}

// 桌面桥接 hook：必须在使用 PlayerProvider 的子树内调用；
// Web 端（无 mosDesktop）整个 hook 空转，不产生任何副作用
export function useDesktopBridge(): void {
  const { current, position, duration, playing, mode, prev, next, toggle } = usePlayer()
  // 特性检测：只有 preload 注入且显式标记 isDesktop 时才启用桥接
  const enabled = typeof window !== 'undefined' && window.mosDesktop?.isDesktop === true

  // 播放控制命令的最新动作：歌词窗按钮经主进程转发到这里。
  // 用 ref 持有，避免 effect 因 prev/next/toggle 的函数身份变化反复解绑重绑
  const commandActionsRef = useRef({ prev, next, toggle })
  commandActionsRef.current = { prev, next, toggle }

  // 订阅播放控制命令：歌词窗没有 PlayerProvider，所有命令都落到这一个播放器实例
  useEffect(() => {
    if (!enabled) return
    const unsubscribe = window.mosDesktop?.onPlayerCommand?.((command) => {
      const actions = commandActionsRef.current
      if (command === 'prev') actions.prev()
      else if (command === 'next') actions.next()
      else if (command === 'toggle') actions.toggle()
    })
    // 卸载/停用桥接时取消订阅，避免歌词窗命令重复触发
    return () => { unsubscribe?.() }
  }, [enabled])

  // 最新播放状态快照：异步回调（歌词响应、节流定时器）经 ref 读取最新值，避免闭包过期
  const stateRef = useRef({ current, position, duration, playing })
  stateRef.current = { current, position, duration, playing }

  // 当前曲目的同步歌词行与翻译行：path 用于校验响应是否仍属于当前曲目
  const lyricsRef = useRef<{ path: string; lines: LyricLine[]; translation: LyricLine[] } | null>(null)
  // 进度推送的尾随节流定时器句柄
  const pushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 首次渲染跳过进度定时器：初始状态由"状态变化立即推送"负责
  const skipFirstPositionRef = useRef(true)

  // 组装载荷：无当前曲时字段全部清空，供桌面歌词窗清屏
  const buildPayload = useCallback((): DesktopLyricsPayload => {
    const snapshot = stateRef.current
    const track = snapshot.current
    if (track === null) {
      return {
        path: '',
        title: '',
        artist: '',
        album: '',
        position: 0,
        duration: 0,
        playing: false,
        currentLyric: '',
        nextLyric: '',
        currentTranslation: '',
        lineProgress: 0,
      }
    }
    // 只使用与当前曲目路径一致的歌词，切换曲目瞬间不会串用上一首
    const lyrics = lyricsRef.current
    const lines = lyrics !== null && lyrics.path === track.path ? lyrics.lines : []
    // 翻译行与原文可能行数不一致（独立翻译文件常缺空白行），
    // 统一交给 translationAt 按行号/时间匹配，不能因行数不等就丢弃整份翻译
    const translations = lyrics !== null && lyrics.path === track.path ? lyrics.translation : []
    let currentLyric = ''
    let nextLyric = ''
    let currentTranslation = ''
    // 当前行的逐字填充比例：只有已进入某一行时才有意义
    let progress = 0
    if (lines.length > 0) {
      const index = activeLineIndex(lines, snapshot.position)
      if (index < 0) {
        // 早于首行：当前行为空、下一行为首行
        nextLyric = lines[0].text
      } else {
        currentLyric = lines[index].text
        nextLyric = index + 1 < lines.length ? lines[index + 1].text : ''
        currentTranslation = translationAt(translations, lines, index) ?? ''
        progress = lineProgress(
          snapshot.position,
          lines[index].time,
          lineEndTime(lines, index, snapshot.duration),
        )
      }
    }
    return {
      // 标题优先取媒体标签，缺失时回退文件名
      path: track.path,
      title: track.media?.title || track.name,
      artist: track.media?.artist ?? '',
      album: track.media?.album ?? '',
      position: snapshot.position,
      duration: snapshot.duration,
      playing: snapshot.playing,
      currentLyric,
      nextLyric,
      currentTranslation,
      lineProgress: progress,
    }
  }, [])

  // 立即推送：曲目/播放态/模式变化时调用；先取消待执行的进度推送，避免 1s 内重复
  const pushNow = useCallback(() => {
    if (pushTimerRef.current !== null) {
      clearTimeout(pushTimerRef.current)
      pushTimerRef.current = null
    }
    if (window.mosDesktop?.isDesktop !== true) return
    window.mosDesktop.updateLyrics(buildPayload())
  }, [buildPayload])

  // 歌词重新加载计数：绑定/解绑或桌面搜索窗完成后递增，触发当前曲目重新拉取
  const [lyricsReloadToken, setLyricsReloadToken] = useState(0)

  // 本地歌词变更事件（主窗口内绑定/解绑）
  useEffect(() => subscribeLyricsChanged(() => {
    setLyricsReloadToken((n) => n + 1)
  }), [])

  // 主进程转发的歌词变更（桌面歌词搜索窗绑定/解绑）
  useEffect(() => {
    if (!enabled) return
    return window.mosDesktop?.onLyricsChanged?.(() => {
      setLyricsReloadToken((n) => n + 1)
    })
  }, [enabled])

  // 当前曲变化：立即请求歌词并记入 ref；cancelled 标记丢弃旧曲的迟到响应
  useEffect(() => {
    if (!enabled) {
      lyricsRef.current = null
      return
    }
    const track = current
    if (track === null) {
      lyricsRef.current = null
      return
    }
    let cancelled = false
    // 同一首歌重新加载时保留旧歌词，避免绑定后刷新瞬间闪回空歌词
    if (lyricsRef.current?.path !== track.path) {
      lyricsRef.current = null
    }
    fetchLyrics(track.path)
      .then((result) => {
        if (cancelled) return
        // 仅同步歌词可按时间定位；静态歌词无法对齐，按无歌词处理
        const lines = result.synced ? result.lines : []
        const translation = result.synced ? (result.translation ?? []) : []
        lyricsRef.current = { path: track.path, lines, translation }
        // 歌词就绪后补推一次，暂停状态下也能让歌词窗拿到第一行；
        // 解绑后结果为空的场景也要推送，桌面歌词才会清空
        pushNow()
      })
      .catch(() => {
        if (cancelled) return
        // 歌词请求失败视为无歌词，不抛错、不阻断曲目信息推送
        lyricsRef.current = { path: track.path, lines: [], translation: [] }
        pushNow()
      })
    return () => {
      cancelled = true
    }
  }, [enabled, current, pushNow, lyricsReloadToken])

  // 曲目/播放态/模式变化：立即推送（歌词可能尚未返回，先推送曲目基本信息）
  useEffect(() => {
    if (!enabled) return
    pushNow()
  }, [enabled, current, playing, mode, pushNow])

  // 进度变化：1s 尾随节流，窗口内多次变化只在尾部推送最后一次最新值
  useEffect(() => {
    if (!enabled) return
    if (skipFirstPositionRef.current) {
      skipFirstPositionRef.current = false
      return
    }
    if (pushTimerRef.current !== null) return
    pushTimerRef.current = setTimeout(() => {
      pushTimerRef.current = null
      if (window.mosDesktop?.isDesktop !== true) return
      window.mosDesktop.updateLyrics(buildPayload())
    }, POSITION_PUSH_INTERVAL)
  }, [enabled, position, buildPayload])

  // 卸载清理：丢弃待执行的推送定时器（不补发）
  useEffect(() => () => {
    if (pushTimerRef.current !== null) {
      clearTimeout(pushTimerRef.current)
      pushTimerRef.current = null
    }
  }, [])
}

// 桌面歌词窗显隐：底栏与播放页的「词」按钮据此高亮。
// 先查询一次当前状态（主窗口刷新/重新加载后也能正确回填），再订阅主进程的后续变化
export function useLyricsWindowOpen(): boolean {
  const [open, setOpen] = useState(false)
  // 与桥接 hook 同一特性检测：Web 端没有 mosDesktop，直接返回 false
  const enabled = typeof window !== 'undefined' && window.mosDesktop?.isDesktop === true

  useEffect(() => {
    if (!enabled) return
    const api = window.mosDesktop
    let cancelled = false
    // 初始查询：失败按未打开处理，不影响按钮本身可用
    api?.getLyricsWindowState?.()
      .then((visible) => {
        if (!cancelled) setOpen(visible === true)
      })
      .catch(() => {})
    // 订阅显隐变化：托盘、快捷键、歌词窗按钮等任何开关路径都会同步高亮
    const unsubscribe = api?.onLyricsWindowState?.((visible) => {
      setOpen(visible === true)
    })
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [enabled])

  return open
}
