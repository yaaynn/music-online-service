package playback

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"music-online-service/internal/auth"
)

// testSecret 是测试用 JWT 签名密钥（仅本文件使用）。
const testSecret = "playback-test-secret"

// newTestServer 创建带鉴权的测试服务：真实 Store + 播放状态路由 + auth.RequireAuth。
func newTestServer(t *testing.T, username string) (*Store, http.Handler) {
	t.Helper()
	store := openTestStore(t)

	// 签发访问令牌，模拟已登录用户
	token, err := auth.IssueToken(testSecret, username, time.Hour, auth.TokenTypeAccess)
	if err != nil {
		t.Fatalf("IssueToken: %v", err)
	}
	return store, handlerWithToken{token: token, next: auth.RequireAuth(testSecret, NewHandler(store))}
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

// TestHTTPRequiresAuth 验证：未登录时三个端点都返回 401。
func TestHTTPRequiresAuth(t *testing.T) {
	store := openTestStore(t)
	h := NewHandler(store)
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/api/player"},
		{http.MethodPut, "/api/player"},
		{http.MethodPut, "/api/player/position"},
	} {
		rec := doJSON(t, h, tc.method, tc.path, nil)
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s 未登录应返回 401，实际: %d", tc.method, tc.path, rec.Code)
		}
	}
}

// TestGetEmptyHTTP 验证：未保存过时返回空快照与 revision 0，队列为 []。
func TestGetEmptyHTTP(t *testing.T) {
	_, h := newTestServer(t, "alice")
	rec := doJSON(t, h, http.MethodGet, "/api/player", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码应为 200，实际: %d", rec.Code)
	}
	snap := decode[Snapshot](t, rec)
	if snap.Revision != 0 || snap.Index != -1 || len(snap.Queue) != 0 {
		t.Fatalf("空快照异常: %+v", snap)
	}
	if !strings.Contains(rec.Body.String(), `"queue":[]`) {
		t.Fatalf("空队列应序列化为 []，实际: %s", rec.Body.String())
	}
}

// TestPutThenGetHTTP 验证完整写入与读取，并返回递增后的 revision。
func TestPutThenGetHTTP(t *testing.T) {
	_, h := newTestServer(t, "alice")
	put := doJSON(t, h, http.MethodPut, "/api/player", map[string]any{
		"queue": []map[string]any{
			{"path": "a.mp3", "name": "a.mp3", "media": nil},
			{"path": "b.mp3", "name": "b.mp3", "media": nil},
		},
		"index":    1,
		"mode":     ModeShuffle,
		"position": 8.5,
	})
	if put.Code != http.StatusOK {
		t.Fatalf("写入状态码应为 200，实际: %d body=%s", put.Code, put.Body.String())
	}
	rev := decode[struct {
		Revision int64 `json:"revision"`
	}](t, put).Revision
	if rev != 1 {
		t.Fatalf("首次写入 revision 应为 1，实际: %d", rev)
	}

	rec := doJSON(t, h, http.MethodGet, "/api/player", nil)
	snap := decode[Snapshot](t, rec)
	if snap.Revision != 1 || snap.Index != 1 || snap.Mode != ModeShuffle || snap.Position != 8.5 {
		t.Fatalf("读取结果异常: %+v", snap)
	}
	if len(snap.Queue) != 2 || snap.Queue[0].Path != "a.mp3" {
		t.Fatalf("队列内容异常: %+v", snap.Queue)
	}
}

// TestPutSingleModeHTTP 验证单曲循环模式可以正常写入并读回。
func TestPutSingleModeHTTP(t *testing.T) {
	_, h := newTestServer(t, "alice")
	put := doJSON(t, h, http.MethodPut, "/api/player", map[string]any{
		"queue": []map[string]any{
			{"path": "a.mp3", "name": "a.mp3", "media": nil},
		},
		"index":    0,
		"mode":     ModeSingle,
		"position": 0,
	})
	if put.Code != http.StatusOK {
		t.Fatalf("写入状态码应为 200，实际: %d body=%s", put.Code, put.Body.String())
	}
	snap := decode[Snapshot](t, doJSON(t, h, http.MethodGet, "/api/player", nil))
	if snap.Mode != ModeSingle {
		t.Fatalf("模式应为 %q，实际: %q", ModeSingle, snap.Mode)
	}
}

