// 歌词关联库与在线来源测试：
// 索引持久化/迁移、本地绑定与翻译、在线仅在勾选时请求、
// 在线绑定（LRCLIB 原文 + 网易云翻译）以及已关联歌词的读取。
package lyrics

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"music-online-service/internal/media"
	"music-online-service/internal/roots"
)

// newTestService 构造临时存储根 + 歌词库的服务实例，测试中关闭请求间隔。
func newTestService(t *testing.T) (*Service, *Store, string) {
	t.Helper()
	storage := t.TempDir()
	cache := t.TempDir()
	store, err := OpenStore(filepath.Join(cache, "lyrics"))
	if err != nil {
		t.Fatalf("打开歌词库失败: %v", err)
	}
	svc := NewService(roots.NewSingle(storage), media.NewCachedTagger(cache), store)
	svc.minInterval = 0
	return svc, store, storage
}

// writeFile 在 root 下写文件并在必要时创建父目录。
func writeFile(t *testing.T, root, rel, content string) string {
	t.Helper()
	path := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("创建目录失败: %v", err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("写文件失败: %v", err)
	}
	return path
}

// TestStorePersistRelocateRemove 覆盖索引落盘、目录级迁移与删除清理。
func TestStorePersistRelocateRemove(t *testing.T) {
	dir := t.TempDir()
	store, err := OpenStore(dir)
	if err != nil {
		t.Fatalf("打开歌词库失败: %v", err)
	}
	if err := store.Bind("a/song.mp3", Entry{Lyrics: "x.lrc", Source: "local"}); err != nil {
		t.Fatalf("绑定失败: %v", err)
	}
	// 重新打开：验证写入确实落盘
	reopened, err := OpenStore(dir)
	if err != nil {
		t.Fatalf("重新打开失败: %v", err)
	}
	if _, ok := reopened.Get("a/song.mp3"); !ok {
		t.Fatalf("索引未持久化")
	}
	// 目录改名应级联迁移键
	if err := reopened.Relocate("a", "b"); err != nil {
		t.Fatalf("迁移失败: %v", err)
	}
	if _, ok := reopened.Get("a/song.mp3"); ok {
		t.Fatalf("旧键应被删除")
	}
	if _, ok := reopened.Get("b/song.mp3"); !ok {
		t.Fatalf("新键未生成")
	}
	// 删除目录同样级联
	if err := reopened.Remove([]string{"b"}); err != nil {
		t.Fatalf("删除引用失败: %v", err)
	}
	if _, ok := reopened.Get("b/song.mp3"); ok {
		t.Fatalf("删除后不应存在关联")
	}
}

// TestBindLocalCopiesLyricsAndTranslation 覆盖本地 .lrc 绑定：
// 原文与同目录翻译文件都被复制进歌词库，读取时返回 bound 来源与翻译行。
func TestBindLocalCopiesLyricsAndTranslation(t *testing.T) {
	svc, store, storage := newTestService(t)
	writeFile(t, storage, "album/song.mp3", "not-a-real-mp3")
	writeFile(t, storage, "album/song.lrc", "[00:01.00]原文一\n[00:05.00]原文二\n")
	writeFile(t, storage, "album/song.trans.lrc", "[00:01.00]translated one\n[00:05.00]translated two\n")

	resp, err := svc.Search(context.Background(), "album/song.mp3", "", false)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	var target string
	for _, item := range resp.Results {
		if item.Kind == "local" && item.File == "album/song.lrc" {
			target = item.ID
			if !item.HasTranslation {
				t.Fatalf("应识别到同目录翻译文件")
			}
		}
	}
	if target == "" {
		t.Fatalf("未找到本地 .lrc 结果: %+v", resp.Results)
	}

	result, err := svc.Bind(context.Background(), "album/song.mp3", target)
	if err != nil {
		t.Fatalf("绑定失败: %v", err)
	}
	if !result.Translated {
		t.Fatalf("应同时绑定翻译")
	}
	if _, ok := store.Get("album/song.mp3"); !ok {
		t.Fatalf("索引未记录关联")
	}

	got, ok := svc.AssociatedLyrics(filepath.Join(storage, "album/song.mp3"), "album/song.mp3")
	if !ok {
		t.Fatalf("应命中所属歌词")
	}
	if got.Source != "bound" || len(got.Lines) != 2 {
		t.Fatalf("关联歌词读取异常: %+v", got)
	}
	if len(got.Translation) != 2 || got.Translation[0].Text != "translated one" {
		t.Fatalf("翻译行异常: %+v", got.Translation)
	}
}

// TestSearchOnlineOnlyWhenRequested 验证未勾选在线时零网络请求。
func TestSearchOnlineOnlyWhenRequested(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	var calls int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		_ = json.NewEncoder(w).Encode([]lrclibRecord{{
			ID: 1, TrackName: "T", ArtistName: "A", Duration: 200,
			SyncedLyrics: "[00:01.00]online line",
		}})
	}))
	defer server.Close()
	svc.lrclibBase = server.URL

	if _, err := svc.Search(context.Background(), "song.mp3", "", false); err != nil {
		t.Fatalf("本地搜索失败: %v", err)
	}
	if got := atomic.LoadInt32(&calls); got != 0 {
		t.Fatalf("未勾选在线时不应发起请求，实际 %d 次", got)
	}

	resp, err := svc.Search(context.Background(), "song.mp3", "", true)
	if err != nil {
		t.Fatalf("在线搜索失败: %v", err)
	}
	if got := atomic.LoadInt32(&calls); got == 0 {
		t.Fatalf("勾选在线后应发起请求")
	}
	found := false
	for _, item := range resp.Results {
		if strings.HasPrefix(item.ID, "online:lrclib:") && item.Synced {
			found = true
		}
	}
	if !found {
		t.Fatalf("未返回在线结果: %+v", resp.Results)
	}
}

// TestBindOnlineWithNeteaseTranslation 覆盖在线绑定：
// LRCLIB 取原文、网易云取翻译，两者分别落盘并可在读取时返回。
func TestBindOnlineWithNeteaseTranslation(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/get/"):
			_ = json.NewEncoder(w).Encode(lrclibRecord{
				ID: 42, TrackName: "T", ArtistName: "A", Duration: 200,
				SyncedLyrics: "[00:02.00]original line",
			})
		case r.URL.Path == "/api/search/get/web":
			_, _ = w.Write([]byte(`{"result":{"songs":[{"id":7,"name":"T","duration":200000,"artists":[{"name":"A"}],"album":{"name":"Al"}}]}}`))
		case r.URL.Path == "/api/song/lyric":
			_, _ = w.Write([]byte(`{"tlyric":{"lyric":"[00:02.00]translated line"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	svc.lrclibBase = server.URL
	svc.neteaseBase = server.URL

	result, err := svc.Bind(context.Background(), "song.mp3", "online:lrclib:42")
	if err != nil {
		t.Fatalf("在线绑定失败: %v", err)
	}
	if !result.Translated {
		t.Fatalf("应获取到网易云翻译")
	}
	got, ok := svc.AssociatedLyrics(filepath.Join(storage, "song.mp3"), "song.mp3")
	if !ok || len(got.Lines) != 1 || got.Lines[0].Text != "original line" {
		t.Fatalf("原文异常: %+v", got)
	}
	if len(got.Translation) != 1 || got.Translation[0].Text != "translated line" {
		t.Fatalf("翻译异常: %+v", got.Translation)
	}
}
