// Package web 的静态托管测试：
// 验证 embed 产物按文件名精确服务、哈希资源缺失时返回 404、
// 未命中 SPA 路由时回退 index.html，以及入口与静态资源的缓存策略。
// 期望内容直接读取磁盘上的 dist/index.html，保证测试断言的是真实前端产物本身。
package web

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// loadIndex 读取 dist/index.html 的磁盘内容作为期望响应体；
// 读取失败直接 Fatal（占位页是包内资产，缺失说明仓库状态异常）。
func loadIndex(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("dist", "index.html"))
	if err != nil {
		t.Fatalf("读取 dist/index.html: %v", err)
	}
	return string(data)
}

// doStatic 以 GET 请求 path 驱动 Handler，返回 recorder 供断言。
func doStatic(t *testing.T, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	Handler().ServeHTTP(rec, req)
	return rec
}

// TestStaticFile：GET /index.html 应 200 且响应体与占位页内容逐字节一致。
func TestStaticFile(t *testing.T) {
	want := loadIndex(t)
	rec := doStatic(t, "/index.html")

	if rec.Code != http.StatusOK {
		t.Fatalf("GET /index.html 状态码 = %d, 期望 %d", rec.Code, http.StatusOK)
	}
	if got := rec.Body.String(); got != want {
		t.Errorf("GET /index.html 响应体与占位页不一致\n got: %q\nwant: %q", got, want)
	}
}

// TestSPAFallback：GET /some/route 未命中任何静态文件，
// 应 200 且回退返回与 index.html 相同的内容（SPA 客户端路由依赖此行为）。
func TestSPAFallback(t *testing.T) {
	want := loadIndex(t)
	rec := doStatic(t, "/some/route")

	if rec.Code != http.StatusOK {
		t.Fatalf("GET /some/route 状态码 = %d, 期望 %d", rec.Code, http.StatusOK)
	}
	if got := rec.Body.String(); got != want {
		t.Errorf("GET /some/route 回退响应体与 index.html 不一致\n got: %q\nwant: %q", got, want)
	}
}

// TestMissingAssetNotFound：assets/ 下缺失的哈希资源必须 404，
// 不能回退 index.html，否则浏览器会把 HTML 当作 JS 执行导致白屏。
func TestMissingAssetNotFound(t *testing.T) {
	for _, path := range []string{
		"/assets/index-old-hash.js",
		"/assets",
		"/assets/",
	} {
		rec := doStatic(t, path)
		if rec.Code != http.StatusNotFound {
			t.Errorf("GET %s 状态码 = %d, 期望 404", path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); strings.Contains(ct, "text/html") {
			t.Errorf("GET %s Content-Type = %q, 不应回退为 HTML", path, ct)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("GET %s Cache-Control = %q, 期望 no-store", path, rec.Header().Get("Cache-Control"))
		}
	}
}

// TestIndexCacheControl：入口与 SPA 回退响应都必须要求协商缓存，
// 保证服务升级后浏览器能拿到新的资源引用。
func TestIndexCacheControl(t *testing.T) {
	for _, path := range []string{"/", "/index.html", "/some/route"} {
		rec := doStatic(t, path)
		if rec.Code != http.StatusOK {
			t.Errorf("GET %s 状态码 = %d, 期望 200", path, rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
			t.Errorf("GET %s Cache-Control = %q, 期望 no-cache", path, got)
		}
	}
}

// TestCacheControlFor：验证不同静态文件的缓存策略选择。
func TestCacheControlFor(t *testing.T) {
	cases := map[string]string{
		"assets/index-abc123.js":  "public, max-age=31536000, immutable",
		"assets/index-abc123.css": "public, max-age=31536000, immutable",
		"index.html":              "no-cache",
		"logo.svg":                "no-cache",
	}
	for name, want := range cases {
		if got := cacheControlFor(name); got != want {
			t.Errorf("cacheControlFor(%q) = %q, 期望 %q", name, got, want)
		}
	}
}