// TestPutInvalidHTTP 验证非法入参统一返回 400 与中文原因。
func TestPutInvalidHTTP(t *testing.T) {
	_, h := newTestServer(t, "alice")
	cases := []struct {
		name string
		body map[string]any
		want string
	}{
		{"模式非法", map[string]any{"queue": []any{}, "index": -1, "mode": "bad", "position": 0}, "播放模式不合法"},
		{"下标越界", map[string]any{"queue": []any{map[string]any{"path": "a.mp3", "name": "a"}}, "index": 5, "mode": ModeOrdered, "position": 0}, "播放队列下标不合法"},
		{"进度为负", map[string]any{"queue": []any{}, "index": -1, "mode": ModeOrdered, "position": -1}, "播放进度不合法"},
		{"空路径", map[string]any{"queue": []any{map[string]any{"path": "", "name": "a"}}, "index": 0, "mode": ModeOrdered, "position": 0}, "播放队列中存在无路径的曲目"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doJSON(t, h, http.MethodPut, "/api/player", tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("状态码应为 400，实际: %d", rec.Code)
			}
			if got := errorMessageOf(t, rec); got != tc.want {
				t.Fatalf("错误文案应为 %q，实际: %q", tc.want, got)
			}
		})
	}
}

// TestPutTooLargeHTTP 验证请求体超过 1 MiB 时返回 400，而不是写入超大 JSON。
func TestPutTooLargeHTTP(t *testing.T) {
	_, h := newTestServer(t, "alice")
	// 构造超过 1 MiB 的合法 JSON：多余字段会被忽略，但大小限制先于解码生效
	body := `{"mode":"ordered","queue":[],"index":-1,"position":0,"pad":"` +
		strings.Repeat("x", (1<<20)+1) + `"}`
	req := httptest.NewRequest(http.MethodPut, "/api/player", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("超限请求体应返回 400，实际: %d", rec.Code)
	}
}

// TestPositionHTTP 验证进度接口：同曲更新、换曲后旧进度被忽略。
func TestPositionHTTP(t *testing.T) {
	_, h := newTestServer(t, "alice")
	// 先写入 a.mp3 为当前曲
	doJSON(t, h, http.MethodPut, "/api/player", map[string]any{
		"queue":    []map[string]any{{"path": "a.mp3", "name": "a.mp3"}},
		"index":    0,
		"mode":     ModeOrdered,
		"position": 0,
	})

	// 同曲上报：应更新
	rec := doJSON(t, h, http.MethodPut, "/api/player/position", map[string]any{
		"index": 0, "path": "a.mp3", "position": 25,
	})
	if rec.Code != http.StatusOK || !decode[struct {
		Updated bool `json:"updated"`
	}](t, rec).Updated {
		t.Fatalf("同曲进度应更新成功: %d %s", rec.Code, rec.Body.String())
	}
	// 将当前曲换成 b.mp3
	doJSON(t, h, http.MethodPut, "/api/player", map[string]any{
		"queue":    []map[string]any{{"path": "b.mp3", "name": "b.mp3"}},
		"index":    0,
		"mode":     ModeOrdered,
		"position": 0,
	})
	// 旧设备仍上报 a.mp3：应被忽略
	rec = doJSON(t, h, http.MethodPut, "/api/player/position", map[string]any{
		"index": 0, "path": "a.mp3", "position": 40,
	})
	if rec.Code != http.StatusOK || decode[struct {
		Updated bool `json:"updated"`
	}](t, rec).Updated {
		t.Fatalf("换曲后的旧进度不应生效: %d %s", rec.Code, rec.Body.String())
	}
}

// TestUserIsolationHTTP 验证不同账号的播放快照完全隔离。
func TestUserIsolationHTTP(t *testing.T) {
	_, alice := newTestServer(t, "alice")
	_, bob := newTestServer(t, "bob")

	doJSON(t, alice, http.MethodPut, "/api/player", map[string]any{
		"queue":    []map[string]any{{"path": "a.mp3", "name": "a.mp3"}},
		"index":    0,
		"mode":     ModeOrdered,
		"position": 0,
	})

	rec := doJSON(t, bob, http.MethodGet, "/api/player", nil)
	snap := decode[Snapshot](t, rec)
	if snap.Revision != 0 || len(snap.Queue) != 0 {
		t.Fatalf("bob 不应读取到 alice 的快照: %+v", snap)
	}
}
