// 本文件负责把修复计划落盘：支持两种写入方式，并在写入前后做自检。
//
//	out       输出副本到指定目录，源文件零改动；
//	in-place  原地改写源文件，必须先备份到 BackupDir（工具层面强制要求）。
//
// 安全约束：
//  1. 只写"可自动修复"或"已人工决定"的字段，review/broken 一律跳过；
//  2. 先写同目录临时文件 → 回读校验（字段值 + 音频长度）→ 原子 rename；
//  3. out 模式的目标路径与源文件相同时直接拒绝，避免退化成无备份的原地写。
//
// 只读库仅表示"不允许上传"，库内文件允许原地改写（备份要求与其他目录一致）。
package tagfix

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/dhowden/tag"
)

// 写入方式常量。
const (
	ModeOut     = "out"      // 输出副本，源文件不动
	ModeInPlace = "in-place" // 原地改写，需要备份目录
)

// WriteOptions 是写入参数。
type WriteOptions struct {
	Mode      string // ModeOut 或 ModeInPlace
	OutDir    string // Mode=out 时的输出根目录
	BackupDir string // Mode=in-place 时的备份根目录（必填）
}

// WriteResult 是整批写入的统计结果。
type WriteResult struct {
	Fixed     int `json:"fixed"`     // 成功写入的文件数
	Unchanged int `json:"unchanged"` // 无需写入（未变化）的文件数
	Failed    int `json:"failed"`    // 写入失败的文件数
}

// Decision 是一条人工抉择记录，对应 decisions.json 中的一项。
// Path 与 FieldPlan.Path 一致（CLI 为绝对路径，Web 为虚拟路径）。
type Decision struct {
	Path  string `json:"path"`  // 文件路径
	Field string `json:"field"` // 字段：title/artist/album
	Value string `json:"value"` // 最终文本；空串表示不做修改
}

// SetDecisions 把人工抉择应用到扫描结果上，返回成功匹配的条数。
// 未匹配到文件或字段的决定会被忽略（由调用方根据数量差提示用户）。
func SetDecisions(plans []FilePlan, decisions []Decision) int {
	index := make(map[string]int, len(plans))
	for i := range plans {
		index[plans[i].Path] = i
	}
	applied := 0
	for _, d := range decisions {
		i, ok := index[d.Path]
		if !ok {
			continue
		}
		for j := range plans[i].Fields {
			f := &plans[i].Fields[j]
			if f.Field != d.Field {
				continue
			}
			f.Decision = d.Value
			f.Decided = true
			applied++
			break
		}
	}
	return applied
}

// Apply 执行写入并返回统计结果；每个文件的成败记录在 FilePlan.Result / WriteErr 上。
// 单个文件失败不会中断整批处理。
func Apply(plans []FilePlan, opt WriteOptions) WriteResult {
	var res WriteResult
	for i := range plans {
		p := &plans[i]
		// 没有可写字段：跳过（out 模式下也不复制未变化的文件）
		if !p.NeedsWrite() {
			p.Result = "unchanged"
			res.Unchanged++
			continue
		}
		// 原地写入必须提供备份目录（无论源是否位于只读库，都强制备份）
		if opt.Mode == ModeInPlace && opt.BackupDir == "" {
			p.Result = "failed"
			p.WriteErr = "原地写入必须指定备份目录"
			res.Failed++
			continue
		}

		replacements, targets := buildReplacements(*p)
		orig, err := os.ReadFile(p.AbsPath)
		if err != nil {
			p.Result = "failed"
			p.WriteErr = fmt.Sprintf("读取源文件: %v", err)
			res.Failed++
			continue
		}
		newData, tagLen, audioLen := buildFile(orig, replacements)

		// 目标路径：原地写回源文件，或按相对路径落到输出目录
		dest := p.AbsPath
		if opt.Mode == ModeOut {
			dest = filepath.Join(opt.OutDir, filepath.FromSlash(p.RelPath))
			// 防止输出目录与源目录重合导致"无备份的原地写"
			if samePath(dest, p.AbsPath) {
				p.Result = "failed"
				p.WriteErr = "输出路径与源文件相同，请更换输出目录"
				res.Failed++
				continue
			}
		}

		// 原地写入前先备份原件；备份已存在则视为冲突，避免覆盖上一次的备份
		if opt.Mode == ModeInPlace {
			backup := filepath.Join(opt.BackupDir, filepath.FromSlash(p.RelPath))
			if _, err := os.Stat(backup); err == nil {
				p.Result = "failed"
				p.WriteErr = "备份文件已存在，拒绝覆盖: " + backup
				res.Failed++
				continue
			}
			if err := writeFileAtomic(backup, orig, nil); err != nil {
				p.Result = "failed"
				p.WriteErr = fmt.Sprintf("写入备份: %v", err)
				res.Failed++
				continue
			}
		}

		// 写入临时文件 → 回读校验 → 原子替换
		err = writeFileAtomic(dest, newData, func(tmpPath string) error {
			return verifyWritten(tmpPath, tagLen, audioLen, targets)
		})
		if err != nil {
			p.Result = "failed"
			p.WriteErr = fmt.Sprintf("写入: %v", err)
			res.Failed++
			continue
		}
		p.Result = "fixed"
		res.Fixed++
	}
	return res
}

