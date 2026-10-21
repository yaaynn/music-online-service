// 统一请求客户端：自动附带 Bearer 令牌、解析后端中文错误体、广播 401 事件
// 会话令牌在 sessionStorage 中的键名（与后端 Cookie 名保持一致，便于排查）
const TOKEN_KEY = 'mos_token'

// 401 时在 window 上派发的事件名，AuthContext 监听它以清除登录态
export const UNAUTHORIZED_EVENT = 'mos:unauthorized'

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

// 保存会话令牌；传 null 表示清除
export function setToken(t: string | null): void {
  if (t === null) {
    sessionStorage.removeItem(TOKEN_KEY)
  } else {
    sessionStorage.setItem(TOKEN_KEY, t)
  }
}

// 读取当前会话令牌，未登录返回 null
export function getToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY)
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

// 通用请求：path 一律使用相对路径（开发期经 Vite 代理到后端，生产由后端同源托管）
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  // 在调用方请求头的基础上叠加认证头
  const headers = new Headers(init?.headers)
  // 已保存令牌则附加 Authorization: Bearer 头
  const token = getToken()
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  // 仅当请求体是字符串（即调用方已序列化好的 JSON）时声明 application/json，
  // 二进制分片/表单等非 JSON 体不设置
  if (typeof init?.body === 'string') {
    headers.set('Content-Type', 'application/json')
  }

  const res = await fetch(path, { ...init, headers })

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
    // 401 意味着登录态失效，广播事件让 AuthContext 清除登录态
    if (res.status === 401) {
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
    }
    throw new ApiError(res.status, message)
  }

  return res.json() as Promise<T>
}
