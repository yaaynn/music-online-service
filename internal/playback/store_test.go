package playback

import (
	"testing"
)

// openTestStore 创建内存库并在用例结束时关闭，避免连接泄漏。
func openTestStore(t *testing.T) *Store {
	t.Helper()
	store, err := OpenStore(":memory:")
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

// TestGetEmpty 验证：从未保存过的用户读取到空快照，而非报错。
func TestGetEmpty(t *testing.T) {
	store := openTestStore(t)
	snap, err := store.Get("alice")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if snap.Revision != 0 || snap.Index != -1 || snap.Mode != ModeOrdered {
		t.Fatalf("空快照字段异常: %+v", snap)
	}
	if snap.Queue == nil || len(snap.Queue) != 0 {
		t.Fatalf("空快照队列应为非 nil 空切片: %+v", snap.Queue)
	}
}

// TestPutGetAndIncrementRevision 验证完整快照写入、读取与 revision 递增。
func TestPutGetAndIncrementRevision(t *testing.T) {
	store := openTestStore(t)
	in := PutInput{
		Queue:    []Track{{Path: "a.mp3", Name: "a.mp3"}, {Path: "b.mp3", Name: "b.mp3"}},
		Index:    1,
		Mode:     ModeLoop,
		Position: 12.5,
	}
	rev, err := store.Put("alice", in)
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if rev != 1 {
		t.Fatalf("首次写入 revision 应为 1，实际: %d", rev)
	}

	snap, err := store.Get("alice")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if snap.Revision != 1 || snap.Index != 1 || snap.Mode != ModeLoop || snap.Position != 12.5 {
		t.Fatalf("读取结果与写入不一致: %+v", snap)
	}
	if len(snap.Queue) != 2 || snap.Queue[1].Path != "b.mp3" {
		t.Fatalf("队列内容异常: %+v", snap.Queue)
	}

	// 再次写入：revision 必须递增，内容整体覆盖
	in.Position = 0
	rev, err = store.Put("alice", in)
	if err != nil {
		t.Fatalf("第二次 Put: %v", err)
	}
	if rev != 2 {
		t.Fatalf("第二次写入 revision 应为 2，实际: %d", rev)
	}
}

// TestPutPositionGuard 验证进度上报只在同曲同下标时生效，且不递增 revision。
func TestPutPositionGuard(t *testing.T) {
	store := openTestStore(t)
	if _, err := store.Put("alice", PutInput{
		Queue: []Track{{Path: "a.mp3", Name: "a.mp3"}, {Path: "b.mp3", Name: "b.mp3"}},
		Index: 0, Mode: ModeOrdered, Position: 1,
	}); err != nil {
		t.Fatalf("Put: %v", err)
	}

	// 同一下标与路径：更新成功，revision 保持不变
	updated, err := store.PutPosition("alice", 0, "a.mp3", 30)
	if err != nil {
		t.Fatalf("PutPosition: %v", err)
	}
	if !updated {
		t.Fatalf("同曲进度应更新成功")
	}
	snap, err := store.Get("alice")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if snap.Position != 30 || snap.Revision != 1 {
		t.Fatalf("进度应更新为 30 且 revision 不变，实际: %+v", snap)
	}

	// 路径不匹配（另一台设备已换曲）：忽略本次上报
	updated, err = store.PutPosition("alice", 0, "b.mp3", 99)
	if err != nil {
		t.Fatalf("PutPosition: %v", err)
	}
	if updated {
		t.Fatalf("路径不匹配时进度不应更新")
	}
	// 下标不匹配：同样忽略
	updated, err = store.PutPosition("alice", 1, "b.mp3", 99)
	if err != nil {
		t.Fatalf("PutPosition: %v", err)
	}
	if updated {
		t.Fatalf("下标不匹配时进度不应更新")
	}
}

// TestUserIsolation 验证不同用户的播放快照互不影响。
func TestUserIsolation(t *testing.T) {
	store := openTestStore(t)
	if _, err := store.Put("alice", PutInput{
		Queue: []Track{{Path: "a.mp3", Name: "a.mp3"}},
		Index: 0, Mode: ModeOrdered, Position: 0,
	}); err != nil {
		t.Fatalf("Put alice: %v", err)
	}

	bob, err := store.Get("bob")
	if err != nil {
		t.Fatalf("Get bob: %v", err)
	}
	if bob.Revision != 0 || len(bob.Queue) != 0 {
		t.Fatalf("bob 不应读取到 alice 的快照: %+v", bob)
	}
}
