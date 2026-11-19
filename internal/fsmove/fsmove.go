// Package fsmove 提供文件/目录移动的统一实现：
// 优先使用 os.Rename（同盘、原子、零拷贝）；跨设备（EXDEV）时退化为
// 「复制到目标同目录的唯一临时名 → 校验 → 落位 → 删除源」。
// 任一步失败都会清理临时产物并保留源文件，避免出现半成品或数据丢失。
package fsmove

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// VerifyFunc 在校验复制件时调用：参数是尚未落位的临时绝对路径。
// 返回非 nil 表示校验失败，此时源文件必须保持不动。
type VerifyFunc func(copiedAbs string) error

// Move 把 srcAbs 移动到 dstAbs（两者均为绝对路径，且目标必须不存在、父目录必须已存在）。
// 同盘直接 rename；跨盘走 moveAcross（复制 → 校验 → 落位 → 删除源）。
// verify 为 nil 时，跨盘模式按「相对路径清单 + 总字节数」比对源与复制件。
func Move(srcAbs, dstAbs string, verify VerifyFunc) error {
	err := os.Rename(srcAbs, dstAbs)
	if err == nil {
		return nil
	}
	// 只有跨设备错误才值得复制；权限不足、目标已存在等错误原样返回
	if !errors.Is(err, syscall.EXDEV) {
		return err
	}
	return moveAcross(srcAbs, dstAbs, verify)
}

// moveAcross 执行跨设备移动：复制到临时名 → 校验 → 正式落位 → 删除源。
// 单独拆出便于在测试中直接覆盖跨设备分支（无需真实跨卷环境）。
func moveAcross(srcAbs, dstAbs string, verify VerifyFunc) error {
	// 临时名与最终目标同目录，保证「临时名 → 正式名」仍是同盘原子 rename
	tmpAbs, err := tempSibling(dstAbs)
	if err != nil {
		return err
	}
	if err := copyTree(srcAbs, tmpAbs); err != nil {
		// 复制失败：清理半成品，源文件不动
		_ = os.RemoveAll(tmpAbs)
		return fmt.Errorf("跨设备复制 %q → %q 失败: %w", srcAbs, dstAbs, err)
	}
	// 校验复制件：调用方校验优先（如去重的 SHA-256），否则按结构比对
	if verify != nil {
		if err := verify(tmpAbs); err != nil {
			_ = os.RemoveAll(tmpAbs)
			return fmt.Errorf("复制件校验失败，源文件未删除: %w", err)
		}
	} else if err := compareTree(srcAbs, tmpAbs); err != nil {
		_ = os.RemoveAll(tmpAbs)
		return fmt.Errorf("复制件校验失败，源文件未删除: %w", err)
	}
	// 临时名改为正式名（同盘，原子）
	if err := os.Rename(tmpAbs, dstAbs); err != nil {
		_ = os.RemoveAll(tmpAbs)
		return fmt.Errorf("复制件落位到 %q 失败: %w", dstAbs, err)
	}
	// 复制件已可靠落位后才删除源；删除失败时目标保留、源可能残留，如实返回错误
	if err := os.RemoveAll(srcAbs); err != nil {
		return fmt.Errorf("源 %q 已复制到 %q，但删除源失败: %w", srcAbs, dstAbs, err)
	}
	return nil
}

// tempSibling 在目标同目录下生成一个不冲突的隐藏临时名。
func tempSibling(dstAbs string) (string, error) {
	dir := filepath.Dir(dstAbs)
	base := filepath.Base(dstAbs)
	for attempt := 0; attempt < 5; attempt++ {
		buf := make([]byte, 8)
		if _, err := rand.Read(buf); err != nil {
			return "", fmt.Errorf("生成临时文件名失败: %w", err)
		}
		candidate := filepath.Join(dir, "."+base+".moving-"+hex.EncodeToString(buf))
		if _, err := os.Lstat(candidate); errors.Is(err, fs.ErrNotExist) {
			return candidate, nil
		}
	}
	return "", errors.New("无法生成不冲突的临时文件名")
}

