// 歌词关联库与在线来源测试：
// 索引持久化/迁移、本地绑定与翻译、按来源搜索/绑定（LRCLIB、网易云、QQ、酷狗）
// 以及已关联歌词的读取。
package lyrics

import (
	"context"
	"encoding/base64"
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
	"music-online-service/internal/settings"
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

	resp, err := svc.Search(context.Background(), "album/song.mp3", "", "", SourceLocal)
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

// TestSearchByTitleAndArtist 验证歌名与歌手分开匹配：
// 同名不同歌手时只返回目标歌手；清空歌手则两者都返回。
func TestSearchByTitleAndArtist(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "周杰伦/晴天.lrc", "[00:01.00]周杰伦版\n")
	writeFile(t, storage, "林俊杰/晴天.lrc", "[00:01.00]林俊杰版\n")

	localFiles := func(resp SearchResponse) []string {
		files := make([]string, 0, 2)
		for _, item := range resp.Results {
			if item.Kind == "local" {
				files = append(files, item.File)
			}
		}
		return files
	}

	resp, err := svc.Search(context.Background(), "x.mp3", "晴天", "周杰伦", SourceLocal)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	files := localFiles(resp)
	if len(files) != 1 || files[0] != "周杰伦/晴天.lrc" {
		t.Fatalf("应只命中指定歌手的歌词，实际: %v", files)
	}

	// 清空歌手：同名歌曲都作为候选返回
	resp, err = svc.Search(context.Background(), "x.mp3", "晴天", "", SourceLocal)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if got := localFiles(resp); len(got) != 2 {
		t.Fatalf("清空歌手后应返回两首同名歌词，实际: %v", got)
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

	if _, err := svc.Search(context.Background(), "song.mp3", "", "", SourceLocal); err != nil {
		t.Fatalf("本地搜索失败: %v", err)
	}
	if got := atomic.LoadInt32(&calls); got != 0 {
		t.Fatalf("未勾选在线时不应发起请求，实际 %d 次", got)
	}

	resp, err := svc.Search(context.Background(), "song.mp3", "", "", SourceLRCLIB)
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

// findOnlineResult 返回指定 ID 前缀的第一条搜索结果。
func findOnlineResult(t *testing.T, resp SearchResponse, prefix string) SearchResult {
	t.Helper()
	for _, item := range resp.Results {
		if strings.HasPrefix(item.ID, prefix) {
			return item
		}
	}
	t.Fatalf("未找到 %s 结果: %+v", prefix, resp.Results)
	return SearchResult{}
}

// TestSearchAndBindNetease 覆盖网易云来源：搜索带来源标识，绑定后原文与翻译都落盘。
func TestSearchAndBindNetease(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/search/get/web":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{"songs": []map[string]any{{
					"id":       11,
					"name":     "晴天",
					"duration": 269000,
					"artists":  []map[string]any{{"name": "周杰伦"}},
					"album":    map[string]any{"name": "叶惠美"},
				}}},
			})
		case "/api/song/lyric":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"lrc":    map[string]any{"lyric": "[00:01.00]网易云原文"},
				"tlyric": map[string]any{"lyric": "[00:01.00]translated line"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	svc.neteaseBase = server.URL

	resp, err := svc.Search(context.Background(), "song.mp3", "晴天", "周杰伦", SourceNetease)
	if err != nil {
		t.Fatalf("网易云搜索失败: %v", err)
	}
	found := findOnlineResult(t, resp, "online:netease:")
	if found.Source != SourceNetease || found.Artist != "周杰伦" || found.Title != "晴天" {
		t.Fatalf("网易云结果异常: %+v", found)
	}

	result, err := svc.Bind(context.Background(), "song.mp3", found.ID)
	if err != nil {
		t.Fatalf("网易云绑定失败: %v", err)
	}
	if !result.Translated {
		t.Fatalf("应绑定网易云翻译")
	}
	got, ok := svc.AssociatedLyrics("song.mp3", "song.mp3")
	if !ok || len(got.Lines) != 1 || got.Lines[0].Text != "网易云原文" {
		t.Fatalf("网易云原文异常: %+v", got)
	}
	if len(got.Translation) != 1 || got.Translation[0].Text != "translated line" {
		t.Fatalf("网易云翻译异常: %+v", got.Translation)
	}
}

