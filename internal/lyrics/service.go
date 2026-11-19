// 歌词服务：组合关联索引（Store）、标签解析（CachedTagger）、
// 本地 .lrc 检索与在线来源（LRCLIB + 网易云翻译）。
// 它是「已关联歌词」的唯一读取入口：播放时先查关联，未命中再回退媒体包
// 的同名 .lrc / 内嵌歌词；在线请求只在搜索或绑定时发生。
package lyrics

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"music-online-service/internal/media"
	"music-online-service/internal/roots"
)

// 本地扫描预算：避免在大目录上长时间阻塞搜索请求
const (
	localScanBudget = 3 * time.Second
	localScanLimit  = 30
	maxResults      = 40
)

// translationSuffixes 是本地翻译歌词的同名后缀约定，按优先级尝试。
var translationSuffixes = []string{".trans.lrc", ".translation.lrc", ".zh.lrc", ".cn.lrc"}

// Service 是歌词域服务，可并发使用（在线请求由 throttle 串行化）。
type Service struct {
	layout *roots.Layout
	tagger *media.CachedTagger
	store  *Store

	client      *http.Client
	lrclibBase  string
	neteaseBase string
	minInterval time.Duration

	// throttle/lastRequest 保证在线请求逐个发送并留出最小间隔
	throttle    sync.Mutex
	lastRequest time.Time
}

// NewService 创建歌词服务；在线来源默认使用官方地址，测试可在包内覆盖。
func NewService(layout *roots.Layout, tagger *media.CachedTagger, store *Store) *Service {
	return &Service{
		layout:      layout,
		tagger:      tagger,
		store:       store,
		client:      &http.Client{Timeout: 8 * time.Second},
		lrclibBase:  "https://lrclib.net",
		neteaseBase: "https://music.163.com",
		minInterval: 300 * time.Millisecond,
	}
}

// SearchResult 是歌词搜索的一条候选结果。
type SearchResult struct {
	ID             string            `json:"id"`             // 结果标识，绑定时回传
	Kind           string            `json:"kind"`           // bound / local / stored / online
	Title          string            `json:"title"`          // 歌名（可空）
	Artist         string            `json:"artist"`         // 歌手（可空）
	Album          string            `json:"album"`          // 专辑（可空）
	Duration       float64           `json:"duration"`       // 时长（秒，0 表示未知）
	Synced         bool              `json:"synced"`         // 是否含时间轴
	HasTranslation bool              `json:"hasTranslation"` // 是否带翻译
	File           string            `json:"file"`           // 本地虚拟路径或歌词目录文件名
	Song           string            `json:"song,omitempty"` // bound 结果对应的歌曲路径
	Preview        []media.LyricLine `json:"preview"`        // 前几行预览
}

// SearchResponse 是搜索接口的响应。
type SearchResponse struct {
	Results []SearchResult `json:"results"`
	Warning string         `json:"warning,omitempty"` // 在线来源失败等非致命提示
}

// BindResult 是绑定接口的响应。
type BindResult struct {
	Entry      Entry `json:"entry"`
	Translated bool  `json:"translated"` // 是否同时绑定了翻译
}

// AssociatedLyrics 实现 media.BoundLyrics：命中已关联歌词时返回 true；
// 未关联、歌词文件缺失或内容为空时返回 false，让媒体层继续回退同名 .lrc/内嵌来源。
func (s *Service) AssociatedLyrics(_ string, virtualPath string) (media.LyricsResult, bool) {
	entry, ok := s.store.Get(virtualPath)
	if !ok {
		return media.LyricsResult{}, false
	}
	raw, err := s.store.ReadLyrics(entry.Lyrics)
	if err != nil {
		// 关联的歌词文件被手动删除：视为未关联，回退内置来源
		return media.LyricsResult{}, false
	}
	lines, synced := media.ParseLRC(media.DecodeText(raw))
	var translation []media.LyricLine
	if entry.Translation != "" {
		if tRaw, tErr := s.store.ReadLyrics(entry.Translation); tErr == nil {
			translation, _ = media.ParseLRC(media.DecodeText(tRaw))
		}
	}
	if len(lines) == 0 && len(translation) == 0 {
		return media.LyricsResult{}, false
	}
	return media.LyricsResult{
		Synced:      synced,
		Source:      "bound",
		Lines:       lines,
		Translation: translation,
	}, true
}

