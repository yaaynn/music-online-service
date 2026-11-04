// Package library 提供音乐库扫描与聚合能力（计划 2.2 节）：
// 递归扫描存储根与全部只读库下的音频文件，复用 media 包的标签缓存读取媒体信息，
// 按「专辑 + 歌手」分组并统计歌手曲目数，结果供前端音乐库页消费。
package library

import (
	"errors"
	"io/fs"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"music-online-service/internal/media"
	"music-online-service/internal/roots"
)

const (
	// defaultMaxFiles 是单次扫描允许的音频文件数上限（计划锁定 20000），
	// 超出即拒绝扫描，避免超大目录拖垮服务。
	defaultMaxFiles = 20000
	// scanConcurrency 是并发读取标签的上限（信号量容量）。
	scanConcurrency = 4
	// cacheTTL 是音乐库结果的进程内缓存有效期（计划锁定 60 秒）。
	cacheTTL = 60 * time.Second
	// UnknownAlbum 是专辑标签缺失/空白时的归组名称。
	UnknownAlbum = "未知专辑"
	// UnknownArtist 是歌手标签缺失/空白时的归组名称。
	UnknownArtist = "未知歌手"
)

// errTooManyFiles 表示扫描候选音频文件数超过上限；
// handler 据此映射为 400「音乐库文件过多，请缩小目录范围」。
var errTooManyFiles = errors.New("音乐库文件过多")

// libraryAudioExts 是音乐库扫描的音频扩展名白名单（计划锁定清单），
// 查找前统一转小写。独立于 media 包的内部扩展名表：
// 即使 tagger 不支持某扩展名（如 .aac/.ape 返回 nil），文件仍会进入音乐库，
// 只是归入「未知专辑/未知歌手」。
var libraryAudioExts = map[string]bool{
	".mp3":  true,
	".flac": true,
	".m4a":  true,
	".aac":  true,
	".wav":  true,
	".ogg":  true,
	".opus": true,
	".ape":  true,
	".wma":  true,
}

// TagLookup 根据音频文件的绝对路径查找媒体标签。
// 生产环境传入 *media.CachedTagger（其 Lookup 方法满足该签名）；
// 测试可用计数/桩实现替代，避免依赖具体缓存类型。
type TagLookup interface {
	// Lookup 返回标签信息；nil 表示无法解析，调用方按未知标签处理。
	Lookup(absPath string) *media.MediaInfo
}

// Track 是音乐库中的单首曲目，字段名由 API 契约锁定。
type Track struct {
	Path  string          `json:"path"`  // 相对文件树的斜杠路径（只读库内以 "<库名>/" 前缀）
	Name  string          `json:"name"`  // 文件名（不含路径成分，非标签标题）
	Media media.MediaInfo `json:"media"` // 媒体标签；无法解析时为零值对象
}

// Album 是一个「专辑 + 歌手」聚合分组，字段名由 API 契约锁定。
type Album struct {
	Album     string  `json:"album"`     // 专辑名（空白归一为「未知专辑」）
	Artist    string  `json:"artist"`    // 歌手名（空白归一为「未知歌手」）
	CoverPath *string `json:"coverPath"` // 组内第一首有封面曲目的相对路径；无封面为 null
	Tracks    []Track `json:"tracks"`    // 曲目：先按标签曲目序号升序，序号缺失的排在末尾并按文件名升序
}

// ArtistCount 是歌手维度的曲目统计，字段名由 API 契约锁定。
type ArtistCount struct {
	Artist     string `json:"artist"`     // 歌手名（空白归一为「未知歌手」）
	TrackCount int    `json:"trackCount"` // 该歌手名下曲目总数
}

// Result 是 GET /api/library 的响应体，字段名由 API 契约锁定。
type Result struct {
	ScannedAt  string        `json:"scannedAt"`  // 本次扫描完成时间，RFC3339
	TrackCount int           `json:"trackCount"` // 曲目总数
	Albums     []Album       `json:"albums"`     // 专辑分组，按专辑名升序
	Artists    []ArtistCount `json:"artists"`    // 歌手统计，按歌手名升序
}

// candidate 是扫描阶段收集到的候选音频文件。
type candidate struct {
	abs  string // 绝对路径，用于读取标签
	rel  string // 文件树虚拟路径（只读库带 "<库名>/" 前缀），用于输出
	name string // 文件名，用于排序与展示
}

