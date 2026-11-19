// Package tagfix 提供音频标签乱码的修复工具：
// 扫描目录 → 用 media.AnalyzeTagText 分级 → 对"可自动修复"的字段写回，
// 对"需人工抉择 / 字节已损坏"的字段只列清单、不擅自写入。
//
// 支持范围：mp3（含 ID3v2.3/2.4 或仅有 ID3v1 的文件）。
// FLAC/OGG 等使用 UTF-8 的 Vorbis 注释，不会出现本类乱码，一律跳过。
package tagfix

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/dhowden/tag"

	"music-online-service/internal/media"
)

// 字段名常量：与 decisions.json、Web 接口的 field 取值一致。
const (
	FieldTitle  = "title"  // 标题（ID3v2 TIT2）
	FieldArtist = "artist" // 歌手（ID3v2 TPE1）
	FieldAlbum  = "album"  // 专辑（ID3v2 TALB）
)

// FieldPlan 是单个标签字段的扫描结果与最终写入计划。
type FieldPlan struct {
	Field      string               `json:"field"`                // 字段名：title/artist/album
	Raw        string               `json:"raw"`                  // 解析得到的原始文本（可能乱码）
	Kind       string               `json:"kind"`                 // media 分级：clean/auto/review/broken
	Fixed      string               `json:"fixed,omitempty"`      // kind=auto 时的修复值
	Candidates []media.TagCandidate `json:"candidates,omitempty"` // kind=review 时的候选，供人工抉择
	Reason     string               `json:"reason,omitempty"`     // 分级原因
	Decision   string               `json:"decision,omitempty"`   // 人工抉择后的最终值
	Decided    bool                 `json:"decided"`              // 是否已由人工给出决定
}

// target 返回本字段实际应写入的文本：
//   - 已人工决定 → 采用决定值（空串视为"不做修改"）；
//   - 未人工决定但可自动修复 → 采用修复值；
//   - 其余（review/broken/clean）→ 不写入。
func (f FieldPlan) target() (string, bool) {
	if f.Decided {
		if f.Decision == "" {
			return "", false
		}
		return f.Decision, true
	}
	if f.Kind == media.TagAuto && f.Fixed != "" {
		return f.Fixed, true
	}
	return "", false
}

// FilePlan 是单个音频文件的扫描结果与写入计划。
type FilePlan struct {
	Path     string      `json:"path"`                 // 展示路径：CLI 为绝对路径，Web 为虚拟路径
	RelPath  string      `json:"relPath"`              // 相对扫描根的路径，用于输出/备份目录结构
	AbsPath  string      `json:"-"`                    // 物理绝对路径（不参与 JSON 序列化）
	ReadOnly bool        `json:"readOnly"`             // 是否位于只读库（仅信息性标记：库内文件可改写，但不能上传）
	HasID3v2 bool        `json:"hasID3v2"`             // 是否已存在 ID3v2 标签
	Version  byte        `json:"id3Version,omitempty"` // ID3v2 主版本：3 或 4
	Fields   []FieldPlan `json:"fields"`               // 标题/歌手/专辑三个字段的计划
	Err      string      `json:"error,omitempty"`      // 扫描失败原因（如标签解析错误）
	Result   string      `json:"result,omitempty"`     // 写入结果：fixed/skipped/failed/unchanged
	WriteErr string      `json:"writeError,omitempty"` // 写入失败原因
}

// CountKind 统计本文件中指定分级的字段数量。
func (p FilePlan) CountKind(kind string) int {
	n := 0
	for _, f := range p.Fields {
		if f.Kind == kind {
			n++
		}
	}
	return n
}

// NeedsWrite 判断本文件是否存在需要写入的字段（自动修复或已人工决定）。
func (p FilePlan) NeedsWrite() bool {
	for _, f := range p.Fields {
		if _, ok := f.target(); ok {
			return true
		}
	}
	return false
}

// Scan 遍历 rootAbs 下的 mp3 文件并生成修复计划。
// displayRoot 决定 FilePlan.Path 的形态：
//   - 传空串（CLI 场景）：Path 直接使用文件的绝对路径；
//   - 传虚拟根路径（Web 场景，如 "影音"）：Path = 虚拟根 + 相对路径，
//     与 decisions.json、前端展示的路径保持一致。
//
// 扫描只读取文件，不产生任何写入；单文件解析失败只记录 Err，不影响其它文件。
func Scan(rootAbs, displayRoot string) ([]FilePlan, error) {
	// 先收集待扫描文件：遍历时跳过回收站目录，避免把待删文件纳入修复
	var files []string
	err := filepath.WalkDir(rootAbs, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			// 单个目录不可读（权限等）不应中断整次扫描：跳过该子树
			if d != nil && d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			// 回收站目录（大小写不敏感）不参与修复
			if strings.EqualFold(d.Name(), ".trash") {
				return fs.SkipDir
			}
			return nil
		}
		// 仅处理 mp3：其它格式不存在本类编码问题
		if strings.EqualFold(filepath.Ext(d.Name()), ".mp3") {
			files = append(files, p)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("遍历目录 %s: %w", rootAbs, err)
	}

	// 按路径排序，保证报告与执行顺序稳定
	sort.Strings(files)

	plans := make([]FilePlan, len(files))
	// 并发解析：标签读取以 I/O 为主，4 个并发足以打满本地磁盘且不占过多内存
	workers := 4
	if workers > len(files) {
		workers = len(files)
	}
	if workers < 1 {
		workers = 1
	}
	var wg sync.WaitGroup
	ch := make(chan int)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range ch {
				abs := files[i]
				rel, err := filepath.Rel(rootAbs, abs)
				if err != nil {
					rel = filepath.Base(abs)
				}
				rel = filepath.ToSlash(rel)
				display := abs
				if displayRoot != "" {
					display = path.Join(displayRoot, rel)
				}
				plans[i] = scanFile(abs, display, rel)
			}
		}()
	}
	for i := range files {
		ch <- i
	}
	close(ch)
	wg.Wait()

	return plans, nil
}