// copyTree 递归复制文件、目录与符号链接，保留权限位与修改时间。
// 不支持设备文件、管道等特殊类型（音乐库场景不会出现，出现时明确报错）。
func copyTree(srcAbs, dstAbs string) error {
	info, err := os.Lstat(srcAbs)
	if err != nil {
		return err
	}
	switch {
	case info.Mode()&os.ModeSymlink != 0:
		// 符号链接按链接本身复制，不跟随其指向
		target, err := os.Readlink(srcAbs)
		if err != nil {
			return err
		}
		return os.Symlink(target, dstAbs)
	case info.IsDir():
		if err := os.Mkdir(dstAbs, info.Mode().Perm()); err != nil {
			return err
		}
		entries, err := os.ReadDir(srcAbs)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if err := copyTree(filepath.Join(srcAbs, entry.Name()), filepath.Join(dstAbs, entry.Name())); err != nil {
				return err
			}
		}
		// 子项写入会改变目录 mtime，最后再恢复
		return os.Chtimes(dstAbs, info.ModTime(), info.ModTime())
	case info.Mode().IsRegular():
		return copyFile(srcAbs, dstAbs, info)
	default:
		return fmt.Errorf("不支持跨设备复制的文件类型: %s", srcAbs)
	}
}

// copyFile 复制单个普通文件：写入后 Sync 落盘，再恢复权限与修改时间。
// 任一环节失败都删除半成品并返回错误。
func copyFile(srcAbs, dstAbs string, info fs.FileInfo) error {
	in, err := os.Open(srcAbs)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dstAbs, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
	if err != nil {
		return err
	}
	// 先复制内容，再落盘、关闭；任一失败都要删除半成品
	_, copyErr := io.Copy(out, in)
	syncErr := out.Sync()
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(dstAbs)
		return copyErr
	}
	if syncErr != nil {
		_ = os.Remove(dstAbs)
		return syncErr
	}
	if closeErr != nil {
		_ = os.Remove(dstAbs)
		return closeErr
	}
	// OpenFile 的权限会受 umask 影响，这里按源权限显式恢复
	if err := os.Chmod(dstAbs, info.Mode().Perm()); err != nil {
		return err
	}
	return os.Chtimes(dstAbs, info.ModTime(), info.ModTime())
}

// treeSummary 是树结构摘要：相对路径清单（含类型）+ 普通文件总字节数。
type treeSummary struct {
	paths []string
	bytes int64
}

// summarize 遍历 root 生成摘要；相对路径按 WalkDir 的字典序排列，可直接逐项比对。
func summarize(root string) (treeSummary, error) {
	summary := treeSummary{}
	err := filepath.WalkDir(root, func(current string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, current)
		if err != nil {
			return err
		}
		// 路径与类型一起比对，避免同名但类型不同（文件/目录/链接）被误判为一致
		summary.paths = append(summary.paths, rel+"|"+entry.Type().String())
		if entry.Type().IsRegular() {
			info, err := entry.Info()
			if err != nil {
				return err
			}
			summary.bytes += info.Size()
		}
		return nil
	})
	return summary, err
}

// compareTree 校验复制件与源在结构与大小上一致；用于未提供自定义校验的场景。
func compareTree(srcAbs, dstAbs string) error {
	srcSummary, err := summarize(srcAbs)
	if err != nil {
		return err
	}
	dstSummary, err := summarize(dstAbs)
	if err != nil {
		return err
	}
	if len(srcSummary.paths) != len(dstSummary.paths) || srcSummary.bytes != dstSummary.bytes {
		return fmt.Errorf("结构不一致：源 %d 项/%d 字节，复制件 %d 项/%d 字节",
			len(srcSummary.paths), srcSummary.bytes, len(dstSummary.paths), dstSummary.bytes)
	}
	for i := range srcSummary.paths {
		if srcSummary.paths[i] != dstSummary.paths[i] {
			return fmt.Errorf("路径不一致：%q ≠ %q", srcSummary.paths[i], dstSummary.paths[i])
		}
	}
	return nil
}