// scanRoot 是一个扫描根：存储根前缀为空，只读库前缀为 "<库名>/"，
// 使曲目 Path 直接成为文件树虚拟路径（播放/封面接口可原样解析）。
type scanRoot struct {
	abs      string // 物理根绝对路径（已 Clean）
	prefix   string // 输出路径前缀（存储根为空串）
	required bool   // 根不存在时是否视为扫描失败（存储根 true，只读库 false）
}

// scanner 是内部扫描器；maxFiles 未导出，便于测试构造小上限验证超限分支。
type scanner struct {
	roots    []scanRoot       // 扫描根：存储根 + 全部只读库
	tagger   TagLookup        // 标签读取器；nil 时全部按未知标签处理
	maxFiles int              // 候选音频文件数上限（跨全部根累计）
	now      func() time.Time // 时钟，测试可替换以验证 TTL；nil 时用 time.Now
}

// newScanner 创建扫描器：存储根在前，只读库按配置顺序追加，并填入默认上限。
func newScanner(layout *roots.Layout, tagger TagLookup) *scanner {
	s := &scanner{
		tagger:   tagger,
		maxFiles: defaultMaxFiles,
		now:      time.Now,
	}
	// 存储根必选：不存在/不可读视为整次扫描失败
	s.roots = append(s.roots, scanRoot{abs: filepath.Clean(layout.Storage), required: true})
	// 只读库可选：物理根运行期消失时跳过该库，不影响其他根
	for _, lib := range layout.Libraries {
		s.roots = append(s.roots, scanRoot{
			abs:    filepath.Clean(lib.Path),
			prefix: lib.Name + "/",
		})
	}
	return s
}

// Scan 扫描 layout 下的音乐库（存储根 + 全部只读库）并返回聚合结果
// （导出入口，供测试与 handler 使用）。
func Scan(layout *roots.Layout, tagger TagLookup) (*Result, error) {
	return newScanner(layout, tagger).scan()
}

// clock 返回当前时间；容忍零值 scanner（now 为 nil）时回退到 time.Now。
func (s *scanner) clock() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

// scan 执行一次完整扫描：遍历文件 → 并发读标签 → 聚合分组 → 排序。
// 任一步失败都返回 error；文件数超限返回 errTooManyFiles。
func (s *scanner) scan() (*Result, error) {
	files, err := s.collect()
	if err != nil {
		return nil, err
	}

	// 按候选文件下标并发读取标签：结果写入独立槽位，避免共享追加导致数据竞争
	infos := s.lookupAll(files)

	// 聚合：album+artist 为键分组；歌手维度对全部曲目计数
	type albumKey struct {
		album  string
		artist string
	}
	groups := make(map[albumKey][]Track)
	artistCounts := make(map[string]int)
	for i, f := range files {
		info := infos[i]
		album := normalizeTag(info.Album, UnknownAlbum)
		artist := normalizeTag(info.Artist, UnknownArtist)
		key := albumKey{album: album, artist: artist}
		groups[key] = append(groups[key], Track{Path: f.rel, Name: f.name, Media: info})
		artistCounts[artist]++
	}

	albums := make([]Album, 0, len(groups))
	for key, tracks := range groups {
		// 曲目排序：有标签曲目序号（>0）的排在前并按序号升序；
		// 无序号（0）的排在末尾，再按文件名升序；同名时以相对路径兜底，保证结果确定。
		sort.Slice(tracks, func(i, j int) bool {
			ti, tj := tracks[i].Media.TrackNumber, tracks[j].Media.TrackNumber
			// 是否带有效序号：带序号的一组始终排在无序号之前
			hasI, hasJ := ti > 0, tj > 0
			if hasI != hasJ {
				return hasI
			}
			if hasI && ti != tj {
				return ti < tj
			}
			if tracks[i].Name != tracks[j].Name {
				return tracks[i].Name < tracks[j].Name
			}
			return tracks[i].Path < tracks[j].Path
		})

		// coverPath 取排序后第一首有封面曲目的路径；都没有则为 nil（JSON null）
		var coverPath *string
		for _, tr := range tracks {
			if tr.Media.HasCover {
				p := tr.Path
				coverPath = &p
				break
			}
		}

		albums = append(albums, Album{
			Album:     key.album,
			Artist:    key.artist,
			CoverPath: coverPath,
			Tracks:    tracks,
		})
	}
	// 专辑按名称升序；同名专辑再按歌手升序，保证跨请求顺序稳定
	sort.Slice(albums, func(i, j int) bool {
		if albums[i].Album != albums[j].Album {
			return albums[i].Album < albums[j].Album
		}
		return albums[i].Artist < albums[j].Artist
	})

	artists := make([]ArtistCount, 0, len(artistCounts))
	for artist, count := range artistCounts {
		artists = append(artists, ArtistCount{Artist: artist, TrackCount: count})
	}
	sort.Slice(artists, func(i, j int) bool {
		return artists[i].Artist < artists[j].Artist
	})

	return &Result{
		ScannedAt:  s.clock().Format(time.RFC3339),
		TrackCount: len(files),
		Albums:     albums,
		Artists:    artists,
	}, nil
}