// scanFile 解析单个文件的标签并生成字段计划。
func scanFile(abs, display, rel string) FilePlan {
	p := FilePlan{Path: display, RelPath: rel, AbsPath: abs}

	f, err := os.Open(abs)
	if err != nil {
		p.Err = err.Error()
		return p
	}
	defer f.Close()

	// 只读前 10 字节判断是否已有 ID3v2，供写回时决定"重建标签"还是"新建标签"
	hdr := make([]byte, 10)
	if _, err := io.ReadFull(f, hdr); err == nil && string(hdr[:3]) == "ID3" {
		p.HasID3v2 = true
		p.Version = hdr[3]
	}
	// 回到文件头，交给 dhowden/tag 解析（与服务端展示使用同一实现）
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		p.Err = err.Error()
		return p
	}

	md, err := tag.ReadFrom(f)
	if err != nil {
		// 没有任何标签属于正常情况（不是错误），其余解析失败记录下来供报告展示
		if !errors.Is(err, tag.ErrNoTagsFound) {
			p.Err = err.Error()
		}
		// 无标签时三个字段均为空，按 clean 处理即可
		p.Fields = []FieldPlan{
			{Field: FieldTitle, Kind: media.TagClean},
			{Field: FieldArtist, Kind: media.TagClean},
			{Field: FieldAlbum, Kind: media.TagClean},
		}
		return p
	}

	// 三个字段逐一分析。注意必须使用"未经服务端修复"的原始值：
	// 工具要基于原始字节做判断，不能复用 CachedTagger 的展示值
	raws := []struct {
		name string
		text string
	}{
		{FieldTitle, md.Title()},
		{FieldArtist, md.Artist()},
		{FieldAlbum, md.Album()},
	}
	for _, r := range raws {
		p.Fields = append(p.Fields, analyzeField(r.name, r.text))
	}
	return p
}

// analyzeField 调用 media.AnalyzeTagText 并把结果转成字段计划：
//   - auto 且修复值与原文相同 → 视为 clean（无需写入）；
//   - auto → 记录 Fixed，等待写入；
//   - review/broken → 保留候选与原因，Decided 保持 false，绝不自动写入。
func analyzeField(name, raw string) FieldPlan {
	a := media.AnalyzeTagText(raw)
	kind := a.Kind
	fixed := ""
	switch kind {
	case media.TagAuto:
		if a.Fixed == raw {
			kind = media.TagClean
		} else {
			fixed = a.Fixed
		}
	}
	return FieldPlan{
		Field:      name,
		Raw:        raw,
		Kind:       kind,
		Fixed:      fixed,
		Candidates: a.Candidates,
		Reason:     a.Reason,
	}
}

// Summary 汇总整次扫描的统计结果，供 CLI 与 Web 接口返回。
type Summary struct {
	FilesScanned int `json:"filesScanned"` // 扫描的 mp3 文件数
	FilesToWrite int `json:"filesToWrite"` // 存在可自动写入字段的文件数
	AutoFields   int `json:"autoFields"`   // 可自动修复的字段数
	ReviewFields int `json:"reviewFields"` // 需人工抉择的字段数
	BrokenFields int `json:"brokenFields"` // 字节损坏、无法恢复的字段数
	CleanFields  int `json:"cleanFields"`  // 本身正常的字段数
	ScanErrors   int `json:"scanErrors"`   // 解析失败的文件数
}

// Summarize 统计一批扫描结果。
func Summarize(plans []FilePlan) Summary {
	var s Summary
	s.FilesScanned = len(plans)
	for _, p := range plans {
		if p.Err != "" {
			s.ScanErrors++
		}
		if p.NeedsWrite() {
			s.FilesToWrite++
		}
		s.AutoFields += p.CountKind(media.TagAuto)
		s.ReviewFields += p.CountKind(media.TagReview)
		s.BrokenFields += p.CountKind(media.TagBroken)
		s.CleanFields += p.CountKind(media.TagClean)
	}
	return s
}
