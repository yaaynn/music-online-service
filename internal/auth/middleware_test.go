package auth

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// newAuthEnv 构造中间件测试环境：返回一个有效 token，
// 以及受 RequireAuth 保护的桩路由（回显 "user=<username>"，供断言）。
func newAuthEnv(t *testing.T) (string, http.Handler) {
	t.Helper()
	const secret = "test-secret"

	token, err := IssueToken(secret, "alice", 5*time.Minute, TokenTypeAccess)
	if err != nil {
		t.Fatalf("IssueToken: %v", err)
	}

	// 桩路由：仅当中间件已把用户名写入 context 时才回显
	stub := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := UserFrom(r.Context())
		if !ok {
			t.Error("桩路由中 UserFrom 应返回 true")
			return
		}
		_, _ = w.Write([]byte("user=" + user))
	})

	return token, RequireAuth(secret, stub)
}

// TestNoCredentials 验证：无 Authorization 头也无 Cookie 时返回 401，
// 响应体为 {"error":"未登录"}。
func TestNoCredentials(t *testing.T) {
	_, h := newAuthEnv(t)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("状态码应为 401，实际 %d", rec.Code)
	}
	if got := rec.Body.String(); got != `{"error":"未登录"}` {
		t.Fatalf("响应体应为 %q，实际 %q", `{"error":"未登录"}`, got)
	}
}

// TestBearerOK 验证：携带有效 Bearer token 时通过鉴权并回显用户名。
func TestBearerOK(t *testing.T) {
	token, h := newAuthEnv(t)

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer "+token)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("状态码应为 200，实际 %d", rec.Code)
	}
	if got := rec.Body.String(); got != "user=alice" {
		t.Fatalf("回显应为 %q，实际 %q", "user=alice", got)
	}
}

// TestCookieOK 验证：仅携带 mos_token Cookie（无 Authorization 头）也能通过鉴权。
func TestCookieOK(t *testing.T) {
	token, h := newAuthEnv(t)

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(&http.Cookie{Name: "mos_token", Value: token})

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("状态码应为 200，实际 %d", rec.Code)
	}
	if got := rec.Body.String(); got != "user=alice" {
		t.Fatalf("回显应为 %q，实际 %q", "user=alice", got)
	}
}

// TestForgedToken 验证：使用错误密钥伪造签名的 token 必须被拒绝（401）。
func TestForgedToken(t *testing.T) {
	_, h := newAuthEnv(t)

	// 用另一个密钥签发的 token 即"伪造 token"：签名校验应不通过
	forged, err := IssueToken("wrong-secret", "alice", 5*time.Minute, TokenTypeAccess)
	if err != nil {
		t.Fatalf("IssueToken(伪造): %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer "+forged)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("状态码应为 401，实际 %d", rec.Code)
	}
}

// TestRefreshTokenRejected 验证：刷新令牌不能用于访问普通接口（类型不符必须 401）。
func TestRefreshTokenRejected(t *testing.T) {
	_, h := newAuthEnv(t)

	// 用同一密钥签发刷新令牌，仅类型不同
	refresh, err := IssueToken("test-secret", "alice", 5*time.Minute, TokenTypeRefresh)
	if err != nil {
		t.Fatalf("IssueToken(refresh): %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(&http.Cookie{Name: "mos_token", Value: refresh})

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("刷新令牌访问普通接口应返回 401，实际 %d", rec.Code)
	}
}