// TestSearchAndBindQQ 覆盖 QQ 音乐来源：搜索、原文与翻译绑定。
func TestSearchAndBindQQ(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/soso/fcgi-bin/client_search_cp":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"song": map[string]any{"list": []map[string]any{{
					"songmid":   "mid1",
					"songname":  "晴天",
					"albumname": "叶惠美",
					"interval":  269,
					"singer":    []map[string]any{{"name": "周杰伦"}},
				}}}},
			})
		case "/lyric/fcgi-bin/fcg_query_lyric_new.fcg":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retcode": 0,
				"lyric":   "[00:01.00]QQ 原文",
				"trans":   "[00:01.00]QQ 翻译",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	svc.qqBase = server.URL

	resp, err := svc.Search(context.Background(), "song.mp3", "晴天", "周杰伦", SourceQQ)
	if err != nil {
		t.Fatalf("QQ 搜索失败: %v", err)
	}
	found := findOnlineResult(t, resp, "online:qq:")
	if found.Source != SourceQQ || found.Artist != "周杰伦" {
		t.Fatalf("QQ 结果异常: %+v", found)
	}

	result, err := svc.Bind(context.Background(), "song.mp3", found.ID)
	if err != nil {
		t.Fatalf("QQ 绑定失败: %v", err)
	}
	if !result.Translated {
		t.Fatalf("应绑定 QQ 翻译")
	}
	got, ok := svc.AssociatedLyrics("song.mp3", "song.mp3")
	if !ok || len(got.Lines) != 1 || got.Lines[0].Text != "QQ 原文" {
		t.Fatalf("QQ 原文异常: %+v", got)
	}
	if len(got.Translation) != 1 || got.Translation[0].Text != "QQ 翻译" {
		t.Fatalf("QQ 翻译异常: %+v", got.Translation)
	}
}

// TestSearchAndBindKugou 覆盖酷狗来源：搜索、候选查询、base64 下载与绑定。
func TestSearchAndBindKugou(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	encoded := base64.StdEncoding.EncodeToString([]byte("[00:01.00]酷狗原文"))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/song_search_v2":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": 1,
				"data": map[string]any{"lists": []map[string]any{{
					"FileHash":   "HASH1",
					"SongName":   "晴天",
					"SingerName": "周杰伦",
					"AlbumName":  "叶惠美",
					"Duration":   269,
				}}},
			})
		case "/search":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":     200,
				"candidates": []map[string]any{{"id": "123", "accesskey": "KEY"}},
			})
		case "/download":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": 200, "content": encoded})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	svc.kugouSearchBase = server.URL
	svc.kugouKrcBase = server.URL
	svc.kugouLyricBase = server.URL

	resp, err := svc.Search(context.Background(), "song.mp3", "晴天", "周杰伦", SourceKugou)
	if err != nil {
		t.Fatalf("酷狗搜索失败: %v", err)
	}
	found := findOnlineResult(t, resp, "online:kugou:")
	if found.Source != SourceKugou || found.Artist != "周杰伦" {
		t.Fatalf("酷狗结果异常: %+v", found)
	}

	result, err := svc.Bind(context.Background(), "song.mp3", found.ID)
	if err != nil {
		t.Fatalf("酷狗绑定失败: %v", err)
	}
	if result.Translated {
		t.Fatalf("酷狗没有翻译，不应标记为已翻译")
	}
	got, ok := svc.AssociatedLyrics("song.mp3", "song.mp3")
	if !ok || len(got.Lines) != 1 || got.Lines[0].Text != "酷狗原文" {
		t.Fatalf("酷狗原文异常: %+v", got)
	}
}

// TestSearchUnknownSource 验证未知来源直接报错，而不是静默退回本地。
func TestSearchUnknownSource(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")
	if _, err := svc.Search(context.Background(), "song.mp3", "晴天", "", "unknown"); err == nil {
		t.Fatalf("未知歌词源应返回错误")
	}
}

