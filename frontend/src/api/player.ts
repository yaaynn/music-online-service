// 跨设备播放状态接口封装：与后端 internal/playback 的 JSON 字段一一对应。
// 读取结果不做类型断言，交给 player/state 的 parsePlayerState 校验后再使用。
import { api } from './client'
import type { PlayMode, Track } from '../player/state'

// 完整快照写入入参（revision 由服务端维护，不随请求提交）
export interface PlayerStateInput {
  queue: Track[]
  index: number
  mode: PlayMode
  position: number
}

// 进度上报入参：index 与 path 用于服务端确认仍是同一首
export interface PlayerPositionInput {
  index: number
  path: string
  position: number
}

// 读取当前用户的播放快照；返回值可能是任意 JSON，由调用方校验
export function fetchPlayerState(): Promise<unknown> {
  return api<unknown>('/api/player')
}

// 覆盖写入完整快照，返回服务端递增后的 revision
export function putPlayerState(input: PlayerStateInput): Promise<{ revision: number }> {
  return api<{ revision: number }>('/api/player', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

// 只上报进度；服务端当前曲已变化时 updated 为 false，不报错
export function putPlayerPosition(input: PlayerPositionInput): Promise<{ updated: boolean }> {
  return api<{ updated: boolean }>('/api/player/position', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}
