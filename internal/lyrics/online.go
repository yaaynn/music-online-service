// 在线歌词来源：
//   - LRCLIB（https://lrclib.net）：原文歌词（同步/非同步），免 API Key；
//   - 网易云音乐：原文 + 翻译（tlyric）；
//   - QQ 音乐：原文 + 翻译（trans）；
//   - 酷狗音乐：原文（hash → 歌词候选 → base64 下载）。
//
// 除 LRCLIB 外均为非官方公开接口，可能限流或改版；失败时只降级为 warning。
// 所有在线请求只在用户搜索或绑定时发生，播放过程中不会自动联网。
package lyrics

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"music-online-service/internal/media"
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
	// 离线模式的最后一道门禁：所有在线请求都会经过这里
	if s.offline() {
		return errors.New("离线模式已开启")
	}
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

// lrclibSearch 按歌名与歌手搜索 LRCLIB；两者都为空时返回错误。
// 返回可选结果（最多 limit 条），无匹配时返回空切片。
func (s *Service) lrclibSearch(ctx context.Context, title, artist string, limit int) ([]lrclibRecord, error) {
	values := url.Values{}
	if strings.TrimSpace(title) != "" {
		values.Set("track_name", strings.TrimSpace(title))
	}
	if strings.TrimSpace(artist) != "" {
		values.Set("artist_name", strings.TrimSpace(artist))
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

// neteaseLyric 按歌曲 ID 取回网易云原文与翻译歌词；任一为空时返回空串。
func (s *Service) neteaseLyric(ctx context.Context, id int64) (string, string, error) {
	rawURL := s.neteaseBase + "/api/song/lyric?id=" + strconv.FormatInt(id, 10) + "&lv=-1&tv=-1&kv=-1"
	var resp struct {
		LRC struct {
			Lyric string `json:"lyric"`
		} `json:"lrc"`
		Translation struct {
			Lyric string `json:"lyric"`
		} `json:"tlyric"`
	}
	if err := s.fetchJSON(ctx, rawURL, neteaseHeaders(), &resp); err != nil {
		return "", "", err
	}
	return strings.TrimSpace(resp.LRC.Lyric), strings.TrimSpace(resp.Translation.Lyric), nil
}

// qqSong 是 QQ 音乐搜索结果的字段子集。
type qqSong struct {
	SongMid  string
	SongName string
	Artist   string
	Album    string
	Duration float64
}

// qqHeaders 是 QQ 音乐接口所需的请求头（缺少 Referer 会返回空数据）。
func qqHeaders() map[string]string {
	return map[string]string{
		"Referer": "https://y.qq.com/",
		"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
			"(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
	}
}

// qqSearch 按「歌名 + 歌手」搜索 QQ 音乐，返回前 5 条候选。
func (s *Service) qqSearch(ctx context.Context, title, artist string) ([]qqSong, error) {
	keyword := strings.TrimSpace(title + " " + artist)
	if keyword == "" {
		return nil, errors.New("缺少搜索条件")
	}
	values := url.Values{}
	values.Set("w", keyword)
	values.Set("format", "json")
	values.Set("n", "5")
	values.Set("p", "1")
	var resp struct {
		Code int `json:"code"`
		Data struct {
			Song struct {
				List []struct {
					SongMid   string `json:"songmid"`
					SongName  string `json:"songname"`
					AlbumName string `json:"albumname"`
					Interval  int    `json:"interval"`
					Singer    []struct {
						Name string `json:"name"`
					} `json:"singer"`
				} `json:"list"`
			} `json:"song"`
		} `json:"data"`
	}
	rawURL := s.qqBase + "/soso/fcgi-bin/client_search_cp?" + values.Encode()
	if err := s.fetchJSON(ctx, rawURL, qqHeaders(), &resp); err != nil {
		return nil, err
	}
	if resp.Code != 0 {
		return nil, fmt.Errorf("接口返回 code=%d", resp.Code)
	}
	songs := make([]qqSong, 0, len(resp.Data.Song.List))
	for _, item := range resp.Data.Song.List {
		if item.SongMid == "" {
			continue
		}
		names := make([]string, 0, len(item.Singer))
		for _, singer := range item.Singer {
			names = append(names, singer.Name)
		}
		songs = append(songs, qqSong{
			SongMid:  item.SongMid,
			SongName: item.SongName,
			Artist:   strings.Join(names, "/"),
			Album:    item.AlbumName,
			Duration: float64(item.Interval),
		})
	}
	return songs, nil
}

// qqLyric 按 songmid 取回 QQ 音乐原文与翻译歌词。
func (s *Service) qqLyric(ctx context.Context, mid string) (string, string, error) {
	if strings.TrimSpace(mid) == "" {
		return "", "", errors.New("缺少歌曲标识")
	}
	values := url.Values{}
	values.Set("songmid", mid)
	values.Set("format", "json")
	values.Set("nobase64", "1")
	var resp struct {
		RetCode int    `json:"retcode"`
		Lyric   string `json:"lyric"`
		Trans   string `json:"trans"`
	}
	rawURL := s.qqBase + "/lyric/fcgi-bin/fcg_query_lyric_new.fcg?" + values.Encode()
	if err := s.fetchJSON(ctx, rawURL, qqHeaders(), &resp); err != nil {
		return "", "", err
	}
	if resp.RetCode != 0 {
		return "", "", fmt.Errorf("接口返回 retcode=%d", resp.RetCode)
	}
	// 接口可能返回 HTML 实体（如 &#39;），统一反转义后再解析
	return strings.TrimSpace(html.UnescapeString(resp.Lyric)), strings.TrimSpace(html.UnescapeString(resp.Trans)), nil
}

// kugouSong 是酷狗搜索结果的字段子集。
type kugouSong struct {
	Hash     string
	Title    string
	Artist   string
	Album    string
	Duration float64
}

// kugouSearch 按「歌名 + 歌手」搜索酷狗，返回前 5 条候选。
func (s *Service) kugouSearch(ctx context.Context, title, artist string) ([]kugouSong, error) {
	keyword := strings.TrimSpace(title + " " + artist)
	if keyword == "" {
		return nil, errors.New("缺少搜索条件")
	}
	values := url.Values{}
	values.Set("keyword", keyword)
	values.Set("page", "1")
	values.Set("pagesize", "5")
	values.Set("platform", "WebFilter")
	values.Set("format", "json")
	var resp struct {
		Status int `json:"status"`
		Data   struct {
			Lists []struct {
				FileHash   string `json:"FileHash"`
				HQFileHash string `json:"HQFileHash"`
				SongName   string `json:"SongName"`
				SingerName string `json:"SingerName"`
				AlbumName  string `json:"AlbumName"`
				Duration   int    `json:"Duration"`
			} `json:"lists"`
		} `json:"data"`
	}
	rawURL := s.kugouSearchBase + "/song_search_v2?" + values.Encode()
	if err := s.fetchJSON(ctx, rawURL, nil, &resp); err != nil {
		return nil, err
	}
	if resp.Status != 1 {
		return nil, fmt.Errorf("接口返回 status=%d", resp.Status)
	}
	songs := make([]kugouSong, 0, len(resp.Data.Lists))
	for _, item := range resp.Data.Lists {
		hash := item.FileHash
		if hash == "" {
			// 部分结果只给出高品质 hash，仍可用于歌词检索
			hash = item.HQFileHash
		}
		if hash == "" {
			continue
		}
		songs = append(songs, kugouSong{
			Hash:     hash,
			Title:    item.SongName,
			Artist:   item.SingerName,
			Album:    item.AlbumName,
			Duration: float64(item.Duration),
		})
	}
	return songs, nil
}

// kugouLyric 取回酷狗歌词：先用 hash 查候选（id + accesskey），
// 再下载 base64 编码的 LRC 并解码。
func (s *Service) kugouLyric(ctx context.Context, hash string) (string, error) {
	if strings.TrimSpace(hash) == "" {
		return "", errors.New("缺少歌曲标识")
	}
	var candidates struct {
		Status     int `json:"status"`
		Candidates []struct {
			ID        string `json:"id"`
			AccessKey string `json:"accesskey"`
		} `json:"candidates"`
	}
	krcURL := s.kugouKrcBase + "/search?ver=1&man=yes&client=mobi&keyword=&duration=&hash=" + url.QueryEscape(hash)
	if err := s.fetchJSON(ctx, krcURL, nil, &candidates); err != nil {
		return "", err
	}
	if len(candidates.Candidates) == 0 {
		return "", errors.New("没有可用歌词")
	}
	first := candidates.Candidates[0]
	values := url.Values{}
	values.Set("ver", "1")
	values.Set("client", "pc")
	values.Set("id", first.ID)
	values.Set("accesskey", first.AccessKey)
	values.Set("fmt", "lrc")
	values.Set("charset", "utf8")
	var download struct {
		Status  int    `json:"status"`
		Content string `json:"content"`
	}
	rawURL := s.kugouLyricBase + "/download?" + values.Encode()
	if err := s.fetchJSON(ctx, rawURL, nil, &download); err != nil {
		return "", err
	}
	if download.Status != 200 {
		return "", fmt.Errorf("接口返回 status=%d", download.Status)
	}
	raw, err := base64.StdEncoding.DecodeString(download.Content)
	if err != nil {
		return "", fmt.Errorf("解码歌词: %w", err)
	}
	return strings.TrimSpace(string(media.DecodeText(raw))), nil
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
