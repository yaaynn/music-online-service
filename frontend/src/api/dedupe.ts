// 去重工具接口封装与类型定义：
// 扫描接口以 NDJSON 流式返回进度与最终结果（不能复用 api()，后者假设响应是一个完整 JSON），
// 移动接口返回逐项执行结果。字段名与后端 internal/dedupe 的 json tag 一一对应。
import { ApiError, api, refreshSession, UNAUTHORIZED_EVENT } from './client'
import type { MediaInfo } from './files'

// 重复组中的单个文件
export interface DedupeFile {
  path: string            // 虚拟相对路径（与文件页/播放接口一致）
  name: string            // 文件名
  size: number            // 字节数
  modTime: string         // 修改时间（RFC3339）
  readOnly: boolean       // 位于只读库时为 true（仅作来源标记：库内文件可移动，但不能上传）
  media: MediaInfo | null // 音频标签（无标签时后端返回 null）
  hash: string            // SHA-256（小写十六进制）
}

// 内容完全相同的一组文件（至少 2 个）
export interface DedupeGroup {
  hash: string
  size: number
  files: DedupeFile[]
}

// 扫描汇总统计
export interface DedupeSummary {
  groupCount: number       // 重复组数
  duplicateFiles: number   // 每组保留一份后多余的文件数
  reclaimableBytes: number // 多余文件的总字节数
  scannedFiles: number     // 收集到的音频文件数
  hashedFiles: number      // 实际计算哈希的文件数
  elapsedMs: number        // 扫描耗时（毫秒）
}

// 单个文件在收集/哈希阶段的失败记录（不影响整次扫描）
export interface DedupeScanError {
  path: string
  message: string
}

// 扫描完整结果
export interface DedupeScanResult {
  groups: DedupeGroup[]
  summary: DedupeSummary
  errors: DedupeScanError[]
}

// 扫描进度事件：walking 阶段 scanned 为当前已收集数；
// hashing 阶段 scanned 为收集总数，total 为需要校验的文件数，hashed 为已完成校验数
export interface DedupeScanProgress {
  phase: 'walking' | 'hashing'
  total: number
  scanned: number
  hashed: number
  current: string
}

// 扫描参数：path 为空表示存储根；includeLibraries 仅在 path 为空时生效
export interface DedupeScanOptions {
  path?: string
  includeLibraries?: boolean
  minSize?: number // 小于该字节数的文件跳过
}

// 扫描回调：onProgress 接收流式进度；signal 用于取消请求
export interface DedupeScanHandlers {
  onProgress?: (progress: DedupeScanProgress) => void
  signal?: AbortSignal
}

// 扫描流 error 事件抛出该错误：HTTP 状态已是 200，没有可用的状态码
export class ScanStreamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScanStreamError'
  }
}

// 流式响应中的单行事件（仅本模块内部使用）
type DedupeScanEvent =
  | { type: 'progress'; phase?: string; total?: number; scanned?: number; hashed?: number; current?: string }
  | { type: 'done'; result?: DedupeScanResult }
  | { type: 'error'; message?: string }

// 是否由主动取消（AbortController.abort）引发：此类失败应展示「已取消」而非网络异常
export function isScanAborted(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError'
}

// 读取非 2xx 响应体中的中文错误消息，并复用 api() 的 401 广播约定
async function responseError(res: Response): Promise<ApiError> {
  let message = `请求失败（${res.status}）`
  try {
    const data: unknown = await res.json()
    if (
      typeof data === 'object' && data !== null &&
      typeof (data as { error?: unknown }).error === 'string'
    ) {
      message = (data as { error: string }).error
    }
  } catch {
    // 错误体不是合法 JSON，保留默认文案
  }
  // 401 意味着登录态无法恢复：广播事件让 AuthContext 清除登录态
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
  }
  return new ApiError(res.status, message)
}

