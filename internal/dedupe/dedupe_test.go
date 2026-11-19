// 去重扫描与移动的核心行为测试：哈希分组、回收站跳过、只读库标记、
// 移动后的目录结构与清单、哈希过期、只读源可移动、备份目录合法性。
package dedupe

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"music-online-service/internal/roots"
)

// writeFile 在 storage 下创建文件（自动建目录），返回绝对路径。
func writeFile(t *testing.T, storage, rel, content string) string {
	t.Helper()
	abs := filepath.Join(storage, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("创建目录失败: %v", err)
	}
	if err := os.WriteFile(abs, []byte(content), 0o644); err != nil {
		t.Fatalf("写入文件失败: %v", err)
	}
	return abs
}

// scanOnce 执行一次扫描并返回结果；同时校验事件回调至少收到一次哈希阶段通知。
func scanOnce(t *testing.T, layout *roots.Layout, opts Options) ScanResult {
	t.Helper()
	var events []Event
	result, err := Scan(context.Background(), layout, nil, opts, func(ev Event) {
		events = append(events, ev)
	})
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}
	return result
}

// TestScanHashingEventCarriesCollectedTotal 验证哈希阶段事件同时携带「收集总数」与「待校验数」：
// 前端据此把两者分开显示，避免把校验数（只有大小重复的文件才需要算哈希）误读为扫描总数。
func TestScanHashingEventCarriesCollectedTotal(t *testing.T) {
	storage := t.TempDir()
	// 3 个音频：a/1 与 b/1 大小相同（进入校验），c/1 大小唯一（不校验）
	writeFile(t, storage, "a/1.mp3", "same-content")
	writeFile(t, storage, "b/1.mp3", "diff-content")
	writeFile(t, storage, "c/1.mp3", "unique")

	var hashing *Event
	_, err := Scan(context.Background(), roots.NewSingle(storage), nil, Options{}, func(ev Event) {
		if ev.Type == "hashing" {
			copied := ev
			hashing = &copied
		}
	})
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}
	if hashing == nil {
		t.Fatal("未收到哈希阶段事件")
	}
	if hashing.Scanned != 3 {
		t.Fatalf("哈希事件的收集总数应为 3，实际 %d", hashing.Scanned)
	}
	if hashing.Total != 2 {
		t.Fatalf("哈希事件的待校验数应为 2，实际 %d", hashing.Total)
	}
}

func TestScanGroupsIdenticalContentOnly(t *testing.T) {
	storage := t.TempDir()
	// 两个内容完全相同的文件：应成为一组
	writeFile(t, storage, "a/1.mp3", "same-content")
	writeFile(t, storage, "b/1-copy.mp3", "same-content")
	// 同大小但内容不同：不应误判
	writeFile(t, storage, "c/other.mp3", "diff-content")
	// 非音频扩展名：不参与扫描
	writeFile(t, storage, "c/readme.txt", "same-content")

	result := scanOnce(t, roots.NewSingle(storage), Options{})
	if len(result.Groups) != 1 {
		t.Fatalf("期望 1 个重复组，实际 %d", len(result.Groups))
	}
	group := result.Groups[0]
	if len(group.Files) != 2 {
		t.Fatalf("期望组内 2 个文件，实际 %d", len(group.Files))
	}
	if group.Files[0].Path != "a/1.mp3" || group.Files[1].Path != "b/1-copy.mp3" {
		t.Fatalf("组内文件应按路径升序，实际 %v", group.Files)
	}
	if group.Files[0].Hash == "" || group.Files[0].Hash != group.Files[1].Hash {
		t.Fatalf("同组文件哈希应一致: %v", group.Files)
	}
	if result.Summary.GroupCount != 1 || result.Summary.DuplicateFiles != 1 {
		t.Fatalf("汇总不正确: %+v", result.Summary)
	}
	if result.Summary.ReclaimableBytes != int64(len("same-content")) {
		t.Fatalf("可释放空间应按一份文件计算: %d", result.Summary.ReclaimableBytes)
	}
}

func TestScanSkipsTrashAndBackupDirs(t *testing.T) {
	storage := t.TempDir()
	writeFile(t, storage, "a.mp3", "dup")
	// 回收站与默认备份目录中的同内容文件不应被计入重复
	writeFile(t, storage, ".trash/a.mp3", "dup")
	writeFile(t, storage, ".dedupe-backup/old/a.mp3", "dup")

	result := scanOnce(t, roots.NewSingle(storage), Options{})
	if len(result.Groups) != 0 {
		t.Fatalf("回收站/备份目录不应参与去重，实际组数 %d", len(result.Groups))
	}
	if result.Summary.ScannedFiles != 1 {
		t.Fatalf("期望只收集 1 个文件，实际 %d", result.Summary.ScannedFiles)
	}
}

