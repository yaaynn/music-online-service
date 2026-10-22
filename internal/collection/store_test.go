package collection

import (
	"errors"
	"path/filepath"
	"testing"
)

// openTestStore 基于临时目录创建测试用 Store，测试结束后由 t.TempDir 自动清理。
// 使用真实文件库而非 :memory:，同时覆盖建库目录创建与建表路径。
func openTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := OpenStore(filepath.Join(t.TempDir(), "music.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

// TestOpenStoreIdempotent 验证：同一路径重复打开不会报错（建表语句幂等）。
func TestOpenStoreIdempotent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "music.db")

	first, err := OpenStore(path)
	if err != nil {
		t.Fatalf("首次 OpenStore: %v", err)
	}
	if err := first.Close(); err != nil {
		t.Fatalf("关闭首次 Store: %v", err)
	}

	second, err := OpenStore(path)
	if err != nil {
		t.Fatalf("再次 OpenStore 应成功，实际: %v", err)
	}
	t.Cleanup(func() { _ = second.Close() })
}

// TestPlaylistCRUD 验证歌单的创建、列表、重命名与删除主流程。
func TestPlaylistCRUD(t *testing.T) {
	s := openTestStore(t)

	// 创建
	created, err := s.CreatePlaylist("alice", "通勤")
	if err != nil {
		t.Fatalf("CreatePlaylist: %v", err)
	}
	if created.ID == 0 || created.Name != "通勤" || created.Count != 0 {
		t.Fatalf("创建结果异常: %+v", created)
	}
	if created.CreatedAt == "" || created.UpdatedAt == "" {
		t.Fatal("创建结果缺少时间字段")
	}

	// 列表
	list, err := s.ListPlaylists("alice")
	if err != nil {
		t.Fatalf("ListPlaylists: %v", err)
	}
	if len(list) != 1 || list[0].ID != created.ID || list[0].Name != "通勤" {
		t.Fatalf("列表结果异常: %+v", list)
	}

	// 重命名
	renamed, err := s.RenamePlaylist("alice", created.ID, "深夜")
	if err != nil {
		t.Fatalf("RenamePlaylist: %v", err)
	}
	if renamed.Name != "深夜" {
		t.Fatalf("重命名后名称为 %q，期望 %q", renamed.Name, "深夜")
	}

	// 删除
	if err := s.DeletePlaylist("alice", created.ID); err != nil {
		t.Fatalf("DeletePlaylist: %v", err)
	}
	list, err = s.ListPlaylists("alice")
	if err != nil {
		t.Fatalf("删除后 ListPlaylists: %v", err)
	}
	if len(list) != 0 {
		t.Fatalf("删除后列表应为空，实际: %+v", list)
	}
}

// TestPlaylistDuplicateName 验证：同一账号下重名创建与重命名都返回 ErrNameExists。
func TestPlaylistDuplicateName(t *testing.T) {
	s := openTestStore(t)

	if _, err := s.CreatePlaylist("alice", "通勤"); err != nil {
		t.Fatalf("CreatePlaylist(通勤): %v", err)
	}
	if _, err := s.CreatePlaylist("alice", "通勤"); !errors.Is(err, ErrNameExists) {
		t.Fatalf("重名创建应返回 ErrNameExists，实际: %v", err)
	}

	other, err := s.CreatePlaylist("alice", "深夜")
	if err != nil {
		t.Fatalf("CreatePlaylist(深夜): %v", err)
	}
	if _, err := s.RenamePlaylist("alice", other.ID, "通勤"); !errors.Is(err, ErrNameExists) {
		t.Fatalf("重命名到已存在名称应返回 ErrNameExists，实际: %v", err)
	}

	// 不同账号可以使用相同名称
	if _, err := s.CreatePlaylist("bob", "通勤"); err != nil {
		t.Fatalf("bob 创建同名歌单应成功，实际: %v", err)
	}
}