// Search 执行歌词搜索：本地来源（关联索引、歌词目录、库内 .lrc）始终参与，
// online 为 true 时追加 LRCLIB 结果；在线失败只返回 warning，不影响本地结果。
func (s *Service) Search(ctx context.Context, songPath, query string, online bool) (SearchResponse, error) {
	// 当前歌曲元数据用于在线检索与结果补全；解析失败不阻塞搜索
	title, artist := "", ""
	if abs, _, err := s.layout.Resolve(songPath); err == nil {
		if info := s.tagger.Lookup(abs); info != nil {
			title, artist = info.Title, info.Artist
		}
	}
	if strings.TrimSpace(query) == "" {
		// 未输入关键字：优先用标签标题，其次用文件名
		if title != "" {
			query = title
		} else {
			query = strings.TrimSuffix(path.Base(strings.ReplaceAll(songPath, "\\", "/")), path.Ext(songPath))
		}
	}

	results := make([]SearchResult, 0, 16)
	results = append(results, s.searchBound(query)...)
	results = append(results, s.searchStored(query)...)
	results = append(results, s.searchLocalFiles(ctx, query)...)

	resp := SearchResponse{Results: results}
	if online {
		records, err := s.lrclibSearch(ctx, title, artist, query, 10)
		if err != nil {
			resp.Warning = "在线搜索失败：" + err.Error()
		} else {
			for _, rec := range records {
				// 纯音乐记录没有歌词文本，不作为候选
				if rec.Instrumental {
					continue
				}
				text := strings.TrimSpace(rec.SyncedLyrics)
				if text == "" {
					text = strings.TrimSpace(rec.PlainLyrics)
				}
				if text == "" {
					continue
				}
				preview, synced := media.ParseLRC(text)
				resp.Results = append(resp.Results, SearchResult{
					ID:       "online:lrclib:" + fmt.Sprint(rec.ID),
					Kind:     "online",
					Title:    rec.TrackName,
					Artist:   rec.ArtistName,
					Album:    rec.AlbumName,
					Duration: rec.Duration,
					Synced:   synced,
					Preview:  firstLines(preview, 3),
				})
			}
		}
	}
	if len(resp.Results) > maxResults {
		resp.Results = resp.Results[:maxResults]
	}
	// 固定展示顺序：已关联 > 本地文件 > 已下载 > 在线
	sortResults(resp.Results)
	return resp, nil
}

// searchBound 在关联索引中按歌曲路径/标题/歌手匹配。
func (s *Service) searchBound(query string) []SearchResult {
	keys := s.store.Keys()
	results := make([]SearchResult, 0, 8)
	for _, song := range keys {
		entry, ok := s.store.Get(song)
		if !ok || !matchesQuery(query, song, entry.Title, entry.Artist, entry.Album) {
			continue
		}
		raw, err := s.store.ReadLyrics(entry.Lyrics)
		if err != nil {
			continue
		}
		lines, synced := media.ParseLRC(media.DecodeText(raw))
		results = append(results, SearchResult{
			ID:             "bound:" + song,
			Kind:           "bound",
			Title:          entry.Title,
			Artist:         entry.Artist,
			Album:          entry.Album,
			Duration:       entry.Duration,
			Synced:         synced,
			HasTranslation: s.store.HasLyrics(entry.Translation),
			File:           entry.Lyrics,
			Song:           song,
			Preview:        firstLines(lines, 3),
		})
		if len(results) >= 10 {
			break
		}
	}
	return results
}

