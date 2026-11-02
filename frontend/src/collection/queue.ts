// 收藏与歌单的曲目转换助手：
// 服务端只保存加入时的元数据快照，没有封面标记，统一以 hasCover=false 交给播放器，
// 避免播放器为每首收藏曲目尝试请求封面接口。
import type { Favorite, PlaylistItem } from '../api/collection'
import type { Track } from '../player/PlayerContext'

// 歌单条目 → 播放队列曲目
export function playlistItemToTrack(item: PlaylistItem): Track {
  return {
    path: item.path,
    name: item.name,
    media: {
      title: item.title,
      artist: item.artist,
      album: item.album,
      hasCover: false,
      duration: 0, // 服务端快照不含时长，播放器以音频元数据为准
    },
  }
}

// 收藏歌曲 → 播放队列曲目（歌曲收藏不含专辑/歌手快照，缺失字段由播放器显示占位）
export function favoriteToTrack(f: Favorite): Track {
  return {
    path: f.path,
    name: f.name,
    media: {
      title: f.title,
      artist: f.artist,
      album: f.album,
      hasCover: false,
      duration: 0, // 服务端快照不含时长，播放器以音频元数据为准
    },
  }
}