// writeFileAtomic 把 data 写到 dest：先写同目录临时文件，校验通过后原子 rename。
// verify 不为 nil 时会拿到临时文件路径做回读校验；校验失败保留原目标文件不变。
func writeFileAtomic(dest string, data []byte, verify func(tmpPath string) error) error {
	dir := filepath.Dir(dest)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tagfix-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	// 失败路径统一清理临时文件；成功 rename 后把 tmpPath 置空避免误删
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	// 落盘前 fsync，降低断电导致的半文件风险
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if verify != nil {
		if err := verify(tmpPath); err != nil {
			return err
		}
	}
	if err := os.Rename(tmpPath, dest); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// verifyWritten 回读校验临时文件：
//  1. 用 dhowden/tag 重新解析，逐字段比对期望值；
//  2. 解析新标签头得到音频起点，确认音频长度与原始文件一致。
func verifyWritten(path string, tagLen, wantAudioLen int, targets map[string]string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("回读打开失败: %w", err)
	}
	defer f.Close()

	md, err := tag.ReadFrom(f)
	if err != nil {
		return fmt.Errorf("回读标签失败: %w", err)
	}
	for field, want := range targets {
		var got string
		switch field {
		case FieldTitle:
			got = md.Title()
		case FieldArtist:
			got = md.Artist()
		case FieldAlbum:
			got = md.Album()
		default:
			continue
		}
		if got != want {
			return fmt.Errorf("字段 %s 回读不符：期望 %q，实际 %q", field, want, got)
		}
	}

	// 校验标签头与音频长度：避免写坏标签长度导致音频被截断或错位
	hdr := make([]byte, 10)
	if _, err := f.ReadAt(hdr, 0); err != nil {
		return fmt.Errorf("读取新标签头失败: %w", err)
	}
	if string(hdr[:3]) != "ID3" {
		return fmt.Errorf("新文件缺少 ID3v2 头")
	}
	audioOffset := 10 + syncsafeToInt(hdr[6:10])
	if audioOffset != tagLen {
		return fmt.Errorf("标签长度不一致：头声明 %d，实际写入 %d", audioOffset, tagLen)
	}
	st, err := f.Stat()
	if err != nil {
		return fmt.Errorf("读取文件大小失败: %w", err)
	}
	if got := int(st.Size()) - audioOffset; got != wantAudioLen {
		return fmt.Errorf("音频长度不一致：期望 %d，实际 %d", wantAudioLen, got)
	}
	return nil
}

// samePath 判断两个路径是否指向同一位置（比较清理后的绝对形式）。
func samePath(a, b string) bool {
	aa, errA := filepath.Abs(a)
	bb, errB := filepath.Abs(b)
	if errA != nil || errB != nil {
		return filepath.Clean(a) == filepath.Clean(b)
	}
	return aa == bb
}
