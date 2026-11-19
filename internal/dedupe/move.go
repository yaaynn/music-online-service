// 去重执行：把用户选中的重复文件移动到备份目录（保留原相对目录结构），
// 绝不覆盖同名文件；移动前重新校验「待移动文件」与「保留文件」的哈希一致，
// 避免扫描结果过期导致误移动。执行结果与清单写入 manifest.json 供用户后续自行处理。
// 只读库仅表示"不允许上传"，库内重复文件同样可以移出；
// 跨磁盘移动（如只读库在外接盘）由 fsmove 退化为「复制 → 哈希校验 → 落位 → 删源」。
// 备份目录越界、保留文件缺失/变化等情况逐条返回中文失败原因。
package dedupe

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"music-online-service/internal/fsmove"
	"music-online-service/internal/roots"
)

// errBadBackup 表示备份目录不合法（空、与存储根相同、是文件等）。
var errBadBackup = errors.New("备份目录不合法")

// MoveItem 是待移动的一项：Hash 为扫描时该文件的 SHA-256，KeepPath 为同组保留文件。
type MoveItem struct {
	Path     string `json:"path"`
	Hash     string `json:"hash"`
	KeepPath string `json:"keepPath"`
}

// MoveRequest 是一次去重执行请求。
type MoveRequest struct {
	BackupDir string     `json:"backupDir"`
	Items     []MoveItem `json:"items"`
}

// MovedItem 是单项移动结果。
type MovedItem struct {
	Path      string `json:"path"`
	Ok        bool   `json:"ok"`
	FinalPath string `json:"finalPath,omitempty"`
	Error     string `json:"error,omitempty"`
}

// MoveResult 是一次执行的汇总。
type MoveResult struct {
	BackupDir    string      `json:"backupDir"`
	ManifestPath string      `json:"manifestPath"`
	OkCount      int         `json:"okCount"`
	FreedBytes   int64       `json:"freedBytes"`
	Results      []MovedItem `json:"results"`
}

// manifest 是写入备份目录的清单结构：记录每个文件的原始位置、最终位置与内容哈希。
type manifest struct {
	CreatedAt time.Time       `json:"createdAt"`
	BackupDir string          `json:"backupDir"`
	Items     []manifestEntry `json:"items"`
}

type manifestEntry struct {
	OriginalPath string `json:"originalPath"`
	FinalPath    string `json:"finalPath"`
	Hash         string `json:"hash"`
	Size         int64  `json:"size"`
}

