package collection

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"music-online-service/internal/auth"
)

// testSecret 是测试用 JWT 签名密钥（仅本文件使用）。
const testSecret = "collection-test-secret"

// newTestServer 创建带鉴权的测试服务：真实 Store + 歌单/收藏路由 + auth.RequireAuth。
// 返回的 handler 已具备与生产一致的 401 行为，username 用于签发测试访问令牌。
func newTestServer(t *testing.T, username string) (*Store, http.Handler) {
	t.Helper()
	store := openTestStore(t)

	// 签发访问令牌，模拟已登录用户
	token, err := auth.IssueToken(testSecret, username, time.Hour, auth.TokenTypeAccess)
	if err != nil {
		t.Fatalf("IssueToken: %v", err)
	}

	// 包一层鉴权中间件，与 main.go 的挂载方式保持一致
	h := auth.RequireAuth(testSecret, NewHandler(store))
	return store, handlerWithToken{token: token, next: h}
}

// handlerWithToken 在每次请求上附加 Authorization 头，简化各用例的调用。
type handlerWithToken struct {
	token string
	next  http.Handler
}

func (h handlerWithToken) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	r.Header.Set("Authorization", "Bearer "+h.token)
	h.next.ServeHTTP(w, r)
}

// doJSON 发起一次 JSON 请求并返回响应记录器；body 为 nil 时不带请求体。
func doJSON(t *testing.T, h http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("序列化请求体: %v", err)
		}
		reader = bytes.NewReader(data)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// decode 把响应体解码到 dst，解码失败直接终止测试。
func decode[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var dst T
	if err := json.Unmarshal(rec.Body.Bytes(), &dst); err != nil {
		t.Fatalf("解析响应 %q: %v", rec.Body.String(), err)
	}
	return dst
}

// errorMessageOf 读取错误响应中的中文消息。
func errorMessageOf(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	return decode[struct {
		Error string `json:"error"`
	}](t, rec).Error
}

// TestHTTPRequiresAuth 验证：未携带有效令牌时所有端点都返回 401。
func TestHTTPRequiresAuth(t *testing.T) {
	store := openTestStore(t)
	h := NewHandler(store)

	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/api/playlists"},
		{http.MethodPost, "/api/playlists"},
		{http.MethodGet, "/api/playlists/1"},
		{http.MethodGet, "/api/favorites?kind=track"},
		{http.MethodPut, "/api/favorites"},
	} {
		rec := doJSON(t, h, tc.method, tc.path, nil)
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s 未登录应返回 401，实际: %d", tc.method, tc.path, rec.Code)
		}
	}
}