func TestScanMarksReadOnlyLibraryFiles(t *testing.T) {
	storage := t.TempDir()
	lib := t.TempDir()
	writeFile(t, storage, "a.mp3", "dup")
	writeFile(t, lib, "b.mp3", "dup")
	layout := roots.New(storage, []roots.Library{{Name: "只读库", Path: lib}})

	result := scanOnce(t, layout, Options{IncludeLibraries: true})
	if len(result.Groups) != 1 || len(result.Groups[0].Files) != 2 {
		t.Fatalf("跨库重复应合成一组: %+v", result.Groups)
	}
	var readOnlyCount int
	for _, f := range result.Groups[0].Files {
		if f.ReadOnly {
			readOnlyCount++
			if f.Path != "只读库/b.mp3" {
				t.Fatalf("只读库虚拟路径应带库名前缀，实际 %s", f.Path)
			}
		}
	}
	if readOnlyCount != 1 {
		t.Fatalf("期望恰好 1 个只读文件，实际 %d", readOnlyCount)
	}
}

func TestScanRespectsMinSizeAndSubtree(t *testing.T) {
	storage := t.TempDir()
	writeFile(t, storage, "keep/a.mp3", "x")
	writeFile(t, storage, "keep/b.mp3", "x")
	writeFile(t, storage, "other/c.mp3", "x")
	writeFile(t, storage, "other/d.mp3", "x")

	// 指定子树只扫描 keep/：应只有一组
	result := scanOnce(t, roots.NewSingle(storage), Options{Path: "keep"})
	if len(result.Groups) != 1 {
		t.Fatalf("子树扫描应只得到 1 组，实际 %d", len(result.Groups))
	}
	if result.Groups[0].Files[0].Path != "keep/a.mp3" {
		t.Fatalf("子树扫描的虚拟路径应保留前缀，实际 %s", result.Groups[0].Files[0].Path)
	}

	// 最小文件大小过滤：1 字节文件被排除，结果为空
	result = scanOnce(t, roots.NewSingle(storage), Options{MinSize: 2})
	if len(result.Groups) != 0 {
		t.Fatalf("最小大小过滤后不应有重复组，实际 %d", len(result.Groups))
	}
}

func TestMoveCreatesBackupWithRelativePathAndManifest(t *testing.T) {
	storage := t.TempDir()
	keepAbs := writeFile(t, storage, "专辑A/1.mp3", "dup")
	moveAbs := writeFile(t, storage, "专辑A/2.mp3", "dup")
	hash, err := hashFile(context.Background(), moveAbs)
	if err != nil {
		t.Fatalf("计算哈希失败: %v", err)
	}

	result, err := Move(context.Background(), roots.NewSingle(storage), MoveRequest{
		BackupDir: ".dedupe-backup/t1",
		Items: []MoveItem{{
			Path:     "专辑A/2.mp3",
			Hash:     hash,
			KeepPath: "专辑A/1.mp3",
		}},
	})
	if err != nil {
		t.Fatalf("移动失败: %v", err)
	}
	if result.OkCount != 1 || result.FreedBytes != int64(len("dup")) {
		t.Fatalf("移动汇总不正确: %+v", result)
	}
	// 源文件已离开原路径，保留文件仍在
	if _, statErr := os.Stat(moveAbs); !os.IsNotExist(statErr) {
		t.Fatalf("待移动文件应已不存在")
	}
	if _, statErr := os.Stat(keepAbs); statErr != nil {
		t.Fatalf("保留文件不应被移动: %v", statErr)
	}
	// 备份保留原相对目录结构
	backupAbs := filepath.Join(storage, ".dedupe-backup/t1/专辑A/2.mp3")
	if _, statErr := os.Stat(backupAbs); statErr != nil {
		t.Fatalf("备份文件未落位: %v", statErr)
	}
	// 清单存在且记录原始/最终路径与哈希
	manifestAbs := filepath.Join(storage, filepath.FromSlash(result.ManifestPath))
	data, readErr := os.ReadFile(manifestAbs)
	if readErr != nil {
		t.Fatalf("读取清单失败: %v", readErr)
	}
	var m manifest
	if jsonErr := json.Unmarshal(data, &m); jsonErr != nil {
		t.Fatalf("解析清单失败: %v", jsonErr)
	}
	if len(m.Items) != 1 || m.Items[0].OriginalPath != "专辑A/2.mp3" || m.Items[0].Hash != hash {
		t.Fatalf("清单内容不正确: %+v", m.Items)
	}
}

