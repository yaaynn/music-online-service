package auth

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// 测试用令牌有效期：访问 5 分钟、刷新 10 分钟，便于断言 Cookie 的 MaxAge
const (
	testAccessTTL  = 5 * time.Minute
	testRefreshTTL = 10 * time.Minute
)

// newHandlerEnv 构造 handler 测试环境：真实临时文件库 + 预置 alice 用户，
// 返回待测的 http.Handler（含 /api/auth/* 全部路由）。
func newHandlerEnv(t *testing.T) http.Handler {
	t.Helper()
	s := openTestStore(t)
	if err := s.AddUser("alice", "pw123456"); err != nil {
		t.Fatalf("AddUser(alice): %v", err)
	}
	return NewHandler(s, "test-secret", testAccessTTL, testRefreshTTL)
}

// postJSON 向指定路径发送 JSON POST 请求并返回响应记录器。
func postJSON(t *testing.T, h http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// findCookie 在响应的 Set-Cookie 中查找指定名称的 Cookie，未找到返回 nil。
func findCookie(t *testing.T, rec *httptest.ResponseRecorder, name string) *http.Cookie {
	t.Helper()
	for _, c := range rec.Result().Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// TestLoginOK 验证：正确口令登录返回 200、非空 token、username=alice，
// 并通过 Set-Cookie 下发访问与刷新两个 HttpOnly Cookie，有效期与配置一致。
func TestLoginOK(t *testing.T) {
	h := newHandlerEnv(t)

	rec := postJSON(t, h, "/api/auth/login", `{"username":"alice","password":"pw123456"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码应为 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		Token    string `json:"token"`
		Username string `json:"username"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("解析登录响应: %v", err)
	}
	if resp.Token == "" {
		t.Fatal("响应 token 应非空")
	}
	if resp.Username != "alice" {
		t.Fatalf("响应 username 应为 alice，实际 %q", resp.Username)
	}

	// 访问令牌：HttpOnly、全站路径、有效期 5 分钟
	ck := findCookie(t, rec, "mos_token")
	if ck == nil {
		t.Fatal("响应应包含 mos_token Cookie")
	}
	if !ck.HttpOnly {
		t.Fatal("mos_token Cookie 应带 HttpOnly")
	}
	if ck.Value != resp.Token {
		t.Fatal("mos_token Cookie 值应与响应 token 一致")
	}
	if ck.MaxAge != int(testAccessTTL/time.Second) {
		t.Fatalf("mos_token MaxAge 应为 %d，实际 %d", int(testAccessTTL/time.Second), ck.MaxAge)
	}

	// 刷新令牌：HttpOnly、仅 /api/auth/ 路径、有效期 10 分钟
	rf := findCookie(t, rec, "mos_refresh")
	if rf == nil {
		t.Fatal("响应应包含 mos_refresh Cookie")
	}
	if !rf.HttpOnly {
		t.Fatal("mos_refresh Cookie 应带 HttpOnly")
	}
	if rf.Value == "" {
		t.Fatal("mos_refresh Cookie 值应非空")
	}
	if rf.Path != "/api/auth/" {
		t.Fatalf("mos_refresh Cookie Path 应为 /api/auth/，实际 %q", rf.Path)
	}
	if rf.MaxAge != int(testRefreshTTL/time.Second) {
		t.Fatalf("mos_refresh MaxAge 应为 %d，实际 %d", int(testRefreshTTL/time.Second), rf.MaxAge)
	}
}

// TestLoginBad 验证：错误口令登录返回 401，响应体为 {"error":"用户名或密码错误"}。
func TestLoginBad(t *testing.T) {
	h := newHandlerEnv(t)

	rec := postJSON(t, h, "/api/auth/login", `{"username":"alice","password":"wrong-pass"}`)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("状态码应为 401，实际 %d", rec.Code)
	}
	if got := rec.Body.String(); got != `{"error":"用户名或密码错误"}` {
		t.Fatalf("响应体应为 %q，实际 %q", `{"error":"用户名或密码错误"}`, got)
	}
}

// TestLoginUnknownUser 验证：未知用户登录与口令错误登录（TestLoginBad）
// 的响应完全一致——均为 401 + 相同错误体，不泄露"用户是否存在"。
func TestLoginUnknownUser(t *testing.T) {
	h := newHandlerEnv(t)

	rec := postJSON(t, h, "/api/auth/login", `{"username":"nobody","password":"whatever123"}`)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("状态码应为 401，实际 %d", rec.Code)
	}
	if got := rec.Body.String(); got != `{"error":"用户名或密码错误"}` {
		t.Fatalf("响应体应为 %q，实际 %q", `{"error":"用户名或密码错误"}`, got)
	}
}