// searchStored 在歌词目录（data/lyrics 对应目录）中按文件名匹配。
func (s *Service) searchStored(query string) []SearchResult {
	results := make([]SearchResult, 0, 8)
	for _, name := range s.store.LyricsFiles() {
		if !matchesQuery(query, name) {
			continue
		}
		raw, err := s.store.ReadLyrics(name)
		if err != nil {
			continue
		}
		lines, synced := media.ParseLRC(media.DecodeText(raw))
		results = append(results, SearchResult{
			ID:             "stored:" + name,
			Kind:           "stored",
			Title:          strings.TrimSuffix(name, filepath.Ext(name)),
			Synced:         synced,
			HasTranslation: s.store.HasLyrics(translationName(name)),
			File:           name,
			Preview:        firstLines(lines, 3),
		})
		if len(results) >= 10 {
			break
		}
	}
	return results
}

// searchLocalFiles 遍历存储根与只读库中的 .lrc 文件（跳过回收站/备份目录），
// 按虚拟路径匹配关键字；带时间预算与数量上限，避免拖慢搜索接口。
func (s *Service) searchLocalFiles(ctx context.Context, query string) []SearchResult {
	deadline := time.Now().Add(localScanBudget)
	results := make([]SearchResult, 0, localScanLimit)

	rootsToScan := []struct {
		abs  string
		base string
	}{{abs: s.layout.Storage}}
	for _, lib := range s.layout.Libraries {
		rootsToScan = append(rootsToScan, struct {
			abs  string
			base string
		}{abs: lib.Path, base: lib.Name})
	}

	for _, root := range rootsToScan {
		if len(results) >= localScanLimit || time.Now().After(deadline) || ctx.Err() != nil {
			break
		}
		_ = filepath.WalkDir(root.abs, func(absPath string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if time.Now().After(deadline) || len(results) >= localScanLimit || ctx.Err() != nil {
				return fs.SkipAll
			}
			if d.IsDir() {
				// 跳过回收站与去重备份目录（仅扫描根以下的同名目录）
				if absPath != root.abs {
					name := strings.ToLower(d.Name())
					if name == ".trash" || name == ".dedupe-backup" {
						return fs.SkipDir
					}
				}
				return nil
			}
			lower := strings.ToLower(d.Name())
			if !strings.HasSuffix(lower, ".lrc") || strings.HasSuffix(lower, ".trans.lrc") ||
				strings.HasSuffix(lower, ".translation.lrc") {
				return nil
			}
			rel, err := filepath.Rel(root.abs, absPath)
			if err != nil {
				return nil
			}
			virtual := filepath.ToSlash(rel)
			if root.base != "" {
				virtual = path.Join(root.base, virtual)
			}
			// 同目录翻译文件也算作“有翻译”，绑定时会一并复制
			if !matchesQuery(query, virtual) {
				return nil
			}
			lines, synced := readLRCPreview(absPath)
			results = append(results, SearchResult{
				ID:             "local:" + virtual,
				Kind:           "local",
				Title:          strings.TrimSuffix(d.Name(), filepath.Ext(d.Name())),
				Synced:         synced,
				HasTranslation: hasSiblingTranslation(absPath),
				File:           virtual,
				Preview:        firstLines(lines, 3),
			})
			return nil
		})
	}
	return results
}

