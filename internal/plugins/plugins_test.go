package plugins

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// testAudioContent 是测试下载源返回的伪音频内容。
const testAudioContent = "ID3fake-audio-bytes"

// newTestAudioServer 启动一个只响应 /song.mp3 的本地下载源。
func newTestAudioServer(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/song.mp3" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = io.WriteString(w, testAudioContent)
	}))
}

// doRequest 用给定处理器执行一次 GET 请求。
func doRequest(h http.Handler, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// contains 是测试用字符串包含判断。
func contains(s, sub string) bool { return strings.Contains(s, sub) }

// copyFile 把 src 复制到 dst（用于在临时目录组装测试插件）。
func copyFile(t *testing.T, src, dst string) {
	t.Helper()
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatalf("读取 %s: %v", src, err)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		t.Fatalf("创建目录: %v", err)
	}
	if err := os.WriteFile(dst, data, 0o644); err != nil {
		t.Fatalf("写入 %s: %v", dst, err)
	}
}

// buildExampleWasm 用当前 Go 工具链把示例插件编译为 WASI 模块，
// 保证测试验证的是仓库中的插件源码，而不是缓存产物。
func buildExampleWasm(t *testing.T) string {
	t.Helper()
	exampleDir, err := filepath.Abs(filepath.Join("..", "..", "plugins", "example-downloader"))
	if err != nil {
		t.Fatalf("解析示例插件路径: %v", err)
	}
	wasmPath := filepath.Join(t.TempDir(), "plugin.wasm")
	cmd := exec.Command("go", "build", "-trimpath", "-ldflags=-s -w", "-o", wasmPath, ".")
	cmd.Dir = exampleDir
	cmd.Env = append(os.Environ(), "GOOS=wasip1", "GOARCH=wasm", "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("编译示例插件失败: %v\n%s", err, out)
	}
	return wasmPath
}

// newTestManager 在临时目录组装一个只包含示例插件的管理器。
func newTestManager(t *testing.T) (*Manager, string, string, *bool) {
	t.Helper()
	exampleDir, err := filepath.Abs(filepath.Join("..", "..", "plugins", "example-downloader"))
	if err != nil {
		t.Fatalf("解析示例插件路径: %v", err)
	}
	wasmPath := buildExampleWasm(t)

	base := t.TempDir()
	pluginDir := filepath.Join(base, "plugins", "example-downloader")
	copyFile(t, filepath.Join(exampleDir, "plugin.toml"), filepath.Join(pluginDir, "plugin.toml"))
	copyFile(t, wasmPath, filepath.Join(pluginDir, "plugin.wasm"))
	copyFile(t, filepath.Join(exampleDir, "ui", "index.html"), filepath.Join(pluginDir, "ui", "index.html"))

	storageDir := filepath.Join(base, "storage")
	dataDir := filepath.Join(base, "data")
	changed := false

	m, err := NewManager(context.Background(), Options{
		Dir:        filepath.Join(base, "plugins"),
		DataDir:    dataDir,
		StorageDir: storageDir,
		OnChange:   func() { changed = true },
	})
	if err != nil {
		t.Fatalf("创建插件管理器: %v", err)
	}
	t.Cleanup(m.Close)
	return m, storageDir, dataDir, &changed
}

// TestManifestDefaults 验证清单解析与默认值补齐。
func TestManifestDefaults(t *testing.T) {
	dir := t.TempDir()
	content := `
id = "demo"
name = "演示插件"
permissions = ["http"]
allowed_hosts = ["example.com"]
[[actions]]
id = "run"
[[config]]
key = "dir"
label = "目录"
type = "string"
default = "Downloads"
`
	if err := os.WriteFile(filepath.Join(dir, "plugin.toml"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	m, err := loadManifest(dir)
	if err != nil {
		t.Fatalf("解析清单: %v", err)
	}
	if m.Entry != "plugin.wasm" {
		t.Errorf("entry 默认值 = %q, 期望 plugin.wasm", m.Entry)
	}
	if m.TimeoutSeconds != defaultTimeoutSeconds {
		t.Errorf("timeout 默认值 = %d, 期望 %d", m.TimeoutSeconds, defaultTimeoutSeconds)
	}
	if m.MaxDownloadMB != defaultMaxDownloadMB {
		t.Errorf("max_download_mb 默认值 = %d, 期望 %d", m.MaxDownloadMB, defaultMaxDownloadMB)
	}
	if got := m.defaultConfig()["dir"]; got != "Downloads" {
		t.Errorf("配置默认值 = %v, 期望 Downloads", got)
	}
	if m.Actions[0].Name != "run" {
		t.Errorf("动作名称默认值 = %q, 期望 run", m.Actions[0].Name)
	}
}

// TestManifestInvalid 验证常见清单错误会被拒绝。
func TestManifestInvalid(t *testing.T) {
	cases := map[string]string{
		"id 非法": `id = "Bad ID"`,
		"缺少动作": `id = "demo"
name = "演示"`,
		"http 缺少白名单": `id = "demo"
name = "演示"
permissions = ["http"]
[[actions]]
id = "run"`,
		"配置类型不支持": `id = "demo"
name = "演示"
[[actions]]
id = "run"
[[config]]
key = "x"
type = "object"`,
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "plugin.toml"), []byte(content), 0o644); err != nil {
				t.Fatal(err)
			}
			if _, err := loadManifest(dir); err == nil {
				t.Fatalf("期望解析失败，实际成功")
			}
		})
	}
}