// collect 依次收集每个扫描根的候选音频文件（跨根累计计数）：
//   - 跳过任意层级以 "." 开头的目录与文件（含回收站 .trash）；
//   - 跳过非普通文件（符号链接、设备文件等），WalkDir 本身也不跟随符号链接；
//   - 仅接受扩展名白名单内的文件；
//   - 候选数超过 maxFiles（存储根与只读库合计）时返回 errTooManyFiles；
//   - 只读库物理根在运行期消失（外接盘拔出等）时跳过该库；存储根缺失仍视为失败。
func (s *scanner) collect() ([]candidate, error) {
	var files []candidate
	for _, sr := range s.roots {
		if err := s.collectRoot(sr, &files); err != nil {
			return nil, err
		}
	}
	return files, nil
}

// collectRoot 递归收集单个扫描根下的候选音频文件，结果追加到 files。
func (s *scanner) collectRoot(sr scanRoot, files *[]candidate) error {
	err := filepath.WalkDir(sr.abs, func(path string, d fs.DirEntry, walkErr error) error {
		// 根目录不存在/不可读，或子项读取失败：默认整体扫描失败
		if walkErr != nil {
			// 可选根（只读库）本身缺失属于预期情况：跳过该库，不拖垮整次扫描
			if path == sr.abs && !sr.required && errors.Is(walkErr, fs.ErrNotExist) {
				return fs.SkipAll
			}
			return walkErr
		}

		// 根目录自身不参与隐藏判定（配置可能直接指向隐藏目录）
		if path != sr.abs && strings.HasPrefix(d.Name(), ".") {
			if d.IsDir() {
				// 隐藏目录整棵跳过，不进入子树
				return fs.SkipDir
			}
			return nil
		}

		if d.IsDir() {
			return nil
		}
		// 只扫描普通文件：符号链接等条目一律跳过，避免环路与越界
		if !d.Type().IsRegular() {
			return nil
		}
		// 扩展名白名单（大小写不敏感）
		if !libraryAudioExts[strings.ToLower(filepath.Ext(d.Name()))] {
			return nil
		}
		// 候选数达到上限即拒绝，防止超大目录拖垮服务（各扫描根共用同一上限）
		if len(*files) >= s.maxFiles {
			return errTooManyFiles
		}

		rel, err := filepath.Rel(sr.abs, path)
		if err != nil {
			return err
		}
		*files = append(*files, candidate{
			abs:  path,
			rel:  sr.prefix + filepath.ToSlash(rel),
			name: d.Name(),
		})
		return nil
	})
	return err
}

// lookupAll 以信号量限制并发度读取全部候选文件的标签；
// 返回与 files 等长的切片，无法解析的条目保持零值。
func (s *scanner) lookupAll(files []candidate) []media.MediaInfo {
	infos := make([]media.MediaInfo, len(files))
	if s.tagger == nil {
		// 未装配标签读取器：全部按未知标签处理，仍返回曲目
		return infos
	}

	sem := make(chan struct{}, scanConcurrency)
	var wg sync.WaitGroup
	for i := range files {
		wg.Add(1)
		sem <- struct{}{} // 信号量满时阻塞，保证同时在飞的读取不超过 scanConcurrency
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			if info := s.tagger.Lookup(files[i].abs); info != nil {
				// 拷贝值，避免调用方与 tagger 缓存共享同一对象
				infos[i] = *info
			}
		}(i)
	}
	wg.Wait()
	return infos
}

// normalizeTag 去除标签首尾空白；为空时返回 fallback（未知专辑/未知歌手）。
func normalizeTag(v, fallback string) string {
	if v = strings.TrimSpace(v); v == "" {
		return fallback
	}
	return v
}