// Bind 按搜索结果建立歌曲与歌词的关联：
//   - bound/stored 复用歌词目录中的现有文件；
//   - local 把库内 .lrc（及检测到的翻译文件）复制到歌词目录；
//   - online 下载 LRCLIB 原文，并尝试用网易云补齐翻译。
func (s *Service) Bind(ctx context.Context, songPath, resultID string) (BindResult, error) {
	abs, _, err := s.layout.Resolve(songPath)
	if err != nil {
		return BindResult{}, fmt.Errorf("歌曲路径非法: %w", err)
	}
	fi, err := os.Stat(abs)
	if err != nil || fi.IsDir() {
		return BindResult{}, fmt.Errorf("歌曲文件不存在")
	}

	// 元数据快照：绑定后即使标签变化，搜索结果仍可读
	title, artist, album, duration := "", "", "", 0.0
	if info := s.tagger.Lookup(abs); info != nil {
		title, artist, album, duration = info.Title, info.Artist, info.Album, info.Duration
	}

	entry := Entry{Title: title, Artist: artist, Album: album, Duration: duration, UpdatedAt: time.Now()}
	switch {
	case strings.HasPrefix(resultID, "bound:"):
		src := strings.TrimPrefix(resultID, "bound:")
		srcEntry, ok := s.store.Get(src)
		if !ok {
			return BindResult{}, fmt.Errorf("关联记录不存在")
		}
		entry.Lyrics = srcEntry.Lyrics
		entry.Translation = srcEntry.Translation
		entry.Source = srcEntry.Source
		if title == "" {
			entry.Title, entry.Artist, entry.Album = srcEntry.Title, srcEntry.Artist, srcEntry.Album
		}

	case strings.HasPrefix(resultID, "stored:"):
		name := strings.TrimPrefix(resultID, "stored:")
		if !s.store.HasLyrics(name) {
			return BindResult{}, fmt.Errorf("歌词文件不存在")
		}
		entry.Lyrics = name
		if s.store.HasLyrics(translationName(name)) {
			entry.Translation = translationName(name)
		}
		entry.Source = "stored"

	case strings.HasPrefix(resultID, "local:"):
		virtual := strings.TrimPrefix(resultID, "local:")
		srcAbs, _, err := s.layout.Resolve(virtual)
		if err != nil {
			return BindResult{}, fmt.Errorf("歌词路径非法: %w", err)
		}
		raw, err := os.ReadFile(srcAbs)
		if err != nil {
			return BindResult{}, fmt.Errorf("读取歌词文件失败: %w", err)
		}
		name := "local-" + shortHash(virtual) + ".lrc"
		if err := s.store.WriteLyrics(name, raw); err != nil {
			return BindResult{}, err
		}
		entry.Lyrics = name
		if transAbs, ok := findSiblingTranslation(srcAbs); ok {
			if transRaw, tErr := os.ReadFile(transAbs); tErr == nil {
				transName := "local-" + shortHash(virtual) + ".trans.lrc"
				if err := s.store.WriteLyrics(transName, transRaw); err == nil {
					entry.Translation = transName
				}
			}
		}
		entry.Source = "local"

	case strings.HasPrefix(resultID, "online:lrclib:"):
		idStr := strings.TrimPrefix(resultID, "online:lrclib:")
		var id int
		if _, err := fmt.Sscanf(idStr, "%d", &id); err != nil {
			return BindResult{}, fmt.Errorf("在线结果标识非法")
		}
		rec, err := s.lrclibGet(ctx, id)
		if err != nil {
			return BindResult{}, fmt.Errorf("下载在线歌词失败: %w", err)
		}
		text := strings.TrimSpace(rec.SyncedLyrics)
		if text == "" {
			text = strings.TrimSpace(rec.PlainLyrics)
		}
		if text == "" {
			return BindResult{}, fmt.Errorf("该记录没有歌词内容")
		}
		if lines, _ := media.ParseLRC(text); len(lines) == 0 {
			return BindResult{}, fmt.Errorf("该记录没有有效歌词行")
		}
		name := fmt.Sprintf("lrclib-%d.lrc", rec.ID)
		if err := s.store.WriteLyrics(name, []byte(text)); err != nil {
			return BindResult{}, err
		}
		entry.Lyrics = name
		entry.Source = "lrclib"
		if title == "" {
			entry.Title, entry.Artist, entry.Album = rec.TrackName, rec.ArtistName, rec.AlbumName
		}
		// 翻译兜底：网易云接口失败或没匹配到时长时保持无翻译
		transDuration := duration
		if transDuration == 0 {
			transDuration = rec.Duration
		}
		if transText, tErr := s.neteaseTranslation(ctx, entry.Title, entry.Artist, transDuration); tErr == nil && transText != "" {
			transName := fmt.Sprintf("lrclib-%d.trans.lrc", rec.ID)
			if err := s.store.WriteLyrics(transName, []byte(transText)); err == nil {
				entry.Translation = transName
			}
		}

	default:
		return BindResult{}, fmt.Errorf("未知的搜索结果")
	}

	if err := s.store.Bind(songPath, entry); err != nil {
		return BindResult{}, err
	}
	return BindResult{Entry: entry, Translated: entry.Translation != ""}, nil
}

