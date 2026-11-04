package files

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"music-online-service/internal/auth"
	"music-online-service/internal/roots"
)

// TestDownloadBytes 验证下载接口的基础行为：
// 写入内容 "hello" 的文件 → GET 后响应体为 "hello"，
// 且 Content-Disposition 含 "attachment"（按附件下载而非内联展示）。
func TestDownloadBytes(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "music/hello.txt", "hello")

	// 仅测下载（只读），mutator 传 nil 即可
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, nil)

	req := httptest.NewRequest(http.MethodGet, "/api/files/download?path=music/hello.txt", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("下载应返回 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "hello" {
		t.Fatalf("响应体应为 %q，实际 %q", "hello", got)
	}
	if cd := rec.Header().Get("Content-Disposition"); !strings.Contains(cd, "attachment") {
		t.Errorf("Content-Disposition 应含 attachment，实际 %q", cd)
	}
}

// TestDownloadChineseName 验证 RFC 5987 形态的附件文件名：
// 文件名 "歌 曲.mp3"（含中文与空格）→ 响应头含 "filename*=UTF-8”"，
// 且其携带的文件名是 url.PathEscape 编码后的 URL 编码值：
// RFC 5987 的 ext-value 只认 pct-encoded，"+" 在其中是普通字符而非空格，
// 因此空格必须编码为 %20（PathEscape），浏览器才能还原出原文件名中的空格。
func TestDownloadChineseName(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "歌 曲.mp3", "song")

	h := NewHandler(roots.NewSingle(root), nilLookup, nil, nil)

	// 查询串中的中文与空格需按 URL 编码传递，服务端 Query().Get 会解码回原名
	req := httptest.NewRequest(http.MethodGet, "/api/files/download?path="+url.QueryEscape("歌 曲.mp3"), nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("下载应返回 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	cd := rec.Header().Get("Content-Disposition")
	// 断言一：头中含 RFC 5987 的参数名与字符集前缀
	if !strings.Contains(cd, "filename*=UTF-8''") {
		t.Errorf("Content-Disposition 应含 filename*=UTF-8''，实际 %q", cd)
	}
	// 断言二：文件名以 pct-encoded 形态出现，空格必须是 %20 而非 "+"。
	// 此处钉死字面量期望值（url.PathEscape("歌 曲.mp3") 的输出），
	// 避免测试与实现共用同一编码函数而互相印证失去意义。
	if want := "filename*=UTF-8''%E6%AD%8C%20%E6%9B%B2.mp3"; !strings.Contains(cd, want) {
		t.Errorf("Content-Disposition 应含 RFC 5987 编码的文件名 %q，实际 %q", want, cd)
	}
}

// TestDownloadEscape 验证下载接口复用唯一守门人 Resolve 防穿越：
// path=../x 越出根目录 → 400（与浏览接口的错误分类一致）。
func TestDownloadEscape(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "hello.txt", "hello")

	h := NewHandler(roots.NewSingle(root), nilLookup, nil, nil)

	req := httptest.NewRequest(http.MethodGet, "/api/files/download?path=../x", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("穿越路径应返回 400，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}

// TestDownloadUnauthed 验证下载路由挂在鉴权保护组内：
// 手工套 RequireAuth 构造 handler，不带任何凭证的请求 → 401。
// 若注册位置脱离保护组，本测试即失败，钉死"路由必须在保护组内"这一约束。
func TestDownloadUnauthed(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "hello.txt", "hello")

	// 与真实装配一致：整个 NewHandler 的 mux 外套 RequireAuth（任意测试密钥即可）
	h := auth.RequireAuth("test-secret", NewHandler(roots.NewSingle(root), nilLookup, nil, nil))

	req := httptest.NewRequest(http.MethodGet, "/api/files/download?path=hello.txt", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未携带凭证应返回 401，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}