// TestPlaylistAccountIsolation 验证账号隔离：
// 他人歌单在列表/详情/重命名/删除/加曲中一律表现为不存在。
func TestPlaylistAccountIsolation(t *testing.T) {
	s := openTestStore(t)

	alicePL, err := s.CreatePlaylist("alice", "通勤")
	if err != nil {
		t.Fatalf("CreatePlaylist: %v", err)
	}

	// 列表隔离
	list, err := s.ListPlaylists("bob")
	if err != nil {
		t.Fatalf("ListPlaylists(bob): %v", err)
	}
	if len(list) != 0 {
		t.Fatalf("bob 的列表应为空，实际: %+v", list)
	}

	// 详情隔离
	if _, err := s.GetPlaylist("bob", alicePL.ID); !errors.Is(err, ErrPlaylistNotFound) {
		t.Fatalf("他人详情应返回 ErrPlaylistNotFound，实际: %v", err)
	}
	// 重命名隔离
	if _, err := s.RenamePlaylist("bob", alicePL.ID, "偷改"); !errors.Is(err, ErrPlaylistNotFound) {
		t.Fatalf("他人重命名应返回 ErrPlaylistNotFound，实际: %v", err)
	}
	// 加曲隔离
	if _, err := s.AddItems("bob", alicePL.ID, []ItemInput{{Path: "a.mp3", Name: "a.mp3"}}); !errors.Is(err, ErrPlaylistNotFound) {
		t.Fatalf("他人加曲应返回 ErrPlaylistNotFound，实际: %v", err)
	}
	// 删除隔离
	if err := s.DeletePlaylist("bob", alicePL.ID); !errors.Is(err, ErrPlaylistNotFound) {
		t.Fatalf("他人删除应返回 ErrPlaylistNotFound，实际: %v", err)
	}

	// alice 的歌单仍然存在
	if _, err := s.GetPlaylist("alice", alicePL.ID); err != nil {
		t.Fatalf("alice 详情应可用，实际: %v", err)
	}
}

// TestPlaylistItems 验证条目追加、去重、顺序与移除。
func TestPlaylistItems(t *testing.T) {
	s := openTestStore(t)

	pl, err := s.CreatePlaylist("alice", "通勤")
	if err != nil {
		t.Fatalf("CreatePlaylist: %v", err)
	}

	// 首次追加两首：位置按入参顺序递增
	detail, err := s.AddItems("alice", pl.ID, []ItemInput{
		{Path: "a/1.mp3", Name: "1.mp3", Title: "第一首", Artist: "A", Album: "X"},
		{Path: "a/2.mp3", Name: "2.mp3", Title: "第二首", Artist: "B", Album: "X"},
	})
	if err != nil {
		t.Fatalf("AddItems: %v", err)
	}
	if detail.Count != 2 || len(detail.Items) != 2 {
		t.Fatalf("追加后应有 2 首，实际: count=%d items=%d", detail.Count, len(detail.Items))
	}
	if detail.Items[0].Path != "a/1.mp3" || detail.Items[1].Path != "a/2.mp3" {
		t.Fatalf("条目顺序异常: %+v", detail.Items)
	}
	firstID := detail.Items[0].ID

	// 再次追加：重复路径跳过、新路径追加到末尾
	detail, err = s.AddItems("alice", pl.ID, []ItemInput{
		{Path: "a/1.mp3", Name: "1.mp3"},
		{Path: "a/3.mp3", Name: "3.mp3", Title: "第三首"},
	})
	if err != nil {
		t.Fatalf("第二次 AddItems: %v", err)
	}
	if detail.Count != 3 {
		t.Fatalf("去重后应为 3 首，实际: %d", detail.Count)
	}
	if detail.Items[2].Path != "a/3.mp3" {
		t.Fatalf("新曲应追加到末尾，实际: %+v", detail.Items)
	}

	// 移除首曲：返回剩余列表，顺序保持不变
	detail, err = s.RemoveItem("alice", pl.ID, firstID)
	if err != nil {
		t.Fatalf("RemoveItem: %v", err)
	}
	if detail.Count != 2 || detail.Items[0].Path != "a/2.mp3" {
		t.Fatalf("移除后结果异常: %+v", detail.Items)
	}

	// 移除不存在的条目
	if _, err := s.RemoveItem("alice", pl.ID, firstID); !errors.Is(err, ErrItemNotFound) {
		t.Fatalf("移除不存在条目应返回 ErrItemNotFound，实际: %v", err)
	}
}

// TestPlaylistItemsPlaylistMissing 验证：向不存在的歌单加曲返回 ErrPlaylistNotFound。
func TestPlaylistItemsPlaylistMissing(t *testing.T) {
	s := openTestStore(t)

	if _, err := s.AddItems("alice", 999, []ItemInput{{Path: "a.mp3", Name: "a.mp3"}}); !errors.Is(err, ErrPlaylistNotFound) {
		t.Fatalf("不存在的歌单加曲应返回 ErrPlaylistNotFound，实际: %v", err)
	}
}