// TestRunExampleDownloader 端到端验证：
// 启用插件 → 执行 download → 核心代理下载 → 导入存储 → 通知刷新。
func TestRunExampleDownloader(t *testing.T) {
	if testing.Short() {
		t.Skip("跳过需要编译 WASM 的集成测试")
	}
	m, storageDir, dataDir, changed := newTestManager(t)

	infos := m.List()
	if len(infos) != 1 {
		t.Fatalf("插件数量 = %d, 期望 1", len(infos))
	}
	id := infos[0].ID
	if infos[0].Enabled {
		t.Fatal("示例插件默认不应启用")
	}

	// 未启用时拒绝执行
	if _, err := m.Run(context.Background(), id, "download", nil); !errors.Is(err, ErrDisabled) {
		t.Fatalf("未启用执行错误 = %v, 期望 ErrDisabled", err)
	}

	// 起一个本地下载源
	server := newTestAudioServer(t)
	defer server.Close()

	if err := m.SetEnabled(id, true); err != nil {
		t.Fatalf("启用插件: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	result, err := m.Run(ctx, id, "download", map[string]any{
		"url":      server.URL + "/song.mp3",
		"filename": "song.mp3",
	})
	if err != nil {
		t.Fatalf("执行下载动作: %v", err)
	}
	if len(result) == 0 {
		t.Fatal("动作结果为空")
	}

	// 文件已导入存储根，内容与下载源一致
	got, err := os.ReadFile(filepath.Join(storageDir, "Downloads", "song.mp3"))
	if err != nil {
		t.Fatalf("读取导入文件: %v", err)
	}
	if string(got) != testAudioContent {
		t.Errorf("导入内容 = %q, 期望 %q", got, testAudioContent)
	}
	// 插件数据目录中的临时下载文件已清理
	if _, err := os.Stat(filepath.Join(dataDir, id, "downloads", "song.mp3")); !os.IsNotExist(err) {
		t.Errorf("临时下载文件应已删除, stat err = %v", err)
	}
	if !*changed {
		t.Error("导入成功后应通知音乐库刷新")
	}

	// 日志包含动作开始/完成
	logs, err := m.Logs(id)
	if err != nil || len(logs) == 0 {
		t.Fatalf("读取日志失败: %v, 条数 %d", err, len(logs))
	}
}

// TestUIHandler 验证插件页面只在 ui 目录内提供服务，并阻止路径穿越。
func TestUIHandler(t *testing.T) {
	if testing.Short() {
		t.Skip("跳过需要编译 WASM 的集成测试")
	}
	m, _, _, _ := newTestManager(t)
	handler := m.UIHandler()

	// 目录路径回退入口 HTML
	rec := doRequest(handler, "/plugin-ui/example-downloader/")
	if rec.Code != 200 || !contains(rec.Body.String(), "示例下载器") {
		t.Fatalf("入口页面状态码 = %d, body 长度 = %d", rec.Code, rec.Body.Len())
	}

	// 穿越到插件目录之外（go.mod / plugin.toml）必须 404
	for _, path := range []string{
		"/plugin-ui/example-downloader/../plugin.toml",
		"/plugin-ui/example-downloader/%2e%2e/plugin.toml",
		"/plugin-ui/unknown/",
	} {
		if rec := doRequest(handler, path); rec.Code != 404 {
			t.Errorf("%s 状态码 = %d, 期望 404", path, rec.Code)
		}
	}
}
