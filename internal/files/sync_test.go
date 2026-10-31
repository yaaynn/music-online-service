// 路径同步钩子测试：验证重命名/移动/移入回收站后在正确的时机回调外部同步器，
// 且同步失败不会影响已完成的文件操作。
package files

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// fakeSyncer 记录变更器回调的路径，供断言同步时机与内容。
type fakeSyncer struct {
	relocated   [][2]string // 每次 PathRelocated 的 (旧路径, 新路径)
	removed     [][]string  // 每次 PathsRemoved 的批量路径
	relocateErr error       // 非 nil 时 PathRelocated 返回该错误
	removeErr   error       // 非 nil 时 PathsRemoved 返回该错误
}

// PathRelocated 记录路径迁移回调；配置了错误时模拟同步失败。
func (f *fakeSyncer) PathRelocated(oldPath, newPath string) error {
	if f.relocateErr != nil {
		return f.relocateErr
	}
	f.relocated = append(f.relocated, [2]string{oldPath, newPath})
	return nil
}

// PathsRemoved 记录路径删除回调；配置了错误时模拟同步失败。
func (f *fakeSyncer) PathsRemoved(paths []string) error {
	if f.removeErr != nil {
		return f.removeErr
	}
	f.removed = append(f.removed, paths)
	return nil
}

// TestPathSyncOnRename 验证：重命名成功后回调一次「旧路径 → 新路径」。
func TestPathSyncOnRename(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp3", "a")

	syncer := &fakeSyncer{}
	m := NewMutator(root)
	m.SetPathSyncer(syncer)

	newRel, err := m.Rename("a.mp3", "b.mp3")
	if err != nil {
		t.Fatalf("Rename: %v", err)
	}
	if newRel != "b.mp3" {
		t.Fatalf("新路径为 %q，期望 %q", newRel, "b.mp3")
	}
	if len(syncer.relocated) != 1 || syncer.relocated[0] != [2]string{"a.mp3", "b.mp3"} {
		t.Fatalf("同步回调异常: %+v", syncer.relocated)
	}
}

// TestPathSyncOnMoveSkipsFailedItems 验证：
// 移动只对成功项回调，且使用实际落位路径（含冲突后缀）；失败项不触发同步。
func TestPathSyncOnMoveSkipsFailedItems(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "music/a.mp3", "a")
	if err := os.MkdirAll(filepath.Join(root, "other"), 0o755); err != nil {
		t.Fatal(err)
	}

	syncer := &fakeSyncer{}
	m := NewMutator(root)
	m.SetPathSyncer(syncer)

	results := m.Move([]string{"music/a.mp3", "missing.mp3"}, "other")
	if len(results) != 2 || !results[0].Ok || results[1].Ok {
		t.Fatalf("移动结果异常: %+v", results)
	}
	// 只应有成功项的一次回调，落位路径来自结果
	if len(syncer.relocated) != 1 {
		t.Fatalf("应只回调一次，实际: %+v", syncer.relocated)
	}
	if syncer.relocated[0] != [2]string{"music/a.mp3", results[0].FinalPath} {
		t.Fatalf("回调路径异常: %+v", syncer.relocated[0])
	}
}

// TestPathSyncOnTrash 验证：批量移入回收站后，成功项合并为一次清理回调。
func TestPathSyncOnTrash(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "x.mp3", "x")
	mustWrite(t, root, "y.mp3", "y")

	syncer := &fakeSyncer{}
	m := NewMutator(root)
	m.SetPathSyncer(syncer)

	results := m.Trash([]string{"x.mp3", "y.mp3"})
	if len(results) != 2 || !results[0].Ok || !results[1].Ok {
		t.Fatalf("移入回收站结果异常: %+v", results)
	}
	if len(syncer.removed) != 1 {
		t.Fatalf("应只回调一次批量清理，实际: %+v", syncer.removed)
	}
	if len(syncer.removed[0]) != 2 || syncer.removed[0][0] != "x.mp3" || syncer.removed[0][1] != "y.mp3" {
		t.Fatalf("清理回调路径异常: %+v", syncer.removed[0])
	}
}

// TestPathSyncFailureDoesNotBlock 验证：同步器报错时文件操作仍成功返回，
// 不因歌单/收藏同步失败而回滚已落盘的文件。
func TestPathSyncFailureDoesNotBlock(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp3", "a")

	syncer := &fakeSyncer{relocateErr: errors.New("数据库暂时不可用")}
	m := NewMutator(root)
	m.SetPathSyncer(syncer)

	newRel, err := m.Rename("a.mp3", "b.mp3")
	if err != nil {
		t.Fatalf("同步失败不应阻断重命名，实际: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, newRel)); err != nil {
		t.Fatalf("重命名后文件不存在: %v", err)
	}
}