// TestDeletePlaylistCascadesItems 验证删除歌单时条目一并删除（外键级联/显式清理）。
func TestDeletePlaylistCascadesItems(t *testing.T) {
	s := openTestStore(t)

	pl, err := s.CreatePlaylist("alice", "通勤")
	if err != nil {
		t.Fatalf("CreatePlaylist: %v", err)
	}
	if _, err := s.AddItems("alice", pl.ID, []ItemInput{{Path: "a.mp3", Name: "a.mp3"}}); err != nil {
		t.Fatalf("AddItems: %v", err)
	}

	if err := s.DeletePlaylist("alice", pl.ID); err != nil {
		t.Fatalf("DeletePlaylist: %v", err)
	}

	// 直接查询条目表确认已经清空
	var count int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM playlist_items WHERE playlist_id = ?`, pl.ID).Scan(&count); err != nil {
		t.Fatalf("查询条目表: %v", err)
	}
	if count != 0 {
		t.Fatalf("删除歌单后条目应清空，实际剩 %d 条", count)
	}
}

// TestFavorites 验证三类收藏的增删查、幂等与账号隔离。
func TestFavorites(t *testing.T) {
	s := openTestStore(t)

	// 三类收藏各加入一条
	inputs := []FavoriteInput{
		{Kind: KindTrack, Path: "a/1.mp3", Name: "1.mp3", Title: "第一首", Artist: "A", Album: "X"},
		{Kind: KindAlbum, Album: "X", Artist: "A", Name: "X"},
		{Kind: KindArtist, Artist: "A", Name: "A"},
	}
	for _, in := range inputs {
		if err := s.AddFavorite("alice", in); err != nil {
			t.Fatalf("AddFavorite(%s): %v", in.Kind, err)
		}
	}

	// 按类型查询
	for _, in := range inputs {
		items, err := s.ListFavorites("alice", in.Kind)
		if err != nil {
			t.Fatalf("ListFavorites(%s): %v", in.Kind, err)
		}
		if len(items) != 1 || items[0].Kind != in.Kind {
			t.Fatalf("收藏 %s 查询结果异常: %+v", in.Kind, items)
		}
	}

	// 幂等：重复收藏数量不变
	if err := s.AddFavorite("alice", inputs[0]); err != nil {
		t.Fatalf("重复 AddFavorite: %v", err)
	}
	items, err := s.ListFavorites("alice", KindTrack)
	if err != nil {
		t.Fatalf("重复收藏后 ListFavorites: %v", err)
	}
	if len(items) != 1 {
		t.Fatalf("重复收藏后歌曲收藏应仍为 1 条，实际: %d", len(items))
	}

	// 账号隔离：bob 看不到 alice 的收藏
	items, err = s.ListFavorites("bob", KindTrack)
	if err != nil {
		t.Fatalf("ListFavorites(bob): %v", err)
	}
	if len(items) != 0 {
		t.Fatalf("bob 的收藏应为空，实际: %+v", items)
	}
	// bob 取消 alice 的收藏不影响 alice
	if err := s.RemoveFavorite("bob", KindTrack, "a/1.mp3", "", ""); err != nil {
		t.Fatalf("RemoveFavorite(bob): %v", err)
	}
	items, err = s.ListFavorites("alice", KindTrack)
	if err != nil {
		t.Fatalf("alice ListFavorites: %v", err)
	}
	if len(items) != 1 {
		t.Fatalf("alice 的收藏不应被 bob 删除，实际: %+v", items)
	}

	// 取消收藏且幂等（删除不存在不报错）
	if err := s.RemoveFavorite("alice", KindTrack, "a/1.mp3", "", ""); err != nil {
		t.Fatalf("RemoveFavorite: %v", err)
	}
	if err := s.RemoveFavorite("alice", KindTrack, "a/1.mp3", "", ""); err != nil {
		t.Fatalf("重复 RemoveFavorite 应幂等，实际: %v", err)
	}
	items, err = s.ListFavorites("alice", KindTrack)
	if err != nil {
		t.Fatalf("取消后 ListFavorites: %v", err)
	}
	if len(items) != 0 {
		t.Fatalf("取消后歌曲收藏应为空，实际: %+v", items)
	}
}
