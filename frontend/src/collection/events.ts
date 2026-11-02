// 歌单与收藏的数据变更广播：任一标签页或设备完成变更后，通知已打开的页面重新拉取。
// 两类信号各自独立（本页事件名与跨标签页信标互不相同），歌单变更不会触发收藏刷新。
// 三条通知通道由 shared/changeSignal 统一实现；本页操作用 skipLocal 避免重复请求。
import { createChangeSignal } from '../shared/changeSignal'

// 歌单变更：新建/重命名/删除歌单、加曲、移曲
const playlistsSignal = createChangeSignal('mos:playlists-changed-at', 'playlists-changed')

// 收藏变更：歌曲/专辑/歌手的收藏与取消收藏
const favoritesSignal = createChangeSignal('mos:favorites-changed-at', 'favorites-changed')

// 广播歌单数据已变更；本页已就地刷新时传 { skipLocal: true }
export const notifyPlaylistsChanged = playlistsSignal.notify

// 订阅歌单变更：跨标签页 storage 与聚焦补刷都会触发 handler
export const usePlaylistsChanged = playlistsSignal.useChanged

// 广播收藏数据已变更；收藏 Provider 自身乐观更新后传 { skipLocal: true }
export const notifyFavoritesChanged = favoritesSignal.notify

// 订阅收藏变更：其他标签页与跨设备聚焦时重新拉取收藏
export const useFavoritesChanged = favoritesSignal.useChanged
