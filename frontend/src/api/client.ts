// 统一请求客户端：依赖后端下发的 HttpOnly Cookie 维持会话，
// 访问令牌失效时自动用刷新令牌续期并重放原请求，解析后端中文错误体并广播 401 事件；
// 令牌不在 JS 可读的存储中出现，避免 XSS 直接窃取

// 401 时在 window 上派发的事件名，AuthContext 监听它以清除登录态
export const UNAUTHORIZED_EVENT = 'mos:unauthorized'

// 这些认证端点自身返回 401 时不再触发自动刷新：
// 登录失败、刷新失败都无需续期，登出失败也不应再刷新
const NO_REFRESH_PATHS = new Set(['/api/auth/login', '/api/auth/refresh', '/api/auth/logout'])

// 接口错误：携带 HTTP 状态码与后端返回的中文消息
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

// 单飞刷新：并发多个 401 时共用同一个刷新请求，
// 避免多次轮换刷新令牌导致先返回的轮换结果覆盖后返回的
let refreshInFlight: Promise<boolean> | null = null

// 调用刷新接口：成功返回 true；未登录、令牌过期或网络异常一律返回 false（不抛错）。
// 刷新成功时后端会同时下发放新的访问令牌与刷新令牌 Cookie（滑动续期）
export function refreshSession(): Promise<boolean> {
  if (refreshInFlight !== null) return refreshInFlight
  refreshInFlight = fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' })
    .then((res) => res.ok)
    .catch(() => false)
    .finally(() => {
      // 请求结束后复位，下一次 401 可重新发起刷新
      refreshInFlight = null
    })
  return refreshInFlight
}

// 各状态码的默认中文文案（错误体缺失或非法时兜底）
function defaultErrorMessage(status: number): string {
  switch (status) {
    case 400: return '请求参数错误'
    case 401: return '未登录'
    case 403: return '禁止操作'
    case 404: return '资源不存在'
    case 409: return '资源冲突'
    default: return `请求失败（${status}）`
  }
}

// 内部请求实现：allowRefresh 为 false 时禁止再次自动刷新，防止无限重试
async function request<T>(path: string, init: RequestInit | undefined, allowRefresh: boolean): Promise<T> {
  // 在调用方请求头的基础上叠加 Content-Type；
  // 认证凭证由浏览器自动携带 Cookie，无需手动设置 Authorization
  const headers = new Headers(init?.headers)
  // 仅当请求体是字符串（即调用方已序列化好的 JSON）时声明 application/json，
  // 二进制分片/表单等非 JSON 体不设置
  if (typeof init?.body === 'string') {
    headers.set('Content-Type', 'application/json')
  }

  const res = await fetch(path, { ...init, headers })

  // 访问令牌过期：先用刷新令牌续期，成功后重放原请求一次（原请求因 401 未产生副作用）
  if (res.status === 401 && allowRefresh && !NO_REFRESH_PATHS.has(path)) {
    if (await refreshSession()) {
      return request<T>(path, init, false)
    }
  }

  // 非 2xx：解析后端错误体 {"error":"中文消息"}，非法或缺失时退回状态码默认中文文案
  if (!res.ok) {
    let message = defaultErrorMessage(res.status)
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
    // 401 意味着登录态已无法通过刷新恢复，广播事件让 AuthContext 清除登录态
    if (res.status === 401) {
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
    }
    throw new ApiError(res.status, message)
  }

  return res.json() as Promise<T>
}

// 通用请求：path 一律使用相对路径（开发期经 Vite 代理到后端，生产由后端同源托管）
export function api<T>(path: string, init?: RequestInit): Promise<T> {
  return request<T>(path, init, true)
}

// 主动校验会话是否仍然有效：用于下载（<a href>）与媒体流（<audio src>）这类
// 不经过 api() 的入口——它们拿不到 401 响应，只能先经 me() 触发统一的 401 广播。
// me() 返回 401 时会自动尝试刷新令牌并重放一次，续期成功后媒体请求即可携带新 Cookie。
// 任何失败（含断网）都静默吞掉，避免影响下载/播放主流程
export async function ensureAuthorized(): Promise<void> {
  try {
    await api<{ username: string }>('/api/auth/me')
  } catch {
    // 401 已由 api() 广播 UNAUTHORIZED_EVENT；网络异常无需打扰调用方
  }
}

// 把异常转换为可直接展示的中文文案：ApiError 保留后端消息，
// 其余异常（如断网的 TypeError('Failed to fetch')）一律归一为统一中文提示
export function errorMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : '网络异常，请稍后重试'
}