// 扫描重复文件：fetch 流式读取 NDJSON，逐行回调进度；以 done 事件的结果作为返回值。
// 401 时用刷新令牌续期并重放一次（原请求无副作用），随后才视为失败。
export async function scanDuplicates(
  opts: DedupeScanOptions = {},
  handlers: DedupeScanHandlers = {},
): Promise<DedupeScanResult> {
  // 仅拼接非空参数，保持 URL 干净（后端对缺省参数按默认值处理）
  const query = new URLSearchParams()
  if (opts.path) query.set('path', opts.path)
  if (opts.includeLibraries) query.set('libraries', '1')
  if (opts.minSize && opts.minSize > 0) query.set('minSize', String(opts.minSize))
  const url = `/api/tools/dedupe/scan${query.size > 0 ? `?${query}` : ''}`

  // allowRefresh：401 后重放只允许一次，避免无限循环
  const run = async (allowRefresh: boolean): Promise<DedupeScanResult> => {
    const res = await fetch(url, { credentials: 'same-origin', signal: handlers.signal })
    if (res.status === 401 && allowRefresh && await refreshSession()) {
      return run(false)
    }
    if (!res.ok) throw await responseError(res)
    // 浏览器不支持流式读取时退回明确提示，而不是静默拿到空结果
    if (res.body === null) throw new ScanStreamError('当前浏览器不支持流式响应')

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = '' // 尚未凑齐一整行的残余字节
    // 用对象承载跨回调的结果：直接使用局部变量会被 TS 的控制流分析误判为恒为 null
    const state: { result: DedupeScanResult | null; error: string } = { result: null, error: '' }

    // 解析单行 NDJSON：忽略空行与无法解析的行（截断或杂讯不应让整次扫描失败）
    const consumeLine = (line: string) => {
      const trimmed = line.trim()
      if (trimmed === '') return
      let event: DedupeScanEvent
      try {
        event = JSON.parse(trimmed) as DedupeScanEvent
      } catch {
        return
      }
      if (event.type === 'progress') {
        handlers.onProgress?.({
          phase: event.phase === 'walking' ? 'walking' : 'hashing',
          total: event.total ?? 0,
          scanned: event.scanned ?? 0,
          hashed: event.hashed ?? 0,
          current: event.current ?? '',
        })
        return
      }
      if (event.type === 'done' && event.result) {
        state.result = event.result
        return
      }
      if (event.type === 'error') {
        state.error = event.message ?? '扫描失败'
      }
    }

    // 逐块读取：只按换行切分，跨块的行留在 buffer 中等待下一块
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        consumeLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    }
    // flush 解码器尾部并处理最后一行（后端通常以换行结尾，此处兼容无换行的情况）
    buffer += decoder.decode()
    consumeLine(buffer)

    if (state.error !== '') throw new ScanStreamError(state.error)
    if (state.result === null) throw new ScanStreamError('扫描未返回结果')
    return state.result
  }

  return run(true)
}

// 待移动的一项：hash 为扫描时该文件的 SHA-256，keepPath 为同组保留文件（后端会二次校验）
export interface DedupeMoveItem {
  path: string
  hash: string
  keepPath: string
}

// 移动请求：backupDir 为相对存储根的备份目录
export interface DedupeMoveRequest {
  backupDir: string
  items: DedupeMoveItem[]
}

// 单项移动结果
export interface DedupeMovedItem {
  path: string
  ok: boolean
  finalPath?: string
  error?: string
}

// 移动汇总结果
export interface DedupeMoveResult {
  backupDir: string
  manifestPath: string
  okCount: number
  freedBytes: number
  results: DedupeMovedItem[]
}

// 执行移动：结构性错误以 4xx 抛出 ApiError，逐项失败放在 results 中随 200 返回
export function moveDuplicates(req: DedupeMoveRequest): Promise<DedupeMoveResult> {
  return api<DedupeMoveResult>('/api/tools/dedupe/move', {
    method: 'POST',
    body: JSON.stringify(req),
  })
}
