// Package media 提供音频媒体相关能力：
// 媒体类型定义（本文件）、标签解析与缓存（任务 11）、流式播放与封面（任务 10）。
package media

// MediaInfo 描述一个音频文件的媒体标签信息，
// 用于目录浏览响应条目的 media 字段（字段名已由 API 契约锁定）。
type MediaInfo struct {
	Title       string  `json:"title"`       // 标题
	Artist      string  `json:"artist"`      // 艺术家
	Album       string  `json:"album"`       // 专辑
	TrackNumber int     `json:"trackNumber"` // 曲目序号（取自标签 TRCK 等）；0 表示未知
	HasCover    bool    `json:"hasCover"`    // 是否内嵌封面图
	Duration    float64 `json:"duration"`    // 时长（秒）；0 表示未知或格式暂不支持
}
