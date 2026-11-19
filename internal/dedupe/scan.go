// 去重扫描：按文件大小预筛 → 对同大小候选计算 SHA-256 → 哈希相同即判为重复。
// 只扫描音频白名单内的文件，跳过回收站（.trash）与默认备份目录（.dedupe-backup），
// 避免把已清理的旧副本重新纳入结果；只读库参与比较，其文件同样可以作为待移动项
// （只读库仅限制上传，不限制库内文件的整理）。
// 扫描过程通过 Event 回调汇报阶段与进度，HTTP 层据此输出 NDJSON 流式响应。
package dedupe

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"music-online-service/internal/media"
	"music-online-service/internal/roots"
)

// 默认备份目录名：扫描时跳过，避免把上一次去重的产物当成新的重复文件
const backupDirName = ".dedupe-backup"

// audioExts 是参与去重的音频扩展名（与 media 包标签解析白名单保持一致）
var audioExts = map[string]bool{
	".mp3":  true,
	".flac": true,
	".ogg":  true,
	".oga":  true,
	".m4a":  true,
	".mp4":  true,
	".wav":  true,
}

// TagLookup 是文件标签查询函数（与 files.TagLookup 同签名）：
// 扫描结果展示标题/歌手/时长时复用同一缓存实例，不重复解析。
type TagLookup func(absPath string) *media.MediaInfo

// Options 是扫描参数。
type Options struct {
	Path             string // 扫描起点（虚拟相对路径）；空串表示存储根
	IncludeLibraries bool   // 为 true 且 Path 为空时，额外扫描全部只读库
	MinSize          int64  // 小于该字节数的文件跳过（0 表示不限制）
}

// File 是重复组中的一个文件。
type File struct {
	Path     string           `json:"path"`     // 虚拟相对路径（与文件页/播放接口一致）
	Name     string           `json:"name"`     // 文件名
	Size     int64            `json:"size"`     // 字节数
	ModTime  time.Time        `json:"modTime"`  // 修改时间
	ReadOnly bool             `json:"readOnly"` // 位于只读库时为 true（仅信息性标记：库内文件可移动，但不能上传）
	Media    *media.MediaInfo `json:"media"`    // 音频标签；无标签时为 nil
	Hash     string           `json:"hash"`     // SHA-256（小写十六进制）
}

// Group 是内容完全相同的文件集合（至少 2 个）。
type Group struct {
	Hash  string `json:"hash"`
	Size  int64  `json:"size"`
	Files []File `json:"files"`
}

// Summary 是扫描汇总。
type Summary struct {
	GroupCount       int   `json:"groupCount"`       // 重复组数
	DuplicateFiles   int   `json:"duplicateFiles"`   // 每组保留一份后多余的文件数
	ReclaimableBytes int64 `json:"reclaimableBytes"` // 多余文件的总字节数
	ScannedFiles     int   `json:"scannedFiles"`     // 收集到的音频文件数
	HashedFiles      int   `json:"hashedFiles"`      // 实际计算哈希的文件数
	ElapsedMS        int64 `json:"elapsedMs"`        // 扫描耗时（毫秒）
}

// ScanError 是单个文件在收集或哈希阶段的失败记录（不影响整次扫描）。
type ScanError struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// ScanResult 是扫描的完整结果。
type ScanResult struct {
	Groups  []Group     `json:"groups"`
	Summary Summary     `json:"summary"`
	Errors  []ScanError `json:"errors"`
}

// Event 是流式进度事件；Type 取值 walking / hashing / progress。
type Event struct {
	Type    string // walking（收集阶段）/ hashing（开始哈希）/ progress（哈希进度）
	Total   int    // 哈希阶段待计算文件总数
	Scanned int    // 已收集文件数：walking 阶段为当前进度，hashing 阶段固定为收集总数
	Hashed  int    // 已哈希文件数
	Current string // 当前处理的虚拟路径
}

// scanTarget 是一个扫描根：abs 为物理目录，base 为该根的虚拟路径前缀，
// readOnly 标记该根是否属于只读库（仅作结果标记：库内文件可以移动，但不能上传）。
type scanTarget struct {
	abs      string
	base     string // 虚拟前缀（存储根为空串，只读库为库名）
	readOnly bool
}

// scanFile 是收集阶段暂存的候选文件（尚未计算哈希）。
type scanFile struct {
	abs      string
	virtual  string
	size     int64
	modTime  time.Time
	readOnly bool
}