// newTestSettings 构造临时设置存储并写入指定开关。
func newTestSettings(t *testing.T, value settings.Settings) *settings.Store {
	t.Helper()
	store, err := settings.Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatalf("创建设置失败: %v", err)
	}
	if err := store.Update(value); err != nil {
		t.Fatalf("保存设置失败: %v", err)
	}
	return store
}

// TestOfflineModeSkipsOnlineSources 验证离线模式下在线源一次也不请求。
func TestOfflineModeSkipsOnlineSources(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	var calls int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		_, _ = w.Write([]byte(`[]`))
	}))
	defer server.Close()
	svc.lrclibBase = server.URL
	svc.neteaseBase = server.URL
	svc.qqBase = server.URL
	svc.kugouSearchBase = server.URL
	svc.SetSettings(newTestSettings(t, settings.Settings{OfflineMode: true, AutoLoadLyrics: true}))

	resp, err := svc.Search(context.Background(), "song.mp3", "晴天", "周杰伦", SourceAuto)
	if err != nil {
		t.Fatalf("离线搜索失败: %v", err)
	}
	if !strings.Contains(resp.Warning, "离线模式") {
		t.Fatalf("应提示离线模式: %q", resp.Warning)
	}
	if got := atomic.LoadInt32(&calls); got != 0 {
		t.Fatalf("离线模式不应请求在线源，实际 %d 次", got)
	}
}

// TestAutoBindLyrics 验证自动加载会搜索并绑定第一条在线歌词。
func TestAutoBindLyrics(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		record := map[string]any{
			"id":           7,
			"trackName":    "晴天",
			"artistName":   "周杰伦",
			"albumName":    "叶惠美",
			"duration":     269,
			"syncedLyrics": "[00:01.00]自动加载的歌词",
		}
		switch {
		case r.URL.Path == "/api/search":
			_ = json.NewEncoder(w).Encode([]map[string]any{record})
		case strings.HasPrefix(r.URL.Path, "/api/get/"):
			_ = json.NewEncoder(w).Encode(record)
		default:
			// 网易云翻译兜底：返回空候选，避免测试访问真实网络
			_, _ = w.Write([]byte(`{"result":{"songs":[]}}`))
		}
	}))
	defer server.Close()
	svc.lrclibBase = server.URL
	svc.neteaseBase = server.URL
	svc.SetSettings(newTestSettings(t, settings.Settings{AutoLoadLyrics: true}))

	res, ok := svc.AutoBindLyrics(context.Background(), filepath.Join(storage, "song.mp3"), "song.mp3")
	if !ok {
		t.Fatalf("自动加载应成功")
	}
	if len(res.Lines) != 1 || res.Lines[0].Text != "自动加载的歌词" {
		t.Fatalf("自动加载歌词异常: %+v", res)
	}
	// 已绑定后再次调用直接返回结果，不再走搜索
	again, ok := svc.AutoBindLyrics(context.Background(), filepath.Join(storage, "song.mp3"), "song.mp3")
	if !ok || len(again.Lines) != 1 {
		t.Fatalf("已绑定时应直接返回: %+v", again)
	}
}

// TestAutoBindRespectsOfflineAndSwitch 验证离线模式或开关关闭时不自动联网。
func TestAutoBindRespectsOfflineAndSwitch(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	var calls int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		_, _ = w.Write([]byte(`[]`))
	}))
	defer server.Close()
	svc.lrclibBase = server.URL

	// 开关关闭：直接不尝试
	svc.SetSettings(newTestSettings(t, settings.Settings{AutoLoadLyrics: false}))
	if _, ok := svc.AutoBindLyrics(context.Background(), filepath.Join(storage, "song.mp3"), "song.mp3"); ok {
		t.Fatalf("关闭自动加载时不应绑定")
	}
	// 离线模式：即使开关开启也不联网
	svc.SetSettings(newTestSettings(t, settings.Settings{OfflineMode: true, AutoLoadLyrics: true}))
	if _, ok := svc.AutoBindLyrics(context.Background(), filepath.Join(storage, "song.mp3"), "song.mp3"); ok {
		t.Fatalf("离线模式不应自动绑定在线歌词")
	}
	if got := atomic.LoadInt32(&calls); got != 0 {
		t.Fatalf("不应请求在线源，实际 %d 次", got)
	}
}

