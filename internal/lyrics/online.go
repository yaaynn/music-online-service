// 在线歌词来源：
//   - LRCLIB（https://lrclib.net）提供原文歌词（同步/非同步），免 API Key；
//     按官方要求携带可识别的 User-Agent，并做串行限流；
//   - 网易云音乐公共接口提供翻译歌词（tlyric）；该接口非官方，可能限流或改版，
//     失败时只降级为「无翻译」，不影响原文。
// 两个来源都只在用户勾选「在线搜索」或主动绑定时调用，播放过程中不会自动联网。
package lyrics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// userAgent 是 LRCLIB 要求的客户端标识（应用名 + 版本）。
const userAgent = "music-online-service/0.1 (local desktop app)"

// lrclibRecord 是 LRCLIB 歌词记录的字段子集。
type lrclibRecord struct {
	ID           int     `json:"id"`
	TrackName    string  `json:"trackName"`
	ArtistName   string  `json:"artistName"`
	AlbumName    string  `json:"albumName"`
	Duration     float64 `json:"duration"`
	Instrumental bool    `json:"instrumental"`
	PlainLyrics  string  `json:"plainLyrics"`
	SyncedLyrics string  `json:"syncedLyrics"`
}

// neteaseSong 是网易云搜索结果的字段子集。
type neteaseSong struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	Duration int64  `json:"duration"` // 毫秒
	Artists  []struct {
		Name string `json:"name"`
	} `json:"artists"`
	Album struct {
		Name string `json:"name"`
	} `json:"album"`
}

// waitTurn 串行化在线请求并保证最小间隔：
// LRCLIB 要求客户端逐个发送并留出间隔，网易云对高频请求也容易限流。
func (s *Service) waitTurn(ctx context.Context) error {
	s.throttle.Lock()
	defer s.throttle.Unlock()
	if s.lastRequest.IsZero() {
		s.lastRequest = time.Now()
		return nil
	}
	wait := s.minInterval - time.Since(s.lastRequest)
	if wait > 0 {
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	s.lastRequest = time.Now()
	return nil
}

// fetchJSON 发起 GET 请求并解析 JSON；状态码非 200 时返回带状态码的错误。
func (s *Service) fetchJSON(ctx context.Context, rawURL string, headers map[string]string, out any) error {
	if err := s.waitTurn(ctx); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgent)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	// 限制读取上限，避免异常响应把内存打满
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("解析响应: %w", err)
	}
	return nil
}

// lrclibSearch 按歌名/歌手搜索 LRCLIB；q 为空时改用元数据检索。
// 返回可选结果（最多 limit 条），无匹配时返回空切片。
func (s *Service) lrclibSearch(ctx context.Context, title, artist, q string, limit int) ([]lrclibRecord, error) {
	values := url.Values{}
	if strings.TrimSpace(title) != "" {
		values.Set("track_name", strings.TrimSpace(title))
	}
	if strings.TrimSpace(artist) != "" {
		values.Set("artist_name", strings.TrimSpace(artist))
	}
	if strings.TrimSpace(q) != "" {
		values.Set("q", strings.TrimSpace(q))
	}
	if len(values) == 0 {
		return nil, errors.New("缺少搜索条件")
	}
	var records []lrclibRecord
	if err := s.fetchJSON(ctx, s.lrclibBase+"/api/search?"+values.Encode(), nil, &records); err != nil {
		return nil, err
	}
	if len(records) > limit {
		records = records[:limit]
	}
	return records, nil
}

// lrclibGet 按 LRCLIB 记录 ID 取回完整歌词。
func (s *Service) lrclibGet(ctx context.Context, id int) (lrclibRecord, error) {
	var rec lrclibRecord
	err := s.fetchJSON(ctx, s.lrclibBase+"/api/get/"+strconv.Itoa(id), nil, &rec)
	return rec, err
}

// neteaseHeaders 是网易云公共接口所需的请求头（缺少 Referer 常被拒绝）。
func neteaseHeaders() map[string]string {
	return map[string]string{
		"Referer": "https://music.163.com/",
		"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
			"(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
	}
}

// neteaseSearch 按「歌名 + 歌手」搜索网易云，返回候选歌曲。
func (s *Service) neteaseSearch(ctx context.Context, title, artist string) ([]neteaseSong, error) {
	values := url.Values{}
	values.Set("s", strings.TrimSpace(title+" "+artist))
	values.Set("type", "1")
	values.Set("limit", "5")
	values.Set("offset", "0")
	rawURL := s.neteaseBase + "/api/search/get/web?" + values.Encode()
	var resp struct {
		Result struct {
			Songs []neteaseSong `json:"songs"`
		} `json:"result"`
	}
	if err := s.fetchJSON(ctx, rawURL, neteaseHeaders(), &resp); err != nil {
		return nil, err
	}
	return resp.Result.Songs, nil
}

// neteaseTranslation 尝试为指定歌曲取回翻译歌词：
//   - 优先选择时长与本地文件相差不超过 5 秒的候选（时长为 0 时退化为取第一条）；
//   - 没有 tlyric 或只有元信息行时返回空串，表示无翻译。
func (s *Service) neteaseTranslation(ctx context.Context, title, artist string, duration float64) (string, error) {
	songs, err := s.neteaseSearch(ctx, title, artist)
	if err != nil || len(songs) == 0 {
		return "", err
	}
	picked := songs[0]
	if duration > 0 {
		found := false
		for _, song := range songs {
			diff := float64(song.Duration)/1000 - duration
			if diff < 0 {
				diff = -diff
			}
			if diff <= 5 {
				picked = song
				found = true
				break
			}
		}
		// 时长全部不匹配时不贸然套用翻译，避免张冠李戴
		if !found {
			return "", nil
		}
	}
	rawURL := s.neteaseBase + "/api/song/lyric?id=" + strconv.FormatInt(picked.ID, 10) + "&lv=-1&tv=-1&kv=-1"
	var resp struct {
		Translation struct {
			Lyric string `json:"lyric"`
		} `json:"tlyric"`
	}
	if err := s.fetchJSON(ctx, rawURL, neteaseHeaders(), &resp); err != nil {
		return "", err
	}
	text := strings.TrimSpace(resp.Translation.Lyric)
	// 只有元信息（[by:] 等）视为没有翻译；具体歌词行交给 ParseLRC 判断
	if text == "" {
		return "", nil
	}
	return text, nil
}
