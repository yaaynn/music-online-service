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
	"strconv"
	"strings"
	"sync"
	"time"

	"music-online-service/internal/media"
	"music-online-service/internal/roots"
	"music-online-service/internal/settings"
)

// 本地扫描预算：避免在大目录上长时间阻塞搜索请求
const (
	localScanBudget = 3 * time.Second
	localScanLimit  = 30
	maxResults      = 40
)

// translationSuffixes 是本地翻译歌词的同名后缀约定，按优先级尝试。
var translationSuffixes = []string{".trans.lrc", ".translation.lrc", ".zh.lrc", ".cn.lrc"}

// 在线歌词源标识：与搜索接口的 source 参数、结果 ID 前缀保持一致
const (
	SourceLocal   = "local"
	SourceAuto    = "auto"
	SourceLRCLIB  = "lrclib"
	SourceNetease = "netease"
	SourceQQ      = "qq"
	SourceKugou   = "kugou"
)

// autoSourceTimeout 是自动模式下单个在线来源的超时时间：
// 避免某个非官方接口卡住而拖垮整次搜索
const autoSourceTimeout = 5 * time.Second

// Service 是歌词域服务，可并发使用（在线请求由 throttle 串行化）。
type Service struct {
	layout *roots.Layout
	tagger *media.CachedTagger
	store  *Store

	client      *http.Client
	lrclibBase  string
	neteaseBase string
	qqBase      string
	// 酷狗需要三个不同域名：歌曲搜索、歌词候选、歌词下载
	kugouSearchBase string
	kugouKrcBase    string
	kugouLyricBase  string
	minInterval     time.Duration

	// settings 是运行时设置（离线模式、自动加载歌词）；nil 时视为全部关闭
	settings *settings.Store

	// autoMu/autoPending 保证同一首歌的自动加载只执行一次
	autoMu      sync.Mutex
	autoPending map[string]bool

	// throttle/lastRequest 保证在线请求逐个发送并留出最小间隔
	throttle    sync.Mutex
	lastRequest time.Time
}

// SetSettings 注入运行时设置；需在开始提供服务前调用一次。
func (s *Service) SetSettings(store *settings.Store) {
	s.settings = store
}

// offline 返回当前是否处于离线模式；每次读取最新值，开关立即生效。
func (s *Service) offline() bool {
	return s.settings != nil && s.settings.OfflineMode()
}

// autoLoadEnabled 返回是否开启自动加载歌词。
func (s *Service) autoLoadEnabled() bool {
	return s.settings != nil && s.settings.AutoLoadLyrics()
}

// NewService 创建歌词服务；在线来源默认使用官方地址，测试可在包内覆盖。
func NewService(layout *roots.Layout, tagger *media.CachedTagger, store *Store) *Service {
	return &Service{
		layout:          layout,
		tagger:          tagger,
		store:           store,
		client:          &http.Client{Timeout: 8 * time.Second},
		lrclibBase:      "https://lrclib.net",
		neteaseBase:     "https://music.163.com",
		qqBase:          "https://c.y.qq.com",
		kugouSearchBase: "https://songsearch.kugou.com",
		kugouKrcBase:    "https://krcs.kugou.com",
		kugouLyricBase:  "https://lyrics.kugou.com",
		minInterval:     300 * time.Millisecond,
	}
}