// TestAutoPrefersLRCLIB 验证自动模式优先使用开放接口：
// LRCLIB 有结果时直接返回，不再请求任何非官方后备源。
func TestAutoPrefersLRCLIB(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	lrclib := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode([]map[string]any{{
			"id":           1,
			"trackName":    "晴天",
			"artistName":   "周杰伦",
			"albumName":    "叶惠美",
			"duration":     269,
			"syncedLyrics": "[00:01.00]LRCLIB 原文",
		}})
	}))
	defer lrclib.Close()

	var fallbackCalls int32
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&fallbackCalls, 1)
		_, _ = w.Write([]byte(`{"result":{"songs":[]}}`))
	}))
	defer fallback.Close()

	svc.lrclibBase = lrclib.URL
	svc.neteaseBase = fallback.URL
	svc.qqBase = fallback.URL
	svc.kugouSearchBase = fallback.URL

	resp, err := svc.Search(context.Background(), "song.mp3", "晴天", "周杰伦", SourceAuto)
	if err != nil {
		t.Fatalf("自动搜索失败: %v", err)
	}
	found := findOnlineResult(t, resp, "online:lrclib:")
	if found.Source != SourceLRCLIB {
		t.Fatalf("应命中 LRCLIB，实际: %+v", found)
	}
	if got := atomic.LoadInt32(&fallbackCalls); got != 0 {
		t.Fatalf("LRCLIB 有结果时不应请求后备源，实际请求 %d 次", got)
	}
}

// TestAutoFallsBackToNetease 验证 LRCLIB 没有结果时回退网易云并给出提示。
func TestAutoFallsBackToNetease(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	lrclib := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[]`))
	}))
	defer lrclib.Close()
	netease := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{"songs": []map[string]any{{
				"id":       11,
				"name":     "晴天",
				"duration": 269000,
				"artists":  []map[string]any{{"name": "周杰伦"}},
				"album":    map[string]any{"name": "叶惠美"},
			}}},
		})
	}))
	defer netease.Close()

	svc.lrclibBase = lrclib.URL
	svc.neteaseBase = netease.URL

	resp, err := svc.Search(context.Background(), "song.mp3", "晴天", "周杰伦", SourceAuto)
	if err != nil {
		t.Fatalf("自动搜索失败: %v", err)
	}
	found := findOnlineResult(t, resp, "online:netease:")
	if found.Source != SourceNetease {
		t.Fatalf("应回退到网易云，实际: %+v", found)
	}
	if !strings.Contains(resp.Warning, "已回退到网易云") {
		t.Fatalf("缺少回退提示: %q", resp.Warning)
	}
}

// TestAutoFallsThroughToQQ 验证 LRCLIB 与网易云都没有结果时继续回退 QQ。
func TestAutoFallsThroughToQQ(t *testing.T) {
	svc, _, storage := newTestService(t)
	writeFile(t, storage, "song.mp3", "x")

	lrclib := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[]`))
	}))
	defer lrclib.Close()
	netease := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"result":{"songs":[]}}`))
	}))
	defer netease.Close()
	qq := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": 0,
			"data": map[string]any{"song": map[string]any{"list": []map[string]any{{
				"songmid":   "mid1",
				"songname":  "晴天",
				"albumname": "叶惠美",
				"interval":  269,
				"singer":    []map[string]any{{"name": "周杰伦"}},
			}}}},
		})
	}))
	defer qq.Close()

	svc.lrclibBase = lrclib.URL
	svc.neteaseBase = netease.URL
	svc.qqBase = qq.URL

	resp, err := svc.Search(context.Background(), "song.mp3", "晴天", "周杰伦", SourceAuto)
	if err != nil {
		t.Fatalf("自动搜索失败: %v", err)
	}
	found := findOnlineResult(t, resp, "online:qq:")
	if found.Source != SourceQQ {
		t.Fatalf("应回退到 QQ 音乐，实际: %+v", found)
	}
	if !strings.Contains(resp.Warning, "已回退到QQ 音乐") {
		t.Fatalf("缺少回退提示: %q", resp.Warning)
	}
}