// postWithCookie 向指定路径发送 POST 请求并携带给定 Cookie。
func postWithCookie(t *testing.T, h http.Handler, path string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, nil)
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// TestLogout 验证：登出返回 200，且 Set-Cookie 将访问与刷新 Cookie 都置空并立即过期。
func TestLogout(t *testing.T) {
	h := newHandlerEnv(t)

	rec := postJSON(t, h, "/api/auth/logout", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码应为 200，实际 %d", rec.Code)
	}

	for _, name := range []string{"mos_token", "mos_refresh"} {
		ck := findCookie(t, rec, name)
		if ck == nil {
			t.Fatalf("响应应包含用于清除的 %s Cookie", name)
		}
		if ck.Value != "" {
			t.Fatalf("%s Cookie 值应为空，实际 %q", name, ck.Value)
		}
		// 注意：服务端写入 MaxAge<0 时 Go 会发出 "Max-Age=0"，回读解析后为 -1，仍满足 <0 语义
		if ck.MaxAge >= 0 {
			t.Fatalf("%s Cookie MaxAge 应小于 0，实际 %d", name, ck.MaxAge)
		}
	}

	// 刷新令牌必须按原 Path 清除，否则浏览器不会覆盖原 Cookie
	if ck := findCookie(t, rec, "mos_refresh"); ck.Path != "/api/auth/" {
		t.Fatalf("清除 mos_refresh 的 Path 应为 /api/auth/，实际 %q", ck.Path)
	}
}

// TestRefreshRotatesTokens 验证刷新接口：凭刷新令牌可换取新的一对令牌，
// 两个 Cookie 均被轮换（值不同）且有效期重新续满，响应回显用户名。
func TestRefreshRotatesTokens(t *testing.T) {
	h := newHandlerEnv(t)

	loginRec := postJSON(t, h, "/api/auth/login", `{"username":"alice","password":"pw123456"}`)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("登录应返回 200，实际 %d", loginRec.Code)
	}
	oldAccess := findCookie(t, loginRec, "mos_token")
	oldRefresh := findCookie(t, loginRec, "mos_refresh")
	if oldAccess == nil || oldRefresh == nil {
		t.Fatal("登录响应应同时下发访问与刷新 Cookie")
	}

	rec := postWithCookie(t, h, "/api/auth/refresh", &http.Cookie{Name: "mos_refresh", Value: oldRefresh.Value})
	if rec.Code != http.StatusOK {
		t.Fatalf("刷新应返回 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != `{"username":"alice"}` {
		t.Fatalf("响应体应为 %q，实际 %q", `{"username":"alice"}`, got)
	}

	newAccess := findCookie(t, rec, "mos_token")
	newRefresh := findCookie(t, rec, "mos_refresh")
	if newAccess == nil || newRefresh == nil {
		t.Fatal("刷新响应应同时轮换两个 Cookie")
	}
	if newAccess.Value == oldAccess.Value {
		t.Fatal("访问令牌应被轮换（新旧值不应相同）")
	}
	if newRefresh.Value == oldRefresh.Value {
		t.Fatal("刷新令牌应被轮换（新旧值不应相同）")
	}
	// 轮换后有效期重新续满
	if newAccess.MaxAge != int(testAccessTTL/time.Second) {
		t.Fatalf("轮换后访问令牌 MaxAge 应为 %d，实际 %d", int(testAccessTTL/time.Second), newAccess.MaxAge)
	}
	if newRefresh.MaxAge != int(testRefreshTTL/time.Second) {
		t.Fatalf("轮换后刷新令牌 MaxAge 应为 %d，实际 %d", int(testRefreshTTL/time.Second), newRefresh.MaxAge)
	}
}

// TestRefreshRejectsAccessToken 验证：拿访问令牌冒充刷新令牌必须被拒绝。
func TestRefreshRejectsAccessToken(t *testing.T) {
	h := newHandlerEnv(t)

	loginRec := postJSON(t, h, "/api/auth/login", `{"username":"alice","password":"pw123456"}`)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("登录应返回 200，实际 %d", loginRec.Code)
	}
	access := findCookie(t, loginRec, "mos_token")

	rec := postWithCookie(t, h, "/api/auth/refresh", &http.Cookie{Name: "mos_refresh", Value: access.Value})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("访问令牌用于刷新应返回 401，实际 %d", rec.Code)
	}
}

// TestRefreshWithoutCookie 验证：没有刷新令牌时刷新接口返回 401。
func TestRefreshWithoutCookie(t *testing.T) {
	h := newHandlerEnv(t)

	rec := postWithCookie(t, h, "/api/auth/refresh")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无刷新令牌应返回 401，实际 %d", rec.Code)
	}
	if got := rec.Body.String(); got != `{"error":"登录已过期"}` {
		t.Fatalf("响应体应为 %q，实际 %q", `{"error":"登录已过期"}`, got)
	}
}

// TestMe 验证：先登录获取有效 token，再以 Bearer 凭证访问 /api/auth/me，
// 应返回 200 且响应体为 {"username":"alice"}。
func TestMe(t *testing.T) {
	h := newHandlerEnv(t)

	// 先登录拿到有效 token
	loginRec := postJSON(t, h, "/api/auth/login", `{"username":"alice","password":"pw123456"}`)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("登录应返回 200，实际 %d", loginRec.Code)
	}
	var login struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(loginRec.Body.Bytes(), &login); err != nil {
		t.Fatalf("解析登录响应: %v", err)
	}

	// 携带 Bearer token 访问 me
	req := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	req.Header.Set("Authorization", "Bearer "+login.Token)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("状态码应为 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != `{"username":"alice"}` {
		t.Fatalf("响应体应为 %q，实际 %q", `{"username":"alice"}`, got)
	}
}