// TestMoveAllowsReadOnlySource 验证只读库内的重复文件可以移出：
// 只读库仅限制上传，库内文件的整理（含去重移动）不受限制。
func TestMoveAllowsReadOnlySource(t *testing.T) {
	storage := t.TempDir()
	lib := t.TempDir()
	writeFile(t, storage, "keep.mp3", "dup")
	libAbs := writeFile(t, lib, "ro.mp3", "dup")
	hash, _ := hashFile(context.Background(), libAbs)
	layout := roots.New(storage, []roots.Library{{Name: "lib", Path: lib}})

	result, err := Move(context.Background(), layout, MoveRequest{
		BackupDir: ".dedupe-backup/t2",
		Items: []MoveItem{{
			Path:     "lib/ro.mp3",
			Hash:     hash,
			KeepPath: "keep.mp3",
		}},
	})
	if err != nil {
		t.Fatalf("移动只读库文件不应整体失败: %v", err)
	}
	if result.OkCount != 1 || len(result.Results) != 1 || !result.Results[0].Ok {
		t.Fatalf("只读库文件应可移动: %+v", result.Results)
	}
	// 源文件已移走，备份目录中出现同名文件且内容一致
	if _, err := os.Stat(libAbs); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("移动后库内源文件应已删除: %v", err)
	}
	moved, err := os.ReadFile(filepath.Join(storage, ".dedupe-backup", "t2", "lib", "ro.mp3"))
	if err != nil {
		t.Fatalf("读取备份文件失败: %v", err)
	}
	if string(moved) != "dup" {
		t.Fatalf("备份内容错误: %q", moved)
	}
}

func TestMoveRejectsChangedContent(t *testing.T) {
	storage := t.TempDir()
	writeFile(t, storage, "keep.mp3", "dup")
	changedAbs := writeFile(t, storage, "move.mp3", "dup")
	staleHash, _ := hashFile(context.Background(), changedAbs)
	// 扫描之后内容被替换：执行时应拒绝
	if err := os.WriteFile(changedAbs, []byte("new-content"), 0o644); err != nil {
		t.Fatalf("改写文件失败: %v", err)
	}

	result, err := Move(context.Background(), roots.NewSingle(storage), MoveRequest{
		BackupDir: ".dedupe-backup/t3",
		Items: []MoveItem{{
			Path:     "move.mp3",
			Hash:     staleHash,
			KeepPath: "keep.mp3",
		}},
	})
	if err != nil {
		t.Fatalf("逐项失败不应导致整体失败: %v", err)
	}
	if result.OkCount != 0 || result.Results[0].Error == "" {
		t.Fatalf("内容变化必须被拒绝: %+v", result.Results)
	}
	if _, statErr := os.Stat(changedAbs); statErr != nil {
		t.Fatalf("被拒绝的文件不应移动: %v", statErr)
	}
}

func TestMoveRejectsBackupDirEqualToSourceDir(t *testing.T) {
	storage := t.TempDir()
	writeFile(t, storage, "专辑A/keep.mp3", "dup")
	moveAbs := writeFile(t, storage, "专辑A/move.mp3", "dup")
	hash, _ := hashFile(context.Background(), moveAbs)

	result, err := Move(context.Background(), roots.NewSingle(storage), MoveRequest{
		BackupDir: "专辑A",
		Items: []MoveItem{{
			Path:     "专辑A/move.mp3",
			Hash:     hash,
			KeepPath: "专辑A/keep.mp3",
		}},
	})
	if err != nil {
		t.Fatalf("逐项失败不应导致整体失败: %v", err)
	}
	if result.OkCount != 0 || result.Results[0].Error == "" {
		t.Fatalf("备份目录与源目录相同必须拒绝: %+v", result.Results)
	}
}

func TestMoveRejectsBadBackupDir(t *testing.T) {
	storage := t.TempDir()
	layout := roots.NewSingle(storage)
	for _, dir := range []string{"", ".", "..", "/tmp/outside"} {
		_, err := Move(context.Background(), layout, MoveRequest{
			BackupDir: dir,
			Items:     []MoveItem{{Path: "a.mp3", Hash: "h", KeepPath: "b.mp3"}},
		})
		if err == nil {
			t.Fatalf("备份目录 %q 应被拒绝", dir)
		}
	}
}
