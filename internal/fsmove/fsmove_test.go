// fsmove 测试：同盘 rename、跨盘复制后删源、校验失败保留源、目录递归、结构比对
package fsmove

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// writeFile 在 dir 下创建 content 内容的文件并返回绝对路径。
func writeFile(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("创建父目录失败: %v", err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("写入文件失败: %v", err)
	}
	return path
}

// readFile 读取文件内容，失败即终止用例。
func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取 %s 失败: %v", path, err)
	}
	return string(data)
}

// TestMoveSameDeviceRenames 校验同盘移动走 rename：内容不变、源消失。
func TestMoveSameDeviceRenames(t *testing.T) {
	dir := t.TempDir()
	src := writeFile(t, dir, "src.mp3", "hello")
	dst := filepath.Join(dir, "dst.mp3")

	if err := Move(src, dst, nil); err != nil {
		t.Fatalf("移动失败: %v", err)
	}
	if got := readFile(t, dst); got != "hello" {
		t.Fatalf("目标内容 = %q", got)
	}
	if _, err := os.Stat(src); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("源应已不存在: %v", err)
	}
}

// TestMoveAcrossCopiesFileAndRemovesSource 直接调用跨设备分支：
// 复制件内容与权限正确，源在复制成功后删除。
func TestMoveAcrossCopiesFileAndRemovesSource(t *testing.T) {
	dir := t.TempDir()
	src := writeFile(t, dir, "src.mp3", "copy-me")
	dst := filepath.Join(dir, "dst.mp3")

	if err := moveAcross(src, dst, nil); err != nil {
		t.Fatalf("跨设备移动失败: %v", err)
	}
	if got := readFile(t, dst); got != "copy-me" {
		t.Fatalf("目标内容 = %q", got)
	}
	info, err := os.Stat(dst)
	if err != nil {
		t.Fatalf("目标不存在: %v", err)
	}
	if info.Mode().Perm() != 0o644 {
		t.Fatalf("权限未保留: %v", info.Mode().Perm())
	}
	if _, err := os.Stat(src); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("源应已删除: %v", err)
	}
	// 目标目录不应残留临时产物
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读取目录失败: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "dst.mp3" {
		t.Fatalf("目录残留: %v", entries)
	}
}

// TestMoveAcrossDirectory 校验目录递归复制：结构与内容完整，源目录删除。
func TestMoveAcrossDirectory(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "album/a.mp3", "a")
	writeFile(t, dir, "album/sub/b.flac", "bb")
	dst := filepath.Join(dir, "moved")

	if err := moveAcross(filepath.Join(dir, "album"), dst, nil); err != nil {
		t.Fatalf("目录移动失败: %v", err)
	}
	if got := readFile(t, filepath.Join(dst, "a.mp3")); got != "a" {
		t.Fatalf("a.mp3 内容 = %q", got)
	}
	if got := readFile(t, filepath.Join(dst, "sub", "b.flac")); got != "bb" {
		t.Fatalf("b.flac 内容 = %q", got)
	}
	if _, err := os.Stat(filepath.Join(dir, "album")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("源目录应已删除: %v", err)
	}
}

// TestMoveAcrossVerifyFailureKeepsSource 校验失败时必须清理复制件并保留源。
func TestMoveAcrossVerifyFailureKeepsSource(t *testing.T) {
	dir := t.TempDir()
	src := writeFile(t, dir, "src.mp3", "keep")
	dst := filepath.Join(dir, "dst.mp3")

	verifyErr := errors.New("哈希不一致")
	err := moveAcross(src, dst, func(copied string) error {
		// 校验函数收到的是临时副本，且尚未落位
		if copied == dst {
			t.Fatalf("校验应针对临时文件而非最终目标")
		}
		if got := readFile(t, copied); got != "keep" {
			t.Fatalf("临时副本内容 = %q", got)
		}
		return verifyErr
	})
	if !errors.Is(err, verifyErr) {
		t.Fatalf("应返回校验错误，实际: %v", err)
	}
	if _, err := os.Stat(dst); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("校验失败不应落位目标: %v", err)
	}
	if got := readFile(t, src); got != "keep" {
		t.Fatalf("源文件必须保留，内容 = %q", got)
	}
	// 临时产物应被清理
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读取目录失败: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "src.mp3" {
		t.Fatalf("目录残留: %v", entries)
	}
}

// TestMoveMissingSourceReturnsError 非跨设备错误原样返回，不做复制。
func TestMoveMissingSourceReturnsError(t *testing.T) {
	dir := t.TempDir()
	err := Move(filepath.Join(dir, "missing.mp3"), filepath.Join(dir, "dst.mp3"), nil)
	if err == nil {
		t.Fatal("源不存在时应返回错误")
	}
}

// TestCompareTreeDetectsContentSizeMismatch 结构比对能发现总字节差异。
func TestCompareTreeDetectsContentSizeMismatch(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "src/a.mp3", "1234")
	writeFile(t, dir, "dst/a.mp3", "12")
	if err := compareTree(filepath.Join(dir, "src"), filepath.Join(dir, "dst")); err == nil {
		t.Fatal("字节数不同时应判定不一致")
	}
}
