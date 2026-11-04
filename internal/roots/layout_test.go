package roots

import (
	"os"
	"path/filepath"
	"testing"
)

// TestResolveStorage 验证：普通相对路径解析到存储根，且标记为可写。
func TestResolveStorage(t *testing.T) {
	storage := t.TempDir()
	l := NewSingle(storage)

	// 根目录本身：空串与 "." 都解析到存储根
	for _, rel := range []string{"", "."} {
		abs, readOnly, err := l.Resolve(rel)
		if err != nil {
			t.Fatalf("Resolve(%q) 不应报错: %v", rel, err)
		}
		if readOnly {
			t.Errorf("Resolve(%q) 应标记为可写", rel)
		}
		if filepath.Clean(abs) != filepath.Clean(storage) {
			t.Errorf("Resolve(%q) 应解析到存储根 %q，实际 %q", rel, storage, abs)
		}
	}

	// 子路径：拼接在存储根下
	abs, readOnly, err := l.Resolve("a/b.mp3")
	if err != nil {
		t.Fatalf("Resolve 子路径不应报错: %v", err)
	}
	if readOnly {
		t.Error("存储根下的子路径应标记为可写")
	}
	want := filepath.Join(storage, "a", "b.mp3")
	if abs != want {
		t.Errorf("子路径应解析为 %q，实际 %q", want, abs)
	}
}

// TestResolveLibrary 验证：挂载名（含大小写变体）解析到只读库根，
// 库内子路径解析到库内物理路径，均标记为只读。
func TestResolveLibrary(t *testing.T) {
	storage := t.TempDir()
	libDir := t.TempDir()
	l := &Layout{
		Storage:   storage,
		Libraries: []Library{{Name: "音乐库", Path: libDir}},
	}

	// 挂载根：只读，指向库根
	abs, readOnly, err := l.Resolve("音乐库")
	if err != nil {
		t.Fatalf("Resolve 挂载根不应报错: %v", err)
	}
	if !readOnly {
		t.Error("只读库挂载根应标记为只读")
	}
	if filepath.Clean(abs) != filepath.Clean(libDir) {
		t.Errorf("挂载根应解析为 %q，实际 %q", libDir, abs)
	}

	// 库内子路径：拼接在库根下，仍为只读
	abs, readOnly, err = l.Resolve("音乐库/专辑/1.mp3")
	if err != nil {
		t.Fatalf("Resolve 库内路径不应报错: %v", err)
	}
	if !readOnly {
		t.Error("只读库内路径应标记为只读")
	}
	want := filepath.Join(libDir, "专辑", "1.mp3")
	if abs != want {
		t.Errorf("库内路径应解析为 %q，实际 %q", want, abs)
	}

	// 大小写变体：与 macOS 大小写不敏感文件系统行为一致，同样命中挂载
	abs, readOnly, err = l.Resolve("音乐库/Album/x.flac")
	if err != nil || !readOnly {
		t.Fatalf("库内路径应解析成功且只读，实际 err=%v readOnly=%v", err, readOnly)
	}
	if filepath.Clean(abs) != filepath.Join(libDir, "Album", "x.flac") {
		t.Errorf("库内路径落点错误: %q", abs)
	}
}

// TestResolveCaseInsensitiveMount 验证挂载名匹配大小写不敏感：
// 请求 "MUSIC" 仍应命中配置名为 "Music" 的库。本测试不依赖真实文件系统，
// 仅断言解析结果与只读标记。
func TestResolveCaseInsensitiveMount(t *testing.T) {
	storage := t.TempDir()
	libDir := t.TempDir()
	l := &Layout{
		Storage:   storage,
		Libraries: []Library{{Name: "Music", Path: libDir}},
	}

	abs, readOnly, err := l.Resolve("MUSIC/song.mp3")
	if err != nil {
		t.Fatalf("大小写变体挂载名不应报错: %v", err)
	}
	if !readOnly {
		t.Error("大小写变体命中的库路径应标记为只读")
	}
	if want := filepath.Join(libDir, "song.mp3"); abs != want {
		t.Errorf("路径应解析为 %q，实际 %q", want, abs)
	}
}

// TestResolveRejectsTraversal 验证穿越路径被拒绝：
// 既不能借 ".." 逃出存储根，也不能从只读库逃回存储根或越出库根。
func TestResolveRejectsTraversal(t *testing.T) {
	storage := t.TempDir()
	libDir := t.TempDir()
	l := &Layout{
		Storage:   storage,
		Libraries: []Library{{Name: "音乐库", Path: libDir}},
	}

	for _, rel := range []string{"../x", "音乐库/../../x", "/etc/passwd"} {
		if _, _, err := l.Resolve(rel); err == nil {
			t.Errorf("Resolve(%q) 应返回错误", rel)
		}
	}
}

// TestResolveCleanFallback 验证带 ".." 的路径按 Clean 后的落点判定：
// "音乐库/../a" 清洗后为 "a"，属于存储根下的可写路径，而不是库内路径。
func TestResolveCleanFallback(t *testing.T) {
	storage := t.TempDir()
	libDir := t.TempDir()
	l := &Layout{
		Storage:   storage,
		Libraries: []Library{{Name: "音乐库", Path: libDir}},
	}

	abs, readOnly, err := l.Resolve("音乐库/../a")
	if err != nil {
		t.Fatalf("清洗后落在存储根内的路径不应报错: %v", err)
	}
	if readOnly {
		t.Error("清洗后落在存储根内的路径应标记为可写")
	}
	if want := filepath.Join(storage, "a"); abs != want {
		t.Errorf("路径应解析为 %q，实际 %q", want, abs)
	}
}

// TestResolveMissingLibraryPath 验证：只读库物理路径在运行期消失时，
// 解析仍返回虚拟路径对应的绝对路径（由调用方按不存在处理），本包不擅自回退到存储根。
func TestResolveMissingLibraryPath(t *testing.T) {
	storage := t.TempDir()
	missing := filepath.Join(t.TempDir(), "missing")
	l := &Layout{
		Storage:   storage,
		Libraries: []Library{{Name: "归档", Path: missing}},
	}

	abs, readOnly, err := l.Resolve("归档/x.mp3")
	if err != nil {
		t.Fatalf("库路径不存在时解析不应报错: %v", err)
	}
	if !readOnly {
		t.Error("缺失库的虚拟路径仍应标记为只读")
	}
	if want := filepath.Join(missing, "x.mp3"); abs != want {
		t.Errorf("路径应解析为 %q，实际 %q", want, abs)
	}
	// 该物理路径确实不存在：确保调用方后续 Stat 会得到 fs.ErrNotExist
	if _, err := os.Stat(abs); err != nil {
		if !os.IsNotExist(err) {
			t.Fatalf("期望不存在错误，实际: %v", err)
		}
	} else {
		t.Fatal("测试前置条件失败：缺失库路径意外存在")
	}
}
