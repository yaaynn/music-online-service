// 应用设置接口：离线模式与自动加载歌词两个运行时开关。
// 设置由后端持久化，修改后立即对歌词搜索/自动加载生效。
import { api } from './client'

// 与后端 internal/settings.Settings 字段一一对应
export interface AppSettings {
  offlineMode: boolean
  autoLoadLyrics: boolean
}

// 读取当前设置
export function fetchSettings(): Promise<AppSettings> {
  return api<AppSettings>('/api/settings')
}

// 覆盖保存设置（界面每次提交完整对象）
export function updateSettings(next: AppSettings): Promise<AppSettings> {
  return api<AppSettings>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(next),
  })
}