// Move 执行移动：返回逐项结果与清单路径；结构性错误（备份目录非法、空列表）整体失败。
// ctx 取消时停止尚未处理的项目，已完成的项目保留在清单中。
func Move(ctx context.Context, layout *roots.Layout, req MoveRequest) (MoveResult, error) {
	backupRel := path.Clean(strings.ReplaceAll(req.BackupDir, "\\", "/"))
	// 备份目录必须是相对路径且非存储根自身：避免把文件重新散落回原目录树顶层
	if backupRel == "" || backupRel == "." || path.IsAbs(backupRel) {
		return MoveResult{}, fmt.Errorf("%w: 请填写备份目录（如 .dedupe-backup/20260101）", errBadBackup)
	}
	backupAbs, _, err := layout.Resolve(backupRel)
	if err != nil {
		return MoveResult{}, fmt.Errorf("%w: %v", errBadBackup, err)
	}
	// 目标已存在但不是目录时拒绝执行
	if info, statErr := os.Stat(backupAbs); statErr == nil && !info.IsDir() {
		return MoveResult{}, fmt.Errorf("%w: 同名文件已存在", errBadBackup)
	}
	// 备份目录创建失败（权限不足等）整体失败，避免逐项报同样的错误
	if err := os.MkdirAll(backupAbs, 0o755); err != nil {
		return MoveResult{}, fmt.Errorf("%w: 创建目录失败: %v", errBadBackup, err)
	}
	if len(req.Items) == 0 {
		return MoveResult{}, errors.New("没有需要移动的文件")
	}

	result := MoveResult{BackupDir: backupRel, Results: make([]MovedItem, 0, len(req.Items))}
	// 保留文件哈希缓存：同一组的保留文件只计算一次
	keepHashes := make(map[string]string)
	manifestEntries := make([]manifestEntry, 0, len(req.Items))

	for _, item := range req.Items {
		if err := ctx.Err(); err != nil {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "操作已取消"})
			continue
		}
		if item.Path == "" || item.KeepPath == "" || item.Hash == "" {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "缺少路径、哈希或保留文件"})
			continue
		}
		if item.Path == item.KeepPath {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "保留文件与待移动文件不能相同"})
			continue
		}

		srcAbs, _, resolveErr := layout.Resolve(item.Path)
		if resolveErr != nil {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: resolveErr.Error()})
			continue
		}
		// 只读库内文件允许移出：只读库仅限制上传，不限制库内文件的整理
		srcInfo, statErr := os.Stat(srcAbs)
		if statErr != nil {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "文件已不存在"})
			continue
		}
		if srcInfo.IsDir() {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "路径不是文件"})
			continue
		}

		keepAbs, _, keepResolveErr := layout.Resolve(item.KeepPath)
		if keepResolveErr != nil {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "保留文件路径无效: " + keepResolveErr.Error()})
			continue
		}
		// 保留文件可以位于只读库（只读取校验）；不存在则不能保证内容一致
		if keepInfo, keepStatErr := os.Stat(keepAbs); keepStatErr != nil || keepInfo.IsDir() {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "保留文件不存在"})
			continue
		}

		// 保留文件哈希（同一路径只算一次）
		keepHash, cached := keepHashes[keepAbs]
		if !cached {
			keepHash, err = hashFile(ctx, keepAbs)
			if err != nil {
				result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "读取保留文件失败: " + err.Error()})
				continue
			}
			keepHashes[keepAbs] = keepHash
		}
		if keepHash != item.Hash {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "保留文件内容已变化，请重新扫描"})
			continue
		}

		// 重新计算待移动文件哈希：防止扫描后被替换
		srcHash, hashErr := hashFile(ctx, srcAbs)
		if hashErr != nil {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "读取文件失败: " + hashErr.Error()})
			continue
		}
		if srcHash != item.Hash {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "文件内容已变化，请重新扫描"})
			continue
		}

		// 备份目录若与源文件所在目录相同，备份会嵌套进原目录并被后续扫描再次发现，直接拒绝
		if samePath(backupAbs, filepath.Dir(srcAbs)) {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "备份目录不能与源文件所在目录相同"})
			continue
		}

		// 目标路径：备份目录 + 原相对目录结构；重名自动追加序号，绝不覆盖
		relDir := path.Dir(item.Path)
		if relDir == "." {
			relDir = ""
		}
		destDir := filepath.Join(backupAbs, filepath.FromSlash(relDir))
		if mkErr := os.MkdirAll(destDir, 0o755); mkErr != nil {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "创建备份子目录失败: " + mkErr.Error()})
			continue
		}
		destAbs, finalErr := nextFreePath(destDir, filepath.Base(srcAbs))
		if finalErr != nil {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: finalErr.Error()})
			continue
		}
		// 统一走 fsmove：同盘直接 rename；跨盘（如只读库在外接盘）退化为
		// 「复制到临时名 → 哈希校验 → 落位 → 删除源」。校验用扫描时记录的 SHA-256，
		// 复制件对不上即放弃落位并保留源文件，绝不在校验失败时删源。
		verify := func(copiedAbs string) error {
			got, hashErr := hashFile(ctx, copiedAbs)
			if hashErr != nil {
				return fmt.Errorf("读取复制件失败: %w", hashErr)
			}
			if got != item.Hash {
				return errors.New("复制件内容与扫描结果不一致")
			}
			return nil
		}
		if moveErr := fsmove.Move(srcAbs, destAbs, verify); moveErr != nil {
			result.Results = append(result.Results, MovedItem{Path: item.Path, Error: "移动失败: " + moveErr.Error()})
			continue
		}

		finalRel := path.Join(backupRel, relDir, filepath.Base(destAbs))
		result.Results = append(result.Results, MovedItem{Path: item.Path, Ok: true, FinalPath: finalRel})
		result.OkCount++
		result.FreedBytes += srcInfo.Size()
		manifestEntries = append(manifestEntries, manifestEntry{
			OriginalPath: item.Path,
			FinalPath:    finalRel,
			Hash:         item.Hash,
			Size:         srcInfo.Size(),
		})
	}

	// 即使部分失败也写清单：用户可据此知道哪些文件已经实际移动
	manifestName := "manifest-" + time.Now().Format("20060102-150405") + ".json"
	manifestAbs, err := nextFreePath(backupAbs, manifestName)
	if err != nil {
		return result, fmt.Errorf("生成清单文件名失败: %w", err)
	}
	data, err := json.MarshalIndent(manifest{
		CreatedAt: time.Now(),
		BackupDir: backupRel,
		Items:     manifestEntries,
	}, "", "  ")
	if err != nil {
		return result, fmt.Errorf("序列化清单失败: %w", err)
	}
	if err := os.WriteFile(manifestAbs, data, 0o644); err != nil {
		return result, fmt.Errorf("写入清单失败: %w", err)
	}
	result.ManifestPath = path.Join(backupRel, filepath.Base(manifestAbs))
	return result, nil
}

// nextFreePath 在目录下为 name 找一个不冲突的落点：已存在时依次尝试 "name (1).ext"。
// 只做存在性判断；并发写入的竞态由调用方（单次执行串行）避免。
func nextFreePath(dir, name string) (string, error) {
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	candidate := filepath.Join(dir, name)
	for i := 1; ; i++ {
		_, err := os.Lstat(candidate)
		if os.IsNotExist(err) {
			return candidate, nil
		}
		// 权限不足等非「不存在」错误直接返回，避免死循环
		if err != nil {
			return "", err
		}
		candidate = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", base, i, ext))
	}
}

// samePath 比较两个路径是否指向同一位置（先做 Clean，避免 "./a" 与 "a" 误判）。
func samePath(a, b string) bool {
	return filepath.Clean(a) == filepath.Clean(b)
}