// SearchResult 是歌词搜索的一条候选结果。
type SearchResult struct {
	ID             string            `json:"id"`               // 结果标识，绑定时回传
	Kind           string            `json:"kind"`             // bound / local / stored / online
	Source         string            `json:"source,omitempty"` // 在线结果的具体来源：lrclib / netease / qq / kugou
	Title          string            `json:"title"`            // 歌名（可空）
	Artist         string            `json:"artist"`           // 歌手（可空）
	Album          string            `json:"album"`            // 专辑（可空）
	Duration       float64           `json:"duration"`         // 时长（秒，0 表示未知）
	Synced         bool              `json:"synced"`           // 是否含时间轴
	HasTranslation bool              `json:"hasTranslation"`   // 是否带翻译
	File           string            `json:"file"`             // 本地虚拟路径或歌词目录文件名
	Song           string            `json:"song,omitempty"`   // bound 结果对应的歌曲路径
	Preview        []media.LyricLine `json:"preview"`          // 前几行预览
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

// Search 执行歌词搜索：本地来源（关联索引、歌词目录、库内 .lrc）始终参与；
// source 指定在线来源（lrclib / netease / qq / kugou），为空或 local 时只查本地。
// 在线失败只返回 warning，不影响本地结果。
// title 为空时回退到标签标题/文件名；artist 为空表示不限制歌手。
func (s *Service) Search(ctx context.Context, songPath, title, artist, source string) (SearchResponse, error) {
	// 当前歌曲元数据仅用于补全歌名；歌手由调用方显式传入，便于用户清空后扩大搜索范围
	metaTitle := ""
	if abs, _, err := s.layout.Resolve(songPath); err == nil {
		if info := s.tagger.Lookup(abs); info != nil {
			metaTitle = info.Title
		}
	}
	if strings.TrimSpace(title) == "" {
		// 未输入歌名：优先用标签标题，其次用文件名
		if metaTitle != "" {
			title = metaTitle
		} else {
			title = strings.TrimSuffix(path.Base(strings.ReplaceAll(songPath, "\\", "/")), path.Ext(songPath))
		}
	}

	results := make([]SearchResult, 0, 16)
	results = append(results, s.searchBound(title, artist)...)
	results = append(results, s.searchStored(title, artist)...)
	results = append(results, s.searchLocalFiles(ctx, title, artist)...)

	resp := SearchResponse{Results: results}
	// 未指定在线源（或显式选择仅本地）时不产生任何外网请求；
	// 离线模式下即使选了在线源也只返回本地结果
	normalized := strings.ToLower(strings.TrimSpace(source))
	switch normalized {
	case "", SourceLocal:
		// 仅本地
	case SourceAuto, SourceLRCLIB, SourceNetease, SourceQQ, SourceKugou:
		if s.offline() {
			resp.Warning = "离线模式已开启，仅返回本地结果"
			break
		}
		if normalized == SourceAuto {
			s.appendAuto(ctx, &resp, title, artist)
		} else {
			s.appendSource(ctx, &resp, normalized, title, artist)
		}
	default:
		return SearchResponse{}, fmt.Errorf("未知歌词源: %s", source)
	}

	if len(resp.Results) > maxResults {
		resp.Results = resp.Results[:maxResults]
	}
	// 固定展示顺序：已关联 > 本地文件 > 已下载 > 在线
	sortResults(resp.Results)
	return resp, nil
}

// onlineProvider 描述一个在线来源的搜索函数，供手动选择与自动回退共用。
type onlineProvider struct {
	source string
	search func(context.Context, string, string) ([]SearchResult, error)
}

// sourceLabel 返回在线来源的中文展示名，用于提示文案。
func sourceLabel(source string) string {
	switch source {
	case SourceLRCLIB:
		return "LRCLIB"
	case SourceNetease:
		return "网易云"
	case SourceQQ:
		return "QQ 音乐"
	case SourceKugou:
		return "酷狗"
	default:
		return source
	}
}

// appendSource 手动模式：只查询指定来源，失败时写入 warning。
func (s *Service) appendSource(ctx context.Context, resp *SearchResponse, source string, title, artist string) {
	results, err := s.providerBySource(source).search(ctx, title, artist)
	if err != nil {
		resp.Warning = sourceLabel(source) + "搜索失败：" + err.Error()
		return
	}
	resp.Results = append(resp.Results, results...)
}

// appendAuto 自动模式：按「LRCLIB（明确开放接口）→ 网易云 → QQ → 酷狗」顺序尝试，
// 找到第一个有结果的来源立即停止；非官方来源只作为 LRCLIB 的后备。
func (s *Service) appendAuto(ctx context.Context, resp *SearchResponse, title, artist string) {
	providers := []onlineProvider{
		{SourceLRCLIB, s.lrclibResults},
		{SourceNetease, s.neteaseResults},
		{SourceQQ, s.qqResults},
		{SourceKugou, s.kugouResults},
	}
	failures := make([]string, 0, len(providers))
	for index, provider := range providers {
		// 每个来源单独限时，避免某个接口卡住拖垮整次搜索
		attemptCtx, cancel := context.WithTimeout(ctx, autoSourceTimeout)
		results, err := provider.search(attemptCtx, title, artist)
		cancel()
		if err == nil && len(results) > 0 {
			resp.Results = append(resp.Results, results...)
			// 首选的 LRCLIB 没给出结果时才提示回退，避免正常搜索也弹提示
			if index > 0 {
				resp.Warning = "LRCLIB 不可用或没有结果，已回退到" + sourceLabel(provider.source)
			}
			return
		}
		if err != nil {
			failures = append(failures, sourceLabel(provider.source)+"："+err.Error())
		}
	}
	// 所有来源都没有结果或全部失败时才汇总错误
	if len(failures) > 0 {
		resp.Warning = "自动搜索失败：" + strings.Join(failures, "；")
	}
}

// providerBySource 返回来源对应的搜索函数；未知来源已在调用方校验。
func (s *Service) providerBySource(source string) onlineProvider {
	switch source {
	case SourceNetease:
		return onlineProvider{source, s.neteaseResults}
	case SourceQQ:
		return onlineProvider{source, s.qqResults}
	case SourceKugou:
		return onlineProvider{source, s.kugouResults}
	default:
		return onlineProvider{SourceLRCLIB, s.lrclibResults}
	}
}

// lrclibResults 构造 LRCLIB 候选；纯音乐或没有歌词文本的记录不参与候选。
func (s *Service) lrclibResults(ctx context.Context, title, artist string) ([]SearchResult, error) {
	records, err := s.lrclibSearch(ctx, title, artist, 10)
	if err != nil {
		return nil, err
	}
	results := make([]SearchResult, 0, len(records))
	for _, rec := range records {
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
		results = append(results, SearchResult{
			ID:       "online:lrclib:" + fmt.Sprint(rec.ID),
			Kind:     "online",
			Source:   SourceLRCLIB,
			Title:    rec.TrackName,
			Artist:   rec.ArtistName,
			Album:    rec.AlbumName,
			Duration: rec.Duration,
			Synced:   synced,
			Preview:  firstLines(preview, 3),
		})
	}
	return results, nil
}

// neteaseResults 构造网易云候选；只带元数据，绑定后才拉取歌词正文，
// 避免搜索阶段为每条候选额外请求歌词接口。
func (s *Service) neteaseResults(ctx context.Context, title, artist string) ([]SearchResult, error) {
	songs, err := s.neteaseSearch(ctx, title, artist)
	if err != nil {
		return nil, err
	}
	results := make([]SearchResult, 0, len(songs))
	for _, song := range songs {
		names := make([]string, 0, len(song.Artists))
		for _, a := range song.Artists {
			names = append(names, a.Name)
		}
		results = append(results, SearchResult{
			ID:       "online:netease:" + fmt.Sprint(song.ID),
			Kind:     "online",
			Source:   SourceNetease,
			Title:    song.Name,
			Artist:   strings.Join(names, "/"),
			Album:    song.Album.Name,
			Duration: float64(song.Duration) / 1000,
		})
	}
	return results, nil
}

// qqResults 构造 QQ 音乐候选（同样只带元数据，绑定后取词）。
func (s *Service) qqResults(ctx context.Context, title, artist string) ([]SearchResult, error) {
	songs, err := s.qqSearch(ctx, title, artist)
	if err != nil {
		return nil, err
	}
	results := make([]SearchResult, 0, len(songs))
	for _, song := range songs {
		results = append(results, SearchResult{
			ID:       "online:qq:" + song.SongMid,
			Kind:     "online",
			Source:   SourceQQ,
			Title:    song.SongName,
			Artist:   song.Artist,
			Album:    song.Album,
			Duration: song.Duration,
		})
	}
	return results, nil
}

// kugouResults 构造酷狗候选（同样只带元数据，绑定后走三步取词）。
func (s *Service) kugouResults(ctx context.Context, title, artist string) ([]SearchResult, error) {
	songs, err := s.kugouSearch(ctx, title, artist)
	if err != nil {
		return nil, err
	}
	results := make([]SearchResult, 0, len(songs))
	for _, song := range songs {
		results = append(results, SearchResult{
			ID:       "online:kugou:" + song.Hash,
			Kind:     "online",
			Source:   SourceKugou,
			Title:    song.Title,
			Artist:   song.Artist,
			Album:    song.Album,
			Duration: song.Duration,
		})
	}
	return results, nil
}

// searchBound 在关联索引中按歌名与歌手匹配：歌名命中歌曲路径/标题，
// 歌手（填写时）命中歌手标签/歌曲路径，两个条件需同时满足。
func (s *Service) searchBound(title, artist string) []SearchResult {
	keys := s.store.Keys()
	results := make([]SearchResult, 0, 8)
	for _, song := range keys {
		entry, ok := s.store.Get(song)
		if !ok || !matchesAny(title, song, entry.Title) || !matchesAny(artist, entry.Artist, song) {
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

// searchStored 在歌词目录（data/lyrics 对应目录）中按文件名匹配歌名与歌手。
func (s *Service) searchStored(title, artist string) []SearchResult {
	results := make([]SearchResult, 0, 8)
	for _, name := range s.store.LyricsFiles() {
		if !matchesAny(title, name) || !matchesAny(artist, name) {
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
// 按虚拟路径同时匹配歌名与歌手；带时间预算与数量上限，避免拖慢搜索接口。
func (s *Service) searchLocalFiles(ctx context.Context, title, artist string) []SearchResult {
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
			if !matchesAny(title, virtual) || !matchesAny(artist, virtual) {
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

// AutoBindLyrics 在完全没有任何歌词时按设置自动拉取并绑定第一条可用歌词。
// 返回 true 表示已成功绑定，返回值可直接作为歌词响应使用。
// 该方法由媒体歌词接口在「已关联 / 同名 .lrc / 内嵌」全部为空后调用。
func (s *Service) AutoBindLyrics(ctx context.Context, absPath, virtualPath string) (media.LyricsResult, bool) {
	if !s.autoLoadEnabled() {
		return media.LyricsResult{}, false
	}
	// 同一首歌并发请求只允许一个自动绑定流程，避免播放页与桌面歌词重复拉取
	s.autoMu.Lock()
	if s.autoPending == nil {
		s.autoPending = make(map[string]bool)
	}
	if s.autoPending[virtualPath] {
		s.autoMu.Unlock()
		return media.LyricsResult{}, false
	}
	s.autoPending[virtualPath] = true
	s.autoMu.Unlock()
	defer func() {
		s.autoMu.Lock()
		delete(s.autoPending, virtualPath)
		s.autoMu.Unlock()
	}()

	// 排队期间其他请求可能已经完成绑定
	if res, ok := s.AssociatedLyrics(absPath, virtualPath); ok {
		return res, true
	}

	title, artist := "", ""
	if info := s.tagger.Lookup(absPath); info != nil {
		title, artist = info.Title, info.Artist
	}

	// 先尝试本地来源：歌词库已有文件、库内同名 .lrc
	localCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	localResp, err := s.Search(localCtx, virtualPath, title, artist, SourceLocal)
	cancel()
	if err == nil {
		for _, item := range localResp.Results {
			if item.Kind == "bound" {
				continue
			}
			if _, bindErr := s.Bind(ctx, virtualPath, item.ID); bindErr != nil {
				continue
			}
			if res, ok := s.AssociatedLyrics(absPath, virtualPath); ok {
				return res, true
			}
		}
	}

	// 离线模式不访问任何在线来源（本地来源上面已尝试）
	if s.offline() {
		return media.LyricsResult{}, false
	}

	// 在线自动源整体限时 8 秒，避免播放页等待过久；LRCLIB 优先，其余来源后备
	autoCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	onlineResp, err := s.Search(autoCtx, virtualPath, title, artist, SourceAuto)
	cancel()
	if err != nil {
		return media.LyricsResult{}, false
	}
	for _, item := range onlineResp.Results {
		if item.Kind != "online" {
			continue
		}
		if _, bindErr := s.Bind(ctx, virtualPath, item.ID); bindErr != nil {
			continue
		}
		if res, ok := s.AssociatedLyrics(absPath, virtualPath); ok {
			return res, true
		}
	}
	return media.LyricsResult{}, false
}

// Bind 按搜索结果建立歌曲与歌词的关联：
//   - bound/stored 复用歌词目录中的现有文件；
//   - local 把库内 .lrc（及检测到的翻译文件）复制到歌词目录；
//   - online 按来源下载原文，并尽量补齐翻译。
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

	case strings.HasPrefix(resultID, "online:netease:"):
		id, err := strconv.ParseInt(strings.TrimPrefix(resultID, "online:netease:"), 10, 64)
		if err != nil {
			return BindResult{}, fmt.Errorf("在线结果标识非法")
		}
		text, transText, err := s.neteaseLyric(ctx, id)
		if err != nil {
			return BindResult{}, fmt.Errorf("下载网易云歌词失败: %w", err)
		}
		if text == "" {
			return BindResult{}, fmt.Errorf("该记录没有歌词内容")
		}
		if lines, _ := media.ParseLRC(text); len(lines) == 0 {
			return BindResult{}, fmt.Errorf("该记录没有有效歌词行")
		}
		name := fmt.Sprintf("netease-%d.lrc", id)
		if err := s.store.WriteLyrics(name, []byte(text)); err != nil {
			return BindResult{}, err
		}
		entry.Lyrics = name
		entry.Source = SourceNetease
		// 翻译行同样要求能解析出内容，避免写入只有元信息的空翻译
		if transText != "" {
			if lines, _ := media.ParseLRC(transText); len(lines) > 0 {
				transName := fmt.Sprintf("netease-%d.trans.lrc", id)
				if err := s.store.WriteLyrics(transName, []byte(transText)); err == nil {
					entry.Translation = transName
				}
			}
		}

	case strings.HasPrefix(resultID, "online:qq:"):
		mid := strings.TrimPrefix(resultID, "online:qq:")
		text, transText, err := s.qqLyric(ctx, mid)
		if err != nil {
			return BindResult{}, fmt.Errorf("下载 QQ 音乐歌词失败: %w", err)
		}
		if text == "" {
			return BindResult{}, fmt.Errorf("该记录没有歌词内容")
		}
		if lines, _ := media.ParseLRC(text); len(lines) == 0 {
			return BindResult{}, fmt.Errorf("该记录没有有效歌词行")
		}
		name := fmt.Sprintf("qq-%s.lrc", mid)
		if err := s.store.WriteLyrics(name, []byte(text)); err != nil {
			return BindResult{}, err
		}
		entry.Lyrics = name
		entry.Source = SourceQQ
		if transText != "" {
			if lines, _ := media.ParseLRC(transText); len(lines) > 0 {
				transName := fmt.Sprintf("qq-%s.trans.lrc", mid)
				if err := s.store.WriteLyrics(transName, []byte(transText)); err == nil {
					entry.Translation = transName
				}
			}
		}

	case strings.HasPrefix(resultID, "online:kugou:"):
		hash := strings.TrimPrefix(resultID, "online:kugou:")
		text, err := s.kugouLyric(ctx, hash)
		if err != nil {
			return BindResult{}, fmt.Errorf("下载酷狗歌词失败: %w", err)
		}
		if text == "" {
			return BindResult{}, fmt.Errorf("该记录没有歌词内容")
		}
		if lines, _ := media.ParseLRC(text); len(lines) == 0 {
			return BindResult{}, fmt.Errorf("该记录没有有效歌词行")
		}
		name := fmt.Sprintf("kugou-%s.lrc", hash)
		if err := s.store.WriteLyrics(name, []byte(text)); err != nil {
			return BindResult{}, err
		}
		entry.Lyrics = name
		entry.Source = SourceKugou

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

// matchesAny 判断关键字是否命中任一字段（大小写不敏感）；关键字为空视为通过。
func matchesAny(keyword string, fields ...string) bool {
	k := strings.ToLower(strings.TrimSpace(keyword))
	if k == "" {
		return true
	}
	for _, field := range fields {
		if strings.Contains(strings.ToLower(field), k) {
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
