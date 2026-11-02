// 文件变更广播：任一标签页完成文件操作（上传/重命名/移动/删除/恢复）后，
// 通知所有已打开的文件相关页面（音乐库/收藏/歌单）重新拉取数据。
// 三条通知通道（本页 window 事件 / 跨标签页 storage 信标 / 跨设备聚焦补刷）
// 由 shared/changeSignal 统一实现，本文件只声明文件数据对应的信标。
import { createChangeSignal } from '../shared/changeSignal'

// 文件变更信号：本页事件名与跨标签页信标键保持不变，兼容既有调用方
const filesSignal = createChangeSignal('mos:files-changed-at', 'files-changed')

// 广播文件数据已变更；调用方应在「有成功项」的操作完成后调用
export const notifyFilesChanged = filesSignal.notify

// 订阅文件变更：事件触发时调用 handler（通常是重新拉取当前页面数据）
export const useFilesChanged = filesSignal.useChanged