// Scan 执行一次扫描：emit 可为 nil；返回结果包含重复组、统计与逐文件错误。
// 调用方需保证 layout 非空；lookup 可为 nil（此时不填充 Media）。
// ctx 取消时尽快返回，已收集的数据不落盘。
func Scan(ctx context.Context, layout *roots.Layout, lookup TagLookup, opts Options, emit func(Event)) (ScanResult, error) {
	start := time.Now()
	// 事件推送节流：大库逐文件推送会产生过多小包，限制到每 100ms 一次
	var lastEmit time.Time
	emitEvent := func(ev Event) {
		if emit == nil {
			return
		}
		now := time.Now()
		// forcing=false：仅在距上次推送超过 100ms 时发送；
		// 阶段切换与结束由调用方直接发送，不受节流影响
		if now.Sub(lastEmit) < 100*time.Millisecond {
			return
		}
		lastEmit = now
		emit(ev)
	}

	targets, err := resolveTargets(layout, opts)
	if err != nil {
		return ScanResult{}, err
	}

	// 收集阶段：遍历目录，记录候选文件并按大小计数（用于跳过哈希的唯一大小文件）
	candidates := make([]scanFile, 0, 1024)
	sizeCounts := make(map[int64]int)
	errors := make([]ScanError, 0)
	for _, target := range targets {
		if err := ctx.Err(); err != nil {
			return ScanResult{}, err
		}
		walkErr := filepath.WalkDir(target.abs, func(absPath string, d fs.DirEntry, walkErr error) error {
			// 目录不可读等错误只记录，不中断整次扫描
			if walkErr != nil {
				errors = append(errors, ScanError{Path: virtualPath(target, absPath), Message: walkErr.Error()})
				if d != nil && d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			// 跳过回收站与默认备份目录（仅跳过扫描根以下的同名目录）
			if d.IsDir() {
				if absPath != target.abs {
					name := strings.ToLower(d.Name())
					if name == ".trash" || name == backupDirName {
						return fs.SkipDir
					}
				}
				return nil
			}
			// 不跟随符号链接；非普通文件（设备、管道等）跳过
			if d.Type()&fs.ModeSymlink != 0 || !d.Type().IsRegular() {
				return nil
			}
			// 扩展名不在音频白名单内直接跳过
			if !audioExts[strings.ToLower(filepath.Ext(d.Name()))] {
				return nil
			}
			info, statErr := d.Info()
			if statErr != nil {
				errors = append(errors, ScanError{Path: virtualPath(target, absPath), Message: statErr.Error()})
				return nil
			}
			size := info.Size()
			if size <= 0 || size < opts.MinSize {
				return nil
			}
			candidates = append(candidates, scanFile{
				abs:      absPath,
				virtual:  virtualPath(target, absPath),
				size:     size,
				modTime:  info.ModTime(),
				readOnly: target.readOnly,
			})
			sizeCounts[size]++
			emitEvent(Event{Type: "walking", Scanned: len(candidates), Current: virtualPath(target, absPath)})
			return nil
		})
		if walkErr != nil {
			// 仅上下文取消视为整体失败；其他遍历错误已在回调内逐条记录
			if ctx.Err() != nil {
				return ScanResult{}, ctx.Err()
			}
			errors = append(errors, ScanError{Path: target.base, Message: walkErr.Error()})
		}
	}

	// 哈希阶段：只有大小出现至少两次的文件才值得计算 SHA-256
	hashCandidates := make([]scanFile, 0, len(candidates))
	for _, f := range candidates {
		if sizeCounts[f.size] >= 2 {
			hashCandidates = append(hashCandidates, f)
		}
	}

	if emit != nil {
		// Scanned 带上收集总数，供前端把「收集数量」与「校验数量」分开显示
		emit(Event{Type: "hashing", Total: len(hashCandidates), Scanned: len(candidates)})
	}

	byHash := make(map[string][]File)
	hashed := 0
	for _, f := range hashCandidates {
		if err := ctx.Err(); err != nil {
			return ScanResult{}, err
		}
		hash, hashErr := hashFile(ctx, f.abs)
		if hashErr != nil {
			// 取消导致的失败直接返回；其他读取错误逐条记录并继续
			if ctx.Err() != nil {
				return ScanResult{}, ctx.Err()
			}
			errors = append(errors, ScanError{Path: f.virtual, Message: hashErr.Error()})
			continue
		}
		hashed++
		// 标签查询失败返回 nil 不影响去重判定
		var info *media.MediaInfo
		if lookup != nil {
			info = lookup(f.abs)
		}
		byHash[hash] = append(byHash[hash], File{
			Path:     f.virtual,
			Name:     filepath.Base(f.virtual),
			Size:     f.size,
			ModTime:  f.modTime,
			ReadOnly: f.readOnly,
			Media:    info,
			Hash:     hash,
		})
		emitEvent(Event{Type: "progress", Total: len(hashCandidates), Hashed: hashed, Scanned: len(candidates), Current: f.virtual})
	}

	// 只保留至少两个文件的哈希组；组内按路径升序（「保留第一个」即以该顺序的第一项为准）
	groups := make([]Group, 0, len(byHash))
	duplicateFiles := 0
	var reclaimable int64
	for hash, files := range byHash {
		if len(files) < 2 {
			continue
		}
		sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
		groups = append(groups, Group{Hash: hash, Size: files[0].Size, Files: files})
		duplicateFiles += len(files) - 1
		reclaimable += files[0].Size * int64(len(files)-1)
	}
	// 可释放空间大的组优先，便于用户先处理最有价值的部分
	sort.Slice(groups, func(i, j int) bool {
		ri := groups[i].Size * int64(len(groups[i].Files)-1)
		rj := groups[j].Size * int64(len(groups[j].Files)-1)
		if ri != rj {
			return ri > rj
		}
		return groups[i].Hash < groups[j].Hash
	})

	return ScanResult{
		Groups: groups,
		Summary: Summary{
			GroupCount:       len(groups),
			DuplicateFiles:   duplicateFiles,
			ReclaimableBytes: reclaimable,
			ScannedFiles:     len(candidates),
			HashedFiles:      hashed,
			ElapsedMS:        time.Since(start).Milliseconds(),
		},
		Errors: errors,
	}, nil
}

// resolveTargets 把扫描参数解析为一组物理根与虚拟前缀。
func resolveTargets(layout *roots.Layout, opts Options) ([]scanTarget, error) {
	// 指定了起点：只扫描该子树；起点可以是只读库内的目录
	if opts.Path != "" {
		abs, readOnly, err := layout.Resolve(opts.Path)
		if err != nil {
			return nil, fmt.Errorf("解析扫描路径: %w", err)
		}
		info, statErr := os.Stat(abs)
		if statErr != nil {
			return nil, fmt.Errorf("读取扫描目录: %w", statErr)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("路径不是目录")
		}
		return []scanTarget{{abs: abs, base: virtualBase(opts.Path), readOnly: readOnly}}, nil
	}

	// 未指定起点：默认存储根；可选追加全部只读库
	targets := []scanTarget{{abs: layout.Storage, base: ""}}
	if opts.IncludeLibraries {
		for _, lib := range layout.Libraries {
			targets = append(targets, scanTarget{abs: lib.Path, base: lib.Name, readOnly: true})
		}
	}
	return targets, nil
}

// virtualBase 把扫描起点的虚拟路径规整为前缀："" / "." 视为空串。
func virtualBase(rel string) string {
	cleaned := path.Clean(strings.ReplaceAll(rel, "\\", "/"))
	if cleaned == "." || cleaned == "/" {
		return ""
	}
	return strings.Trim(cleaned, "/")
}

// virtualPath 把物理绝对路径换算成对外虚拟路径：存储根直接相对，只读库带库名前缀。
func virtualPath(target scanTarget, absPath string) string {
	rel, err := filepath.Rel(target.abs, absPath)
	if err != nil {
		return absPath
	}
	rel = filepath.ToSlash(rel)
	if target.base == "" {
		return rel
	}
	return path.Join(target.base, rel)
}

// hashFile 以流式计算文件的 SHA-256，避免把大文件读入内存；每读一块都检查取消。
func hashFile(ctx context.Context, absPath string) (string, error) {
	f, err := os.Open(absPath)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	buf := make([]byte, 1<<20) // 1MiB：兼顾吞吐与取消响应
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		n, readErr := f.Read(buf)
		if n > 0 {
			if _, err := h.Write(buf[:n]); err != nil {
				return "", err
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", readErr
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
