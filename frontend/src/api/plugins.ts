// 插件管理接口：列表、启停、配置、日志与动作执行。
// 插件页面（sandbox iframe）本身不能访问这些接口，动作由父页面代为调用。
import { api } from './client'

// 配置字段类型，与后端 manifest 声明一致
export type PluginFieldType = 'string' | 'bool' | 'number'

// 插件动作
export interface PluginAction {
  id: string
  name: string
  description: string
}

// 配置项声明与当前值
export interface PluginConfigField {
  key: string
  label: string
  type: PluginFieldType
  description: string
  default: unknown
  value: unknown
}

// 插件信息
export interface PluginInfo {
  id: string
  name: string
  version: string
  description: string
  author: string
  enabled: boolean
  permissions: string[]
  allowedHosts: string[]
  hasUI: boolean
  actions: PluginAction[]
  config: PluginConfigField[]
}

// 运行日志
export interface PluginLog {
  time: string
  level: 'info' | 'warn' | 'error' | string
  message: string
}

// 读取插件列表
export async function fetchPlugins(): Promise<PluginInfo[]> {
  const data = await api<{ plugins: PluginInfo[] | null }>('/api/plugins')
  return data.plugins ?? []
}

// 读取单个插件详情
export function fetchPlugin(id: string): Promise<PluginInfo> {
  return api<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}`)
}

// 启用或停用插件，返回更新后的信息
export function setPluginEnabled(id: string, enabled: boolean): Promise<PluginInfo> {
  return api<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, {
    method: 'POST',
  })
}

// 保存插件配置（提交完整字段集合）
export function savePluginConfig(id: string, values: Record<string, unknown>): Promise<PluginInfo> {
  return api<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/config`, {
    method: 'PUT',
    body: JSON.stringify({ values }),
  })
}

// 读取插件最近日志
export async function fetchPluginLogs(id: string): Promise<PluginLog[]> {
  const data = await api<{ logs: PluginLog[] | null }>(`/api/plugins/${encodeURIComponent(id)}/logs`)
  return data.logs ?? []
}

// 执行插件动作；input 会原样作为 input 字段下发给插件
export async function runPluginAction<T = unknown>(
  id: string,
  action: string,
  input: Record<string, unknown>,
): Promise<T> {
  const data = await api<{ ok: boolean; data: T }>(
    `/api/plugins/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  )
  return data.data
}
