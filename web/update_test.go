// Package web 的热更新下发测试：
// 用内存文件系统驱动清单生成与文件服务，避免测试依赖真实前端构建产物；
// 覆盖清单字段、哈希正确性、元信息缺失时的降级、路径穿越与方法限制。
package web

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"
)

// testMeta 是测试用的构建元信息，内容与前端构建产物同名文件一致
var testMeta = UpdateMeta{Schema: 1, Version: "9.9.9", Compat: "1.1.1", BuiltAt: "2026-01-01T00:00:00.000Z"}

// newTestFS 构造一份最小可用的前端产物：入口页、哈希资源与固定名资源。
func newTestFS(t *testing.T) fstest.MapFS {
	t.Helper()
	meta, err := json.Marshal(testMeta)
	if err != nil {
		t.Fatalf("序列化测试元信息: %v", err)
	}
	return fstest.MapFS{
		updateMetaFile:            {Data: meta},
		"index.html":              {Data: []byte(`<div id="root"></div>`)},
		"assets/index-abc123.js":  {Data: []byte("console.log('hi')")},
		"assets/index-abc123.css": {Data: []byte("body{margin:0}")},
		"logo.svg":                {Data: []byte("<svg></svg>")},
	}
}

// sha256Hex 返回内容的 SHA-256 十六进制摘要，作为期望值。
func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// doUpdate 以 GET 请求驱动热更新处理器，返回 recorder 供断言。
func doUpdate(t *testing.T, handler http.Handler, method, target string, header map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, nil)
	for key, value := range header {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

// TestBuildUpdateManifest：清单应带上元信息字段，逐个文件给出大小与摘要，
// 且不包含元信息文件自身（它是清单的来源）。
func TestBuildUpdateManifest(t *testing.T) {
	fsys := newTestFS(t)
	manifest, files, err := buildUpdateManifest(fsys)
	if err != nil {
		t.Fatalf("生成清单失败: %v", err)
	}

	if manifest.Version != testMeta.Version || manifest.Compat != testMeta.Compat || manifest.Schema != testMeta.Schema {
		t.Errorf("清单元信息 = %+v, 期望 version=%s compat=%s schema=%d",
			manifest, testMeta.Version, testMeta.Compat, testMeta.Schema)
	}
	if len(manifest.Files) != 4 {
		t.Fatalf("清单文件数 = %d, 期望 4", len(manifest.Files))
	}
	if _, exists := files[updateMetaFile]; exists {
		t.Errorf("清单不应包含 %s", updateMetaFile)
	}

	// 逐个核对：大小与摘要必须与实际内容一致，路径可反查到索引
	for _, item := range manifest.Files {
		data, readErr := fsys.ReadFile(item.Path)
		if readErr != nil {
			t.Fatalf("读取 %s: %v", item.Path, readErr)
		}
		if item.Size != int64(len(data)) {
			t.Errorf("%s 大小 = %d, 期望 %d", item.Path, item.Size, len(data))
		}
		if item.SHA256 != sha256Hex(data) {
			t.Errorf("%s 摘要 = %s, 期望 %s", item.Path, item.SHA256, sha256Hex(data))
		}
		if files[item.Path].SHA256 != item.SHA256 {
			t.Errorf("%s 索引条目与清单不一致", item.Path)
		}
	}
}

// TestBuildUpdateManifestMissingMeta：缺少元信息（占位页/半成品构建）必须报错，
// 避免把不可用的界面下发给客户端。
func TestBuildUpdateManifestMissingMeta(t *testing.T) {
	fsys := fstest.MapFS{"index.html": {Data: []byte("placeholder")}}
	if _, _, err := buildUpdateManifest(fsys); err == nil {
		t.Fatal("缺少元信息时生成清单应报错")
	}
}

// TestUpdateManifestEndpoint：GET manifest.json 返回可解析的 JSON 且不缓存。
func TestUpdateManifestEndpoint(t *testing.T) {
	handler := NewUpdateHandler(newTestFS(t))
	rec := doUpdate(t, handler, http.MethodGet, "/client-update/manifest.json", nil)

	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 = %d, 期望 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json; charset=utf-8" {
		t.Errorf("Content-Type = %q", ct)
	}
	// 版本变化必须立刻可见，清单不能被缓存
	if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, 期望 no-cache", cc)
	}
	var manifest UpdateManifest
	if err := json.Unmarshal(rec.Body.Bytes(), &manifest); err != nil {
		t.Fatalf("解析清单响应: %v", err)
	}
	if manifest.Version != testMeta.Version {
		t.Errorf("清单版本 = %q, 期望 %q", manifest.Version, testMeta.Version)
	}
}

// TestUpdateFileEndpoint：清单内的文件按内容返回，ETag 为摘要，命中条件请求返回 304。
func TestUpdateFileEndpoint(t *testing.T) {
	fsys := newTestFS(t)
	handler := NewUpdateHandler(fsys)
	target := "/client-update/assets/index-abc123.js"
	want, err := fsys.ReadFile("assets/index-abc123.js")
	if err != nil {
		t.Fatalf("读取期望内容: %v", err)
	}

	rec := doUpdate(t, handler, http.MethodGet, target, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 = %d, 期望 200", rec.Code)
	}
	if got := rec.Body.String(); got != string(want) {
		t.Errorf("响应体 = %q, 期望 %q", got, string(want))
	}
	etag := rec.Header().Get("ETag")
	if etag != `"`+sha256Hex(want)+`"` {
		t.Errorf("ETag = %q, 期望内容摘要", etag)
	}

	// 带上 ETag 再次请求应命中协商缓存
	recNotModified := doUpdate(t, handler, http.MethodGet, target, map[string]string{"If-None-Match": etag})
	if recNotModified.Code != http.StatusNotModified {
		t.Errorf("条件请求状态码 = %d, 期望 304", recNotModified.Code)
	}
}

// TestUpdateRejectsUnlistedPaths：清单之外的文件、路径穿越与超出前缀的请求一律 404。
func TestUpdateRejectsUnlistedPaths(t *testing.T) {
	handler := NewUpdateHandler(newTestFS(t))
	for _, target := range []string{
		"/client-update/hot-update.json",       // 元信息不在清单内
		"/client-update/missing.js",            // 清单内不存在
		"/client-update/../cmd/server/main.go", // 穿越到仓库文件
		"/client-update/",                      // 前缀本身不是文件
		"/other/index.html",                    // 前缀之外的路径
	} {
		rec := doUpdate(t, handler, http.MethodGet, target, nil)
		if rec.Code != http.StatusNotFound {
			t.Errorf("GET %s 状态码 = %d, 期望 404", target, rec.Code)
		}
	}
}

// TestUpdateMethodNotAllowed：非 GET/HEAD 必须 405 并声明允许的方法。
func TestUpdateMethodNotAllowed(t *testing.T) {
	handler := NewUpdateHandler(newTestFS(t))
	rec := doUpdate(t, handler, http.MethodPost, "/client-update/manifest.json", nil)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("状态码 = %d, 期望 405", rec.Code)
	}
	if allow := rec.Header().Get("Allow"); allow != "GET, HEAD" {
		t.Errorf("Allow = %q, 期望 GET, HEAD", allow)
	}
}
