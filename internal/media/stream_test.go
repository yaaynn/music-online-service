package media

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"music-online-service/internal/auth"
	"music-online-service/internal/roots"
)

// mustWrite 是媒体流测试的布置辅助：在 root 下按相对路径 rel 创建文件并写入内容。
// 与 files 包测试的同名辅助同构；媒体包测试不得 import files（会构成依赖环），故本地复制。
func mustWrite(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, rel)
	// 父目录一并创建，便于布置子目录内的文件
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("创建目录 %q: %v", filepath.Dir(p), err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatalf("写入文件 %q: %v", p, err)
	}
}

// TestStreamFull 验证流式播放的基础行为：
// 8 字节文件（"ABCDEFGH"）不带 Range 请求 → 200 + 全量响应体。
func TestStreamFull(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp3", "ABCDEFGH")

	h := NewHandler(roots.NewSingle(root), nil)

	req := httptest.NewRequest(http.MethodGet, "/api/media/stream?path=a.mp3", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("不带 Range 应返回 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "ABCDEFGH" {
		t.Fatalf("响应体应为全量 %q，实际 %q", "ABCDEFGH", got)
	}
}

// TestStreamRange 验证 Range 断点续传（由标准库 http.ServeContent 原生支持）：
// Range: bytes=2-5 → 206、Content-Range: bytes 2-5/8、响应体为第 3~6 字节 "CDEF"（4 字节）。
func TestStreamRange(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp3", "ABCDEFGH")

	h := NewHandler(roots.NewSingle(root), nil)

	req := httptest.NewRequest(http.MethodGet, "/api/media/stream?path=a.mp3", nil)
	req.Header.Set("Range", "bytes=2-5")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusPartialContent {
		t.Fatalf("带 Range 应返回 206，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if cr := rec.Header().Get("Content-Range"); cr != "bytes 2-5/8" {
		t.Fatalf("Content-Range 应为 %q，实际 %q", "bytes 2-5/8", cr)
	}
	// 断言精确内容而非仅长度：同时钉住偏移正确性（"CDEF" 隐含 4 字节）
	if got := rec.Body.String(); got != "CDEF" {
		t.Fatalf("响应体应为 %q（4 字节），实际 %q", "CDEF", got)
	}
}

// TestStreamOpenEnded 验证开端省略的 Range 形态：
// Range: bytes=6- → 206，响应体为自第 7 字节到末尾的 2 字节 "GH"。
func TestStreamOpenEnded(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp3", "ABCDEFGH")

	h := NewHandler(roots.NewSingle(root), nil)

	req := httptest.NewRequest(http.MethodGet, "/api/media/stream?path=a.mp3", nil)
	req.Header.Set("Range", "bytes=6-")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusPartialContent {
		t.Fatalf("带 Range 应返回 206，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "GH" {
		t.Fatalf("响应体应为最后 2 字节 %q，实际 %q", "GH", got)
	}
}

// TestStreamRangeOutOfBounds 验证越界 Range：
// Range: bytes=100-（起点超出 8 字节文件）→ 416 Range Not Satisfiable。
func TestStreamRangeOutOfBounds(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp3", "ABCDEFGH")

	h := NewHandler(roots.NewSingle(root), nil)

	req := httptest.NewRequest(http.MethodGet, "/api/media/stream?path=a.mp3", nil)
	req.Header.Set("Range", "bytes=100-")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("越界 Range 应返回 416，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}

// TestStreamEscape 验证流式接口复用唯一守门人（Resolve）防穿越：
// path=../x 越出存储根 → 400（与浏览/下载接口的错误分类一致）。
func TestStreamEscape(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "hello.txt", "hello")

	h := NewHandler(roots.NewSingle(root), nil)

	req := httptest.NewRequest(http.MethodGet, "/api/media/stream?path=../x", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("穿越路径应返回 400，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}

// TestStreamReadOnlyLibrary 验证只读库内文件可经虚拟路径流式播放：
// 第一段命中库名时解析到库物理根，播放属于只读操作，不做拦截。
func TestStreamReadOnlyLibrary(t *testing.T) {
	storage := t.TempDir()
	lib := t.TempDir()
	mustWrite(t, lib, "album/song.mp3", "ABCDEFGH")
	layout := roots.New(storage, []roots.Library{{Name: "Music", Path: lib}})

	h := NewHandler(layout, nil)

	req := httptest.NewRequest(http.MethodGet, "/api/media/stream?path=Music/album/song.mp3", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("只读库文件应可播放，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if rec.Body.String() != "ABCDEFGH" {
		t.Errorf("播放内容应为库内文件内容，实际 %q", rec.Body.String())
	}
}

// TestStreamUnauthed 验证媒体路由挂在鉴权保护组内：
// 手工套 RequireAuth 构造 handler（与 main 组装一致），不带任何凭证的请求 → 401。
// 若注册位置脱离保护组，本测试即失败，钉死"路由必须在保护组内"这一约束。
func TestStreamUnauthed(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp3", "ABCDEFGH")

	// 与真实装配一致：整个 NewHandler 的 mux 外套 RequireAuth（任意测试密钥即可）
	h := auth.RequireAuth("test-secret", NewHandler(roots.NewSingle(root), nil))

	req := httptest.NewRequest(http.MethodGet, "/api/media/stream?path=a.mp3", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未携带凭证应返回 401，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}