// Unbind 解除歌曲的歌词关联。
func (s *Service) Unbind(songPath string) error {
	ok, err := s.store.Unbind(songPath)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("该歌曲没有歌词关联")
	}
	return nil
}

// PathsRemoved 实现 files.PathSyncer：文件移入回收站/被删除时清理关联。
func (s *Service) PathsRemoved(paths []string) error {
	return s.store.Remove(paths)
}

// PathRelocated 实现 files.PathSyncer：重命名/移动后迁移关联键。
func (s *Service) PathRelocated(oldPath, newPath string) error {
	return s.store.Relocate(oldPath, newPath)
}

// translationName 由原文文件名推导翻译文件名约定（<base>.trans.lrc）。
func translationName(name string) string {
	return strings.TrimSuffix(name, filepath.Ext(name)) + ".trans.lrc"
}

// findSiblingTranslation 在音频旁查找同名翻译歌词（多种常见后缀）。
func findSiblingTranslation(absAudio string) (string, bool) {
	base := strings.TrimSuffix(absAudio, filepath.Ext(absAudio))
	for _, suffix := range translationSuffixes {
		candidate := base + suffix
		if fi, err := os.Stat(candidate); err == nil && fi.Mode().IsRegular() {
			return candidate, true
		}
	}
	return "", false
}

// hasSiblingTranslation 判断库内 .lrc 是否存在同目录翻译文件。
func hasSiblingTranslation(absLyric string) bool {
	base := strings.TrimSuffix(absLyric, filepath.Ext(absLyric))
	for _, suffix := range translationSuffixes {
		if fi, err := os.Stat(base + suffix); err == nil && fi.Mode().IsRegular() {
			return true
		}
	}
	return false
}

// readLRCPreview 读取本地 .lrc 并解析（最多读 512KB，避免大文件拖慢搜索）。
func readLRCPreview(absPath string) ([]media.LyricLine, bool) {
	f, err := os.Open(absPath)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	buf := make([]byte, 512*1024)
	n, _ := f.Read(buf)
	return media.ParseLRC(media.DecodeText(buf[:n]))
}

// matchesQuery 判断任一字段是否包含搜索词（大小写不敏感；空关键字视为匹配全部）。
func matchesQuery(query string, fields ...string) bool {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return true
	}
	for _, field := range fields {
		if strings.Contains(strings.ToLower(field), q) {
			return true
		}
	}
	return false
}

// firstLines 截取前 n 行用于结果预览。
func firstLines(lines []media.LyricLine, n int) []media.LyricLine {
	if len(lines) > n {
		return lines[:n]
	}
	return lines
}

// shortHash 生成文件名用的短哈希（仅用于避免重名，不参与任何查找键）。
func shortHash(value string) string {
	sum := sha1.Sum([]byte(value))
	return hex.EncodeToString(sum[:])[:10]
}

// sortResults 保留稳定的结果顺序：关联 > 已下载 > 本地文件 > 在线。
func sortResults(results []SearchResult) {
	order := map[string]int{"bound": 0, "local": 1, "stored": 2, "online": 3}
	sort.SliceStable(results, func(i, j int) bool {
		return order[results[i].Kind] < order[results[j].Kind]
	})
}