// TestPlaylistHTTPCRUD 验证歌单接口主流程：创建 → 列表 → 详情 → 重命名 → 加曲 → 移曲 → 删除。
func TestPlaylistHTTPCRUD(t *testing.T) {
	_, h := newTestServer(t, "alice")

	// 创建
	rec := doJSON(t, h, http.MethodPost, "/api/playlists", map[string]string{"name": "  通勤  "})
	if rec.Code != http.StatusCreated {
		t.Fatalf("创建歌单状态码应为 201，实际: %d body=%s", rec.Code, rec.Body.String())
	}
	created := decode[Playlist](t, rec)
	if created.Name != "通勤" {
		t.Fatalf("名称应去除首尾空白，实际: %q", created.Name)
	}

	// 列表
	rec = doJSON(t, h, http.MethodGet, "/api/playlists", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("列表状态码: %d", rec.Code)
	}
	list := decode[struct {
		Playlists []Playlist `json:"playlists"`
	}](t, rec)
	if len(list.Playlists) != 1 || list.Playlists[0].ID != created.ID {
		t.Fatalf("列表结果异常: %+v", list.Playlists)
	}

	// 详情（空歌单）
	rec = doJSON(t, h, http.MethodGet, "/api/playlists/"+itoa(created.ID), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("详情状态码: %d body=%s", rec.Code, rec.Body.String())
	}
	detail := decode[Detail](t, rec)
	if detail.Count != 0 || detail.Items == nil {
		t.Fatalf("空歌单详情异常: %+v", detail)
	}

	// 重命名
	rec = doJSON(t, h, http.MethodPatch, "/api/playlists/"+itoa(created.ID), map[string]string{"name": "深夜"})
	if rec.Code != http.StatusOK {
		t.Fatalf("重命名状态码: %d body=%s", rec.Code, rec.Body.String())
	}
	if renamed := decode[Playlist](t, rec); renamed.Name != "深夜" {
		t.Fatalf("重命名结果异常: %+v", renamed)
	}

	// 批量加曲
	rec = doJSON(t, h, http.MethodPost, "/api/playlists/"+itoa(created.ID)+"/items", map[string]any{
		"items": []map[string]string{
			{"path": "a/1.mp3", "name": "1.mp3", "title": "第一首", "artist": "A", "album": "X"},
			{"path": "a/2.mp3", "name": "2.mp3"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("加曲状态码: %d body=%s", rec.Code, rec.Body.String())
	}
	detail = decode[Detail](t, rec)
	if detail.Count != 2 || len(detail.Items) != 2 {
		t.Fatalf("加曲后详情异常: %+v", detail)
	}
	firstItemID := detail.Items[0].ID

	// 移除一条
	rec = doJSON(t, h, http.MethodDelete,
		"/api/playlists/"+itoa(created.ID)+"/items/"+itoa(firstItemID), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("移曲状态码: %d body=%s", rec.Code, rec.Body.String())
	}
	detail = decode[Detail](t, rec)
	if detail.Count != 1 || detail.Items[0].Path != "a/2.mp3" {
		t.Fatalf("移曲后详情异常: %+v", detail)
	}

	// 删除歌单
	rec = doJSON(t, h, http.MethodDelete, "/api/playlists/"+itoa(created.ID), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("删除状态码: %d body=%s", rec.Code, rec.Body.String())
	}
	// 删除后详情为 404
	rec = doJSON(t, h, http.MethodGet, "/api/playlists/"+itoa(created.ID), nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("删除后详情应 404，实际: %d", rec.Code)
	}
}

// TestPlaylistHTTPRemoveItemsByPrefix 验证按目录批量移除：删除目录直属与子目录条目，
// 不误伤前缀相似的兄弟目录；空目录参数返回 400，重复移除返回 0。
func TestPlaylistHTTPRemoveItemsByPrefix(t *testing.T) {
	_, h := newTestServer(t, "alice")

	created := decode[Playlist](t, doJSON(t, h, http.MethodPost, "/api/playlists", map[string]string{"name": "通勤"}))
	base := "/api/playlists/" + itoa(created.ID)
	rec := doJSON(t, h, http.MethodPost, base+"/items", map[string]any{
		"items": []map[string]string{
			{"path": "dir/1.mp3", "name": "1.mp3"},
			{"path": "dir/sub/2.mp3", "name": "2.mp3"},
			{"path": "dir2/3.mp3", "name": "3.mp3"},
			{"path": "other.mp3", "name": "other.mp3"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("加曲状态码: %d body=%s", rec.Code, rec.Body.String())
	}

	// 空目录参数：拒绝执行，避免误删整个歌单
	rec = doJSON(t, h, http.MethodDelete, base+"/items", nil)
	if rec.Code != http.StatusBadRequest || errorMessageOf(t, rec) != "目录路径不能为空" {
		t.Fatalf("空目录应 400，实际: %d %q", rec.Code, rec.Body.String())
	}

	// dir：删除直属与子目录两首；dir2 与根下文件保留
	rec = doJSON(t, h, http.MethodDelete, base+"/items?prefix=dir", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("批量移除状态码: %d body=%s", rec.Code, rec.Body.String())
	}
	result := decode[struct {
		Removed  int64  `json:"removed"`
		Playlist Detail `json:"playlist"`
	}](t, rec)
	if result.Removed != 2 || result.Playlist.Count != 2 {
		t.Fatalf("批量移除结果异常: removed=%d count=%d", result.Removed, result.Playlist.Count)
	}
	paths := make([]string, 0, len(result.Playlist.Items))
	for _, item := range result.Playlist.Items {
		paths = append(paths, item.Path)
	}
	if strings.Join(paths, ",") != "dir2/3.mp3,other.mp3" {
		t.Fatalf("保留条目异常: %v", paths)
	}

	// 再次移除同一目录：0 首，歌单内容不变
	rec = doJSON(t, h, http.MethodDelete, base+"/items?prefix=dir", nil)
	result = decode[struct {
		Removed  int64  `json:"removed"`
		Playlist Detail `json:"playlist"`
	}](t, rec)
	if rec.Code != http.StatusOK || result.Removed != 0 || result.Playlist.Count != 2 {
		t.Fatalf("重复移除应无变化，实际: %d removed=%d count=%d", rec.Code, result.Removed, result.Playlist.Count)
	}
}

// TestPlaylistHTTPValidation 验证名称与参数校验的中文错误响应。
func TestPlaylistHTTPValidation(t *testing.T) {
	_, h := newTestServer(t, "alice")

	// 空名称
	rec := doJSON(t, h, http.MethodPost, "/api/playlists", map[string]string{"name": "   "})
	if rec.Code != http.StatusBadRequest || errorMessageOf(t, rec) != "歌单名称不能为空" {
		t.Fatalf("空名称应 400/歌单名称不能为空，实际: %d %q", rec.Code, rec.Body.String())
	}

	// 超过 50 个字符（按 Unicode 字符数计算）
	longName := strings.Repeat("歌", 51)
	rec = doJSON(t, h, http.MethodPost, "/api/playlists", map[string]string{"name": longName})
	if rec.Code != http.StatusBadRequest || errorMessageOf(t, rec) != "歌单名称不能超过 50 个字符" {
		t.Fatalf("超长名称应 400，实际: %d %q", rec.Code, rec.Body.String())
	}

	// 创建成功后再创建同名 → 409
	rec = doJSON(t, h, http.MethodPost, "/api/playlists", map[string]string{"name": "通勤"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("首次创建应成功: %d %s", rec.Code, rec.Body.String())
	}
	rec = doJSON(t, h, http.MethodPost, "/api/playlists", map[string]string{"name": "通勤"})
	if rec.Code != http.StatusConflict || errorMessageOf(t, rec) != "歌单名称已存在" {
		t.Fatalf("重名应 409，实际: %d %q", rec.Code, rec.Body.String())
	}

	// 非法 ID 一律按不存在处理
	rec = doJSON(t, h, http.MethodGet, "/api/playlists/abc", nil)
	if rec.Code != http.StatusNotFound || errorMessageOf(t, rec) != "歌单不存在" {
		t.Fatalf("非法 ID 应 404，实际: %d %q", rec.Code, rec.Body.String())
	}

	// 空曲目数组
	created := decode[Playlist](t, doJSON(t, h, http.MethodPost, "/api/playlists", map[string]string{"name": "深夜"}))
	rec = doJSON(t, h, http.MethodPost, "/api/playlists/"+itoa(created.ID)+"/items", map[string]any{"items": []any{}})
	if rec.Code != http.StatusBadRequest || errorMessageOf(t, rec) != "请选择要添加的曲目" {
		t.Fatalf("空曲目应 400，实际: %d %q", rec.Code, rec.Body.String())
	}

	// 曲目缺少路径
	rec = doJSON(t, h, http.MethodPost, "/api/playlists/"+itoa(created.ID)+"/items", map[string]any{
		"items": []map[string]string{{"name": "1.mp3"}},
	})
	if rec.Code != http.StatusBadRequest || errorMessageOf(t, rec) != "曲目参数无效" {
		t.Fatalf("缺路径应 400，实际: %d %q", rec.Code, rec.Body.String())
	}
}

// TestPlaylistHTTPIsolation 验证：他人歌单在 HTTP 层统一返回 404 歌单不存在。
func TestPlaylistHTTPIsolation(t *testing.T) {
	aliceStore, aliceH := newTestServer(t, "alice")
	created, err := aliceStore.CreatePlaylist("alice", "通勤")
	if err != nil {
		t.Fatalf("CreatePlaylist: %v", err)
	}

	// bob 的独立服务（共享同一数据库，但令牌用户名为 bob）
	store2 := aliceStore
	bobH := auth.RequireAuth(testSecret, NewHandler(store2))
	token, err := auth.IssueToken(testSecret, "bob", time.Hour, auth.TokenTypeAccess)
	if err != nil {
		t.Fatalf("IssueToken(bob): %v", err)
	}
	bob := handlerWithToken{token: token, next: bobH}

	// alice 能访问自己的歌单
	rec := doJSON(t, aliceH, http.MethodGet, "/api/playlists/"+itoa(created.ID), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice 详情应 200，实际: %d", rec.Code)
	}
	// bob 访问同一 ID → 404
	rec = doJSON(t, bob, http.MethodGet, "/api/playlists/"+itoa(created.ID), nil)
	if rec.Code != http.StatusNotFound || errorMessageOf(t, rec) != "歌单不存在" {
		t.Fatalf("bob 访问他人歌单应 404，实际: %d %q", rec.Code, rec.Body.String())
	}
	// bob 删除他人歌单 → 404
	rec = doJSON(t, bob, http.MethodDelete, "/api/playlists/"+itoa(created.ID), nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("bob 删除他人歌单应 404，实际: %d", rec.Code)
	}
}

// TestFavoritesHTTP 验证三类收藏的增删查与参数校验。
func TestFavoritesHTTP(t *testing.T) {
	_, h := newTestServer(t, "alice")

	// 收藏一首歌（额外携带 album/artist，应由存储层归一化，不参与歌曲键）
	rec := doJSON(t, h, http.MethodPut, "/api/favorites", map[string]string{
		"kind": "track", "path": "a/1.mp3", "name": "1.mp3", "title": "第一首", "album": "X", "artist": "A",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("收藏歌曲状态码: %d body=%s", rec.Code, rec.Body.String())
	}

	// 重复收藏幂等
	rec = doJSON(t, h, http.MethodPut, "/api/favorites", map[string]string{
		"kind": "track", "path": "a/1.mp3", "name": "1.mp3",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("重复收藏状态码: %d", rec.Code)
	}

	// 查询歌曲收藏
	rec = doJSON(t, h, http.MethodGet, "/api/favorites?kind=track", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("查询收藏状态码: %d", rec.Code)
	}
	list := decode[struct {
		Items []Favorite `json:"items"`
	}](t, rec)
	if len(list.Items) != 1 || list.Items[0].Path != "a/1.mp3" {
		t.Fatalf("歌曲收藏结果异常: %+v", list.Items)
	}

	// 收藏专辑与歌手
	for _, body := range []map[string]string{
		{"kind": "album", "album": "X", "artist": "A", "name": "X"},
		{"kind": "artist", "artist": "A", "name": "A"},
	} {
		rec = doJSON(t, h, http.MethodPut, "/api/favorites", body)
		if rec.Code != http.StatusOK {
			t.Fatalf("收藏 %s 状态码: %d body=%s", body["kind"], rec.Code, rec.Body.String())
		}
	}
	rec = doJSON(t, h, http.MethodGet, "/api/favorites?kind=album", nil)
	if list := decode[struct {
		Items []Favorite `json:"items"`
	}](t, rec); len(list.Items) != 1 || list.Items[0].Album != "X" {
		t.Fatalf("专辑收藏结果异常: %+v", list.Items)
	}
	rec = doJSON(t, h, http.MethodGet, "/api/favorites?kind=artist", nil)
	if list := decode[struct {
		Items []Favorite `json:"items"`
	}](t, rec); len(list.Items) != 1 || list.Items[0].Artist != "A" {
		t.Fatalf("歌手收藏结果异常: %+v", list.Items)
	}

	// 取消歌曲收藏（仅传 kind+path，符合前端最小参数）
	rec = doJSON(t, h, http.MethodDelete, "/api/favorites?kind=track&path=a%2F1.mp3", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("取消收藏状态码: %d body=%s", rec.Code, rec.Body.String())
	}
	rec = doJSON(t, h, http.MethodGet, "/api/favorites?kind=track", nil)
	if list := decode[struct {
		Items []Favorite `json:"items"`
	}](t, rec); len(list.Items) != 0 {
		t.Fatalf("取消后歌曲收藏应为空，实际: %+v", list.Items)
	}

	// 未知类型 → 400
	rec = doJSON(t, h, http.MethodGet, "/api/favorites?kind=unknown", nil)
	if rec.Code != http.StatusBadRequest || errorMessageOf(t, rec) != "收藏类型无效" {
		t.Fatalf("未知类型应 400，实际: %d %q", rec.Code, rec.Body.String())
	}

	// 收藏歌曲缺少路径 → 400
	rec = doJSON(t, h, http.MethodPut, "/api/favorites", map[string]string{"kind": "track"})
	if rec.Code != http.StatusBadRequest || errorMessageOf(t, rec) != "收藏对象参数无效" {
		t.Fatalf("缺路径收藏应 400，实际: %d %q", rec.Code, rec.Body.String())
	}

	// 取消收藏也校验类型
	rec = doJSON(t, h, http.MethodDelete, "/api/favorites?kind=unknown", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("取消收藏未知类型应 400，实际: %d", rec.Code)
	}
}

// itoa 把 int64 转为十进制字符串，简化测试 URL 拼接。
func itoa(v int64) string {
	return strconv.FormatInt(v, 10)
}
