// 运行时设置测试：默认值、持久化与损坏文件的错误处理，以及 HTTP 读写。
package settings

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestOpenDefaults 验证首次启动创建默认设置：离线关闭、自动加载歌词开启。
func TestOpenDefaults(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	store, err := Open(path)
	if err != nil {
		t.Fatalf("创建设置失败: %v", err)
	}
	got := store.Get()
	if got.OfflineMode {
		t.Fatalf("离线模式默认应为关闭")
	}
	if !got.AutoLoadLyrics {
		t.Fatalf("自动加载歌词默认应为开启")
	}
	// 默认文件应已落盘，便于用户直接查看
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("默认设置文件未创建: %v", err)
	}
}

// TestUpdatePersists 验证修改后重新打开仍是新值。
func TestUpdatePersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	store, err := Open(path)
	if err != nil {
		t.Fatalf("创建设置失败: %v", err)
	}
	if err := store.Update(Settings{OfflineMode: true, AutoLoadLyrics: false}); err != nil {
		t.Fatalf("保存设置失败: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("重新读取设置失败: %v", err)
	}
	got := reopened.Get()
	if !got.OfflineMode || got.AutoLoadLyrics {
		t.Fatalf("设置未持久化: %+v", got)
	}
}

// TestOpenCorruptFile 验证损坏文件直接报错，不静默覆盖。
func TestOpenCorruptFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte("{not json"), 0o644); err != nil {
		t.Fatalf("写入损坏文件失败: %v", err)
	}
	if _, err := Open(path); err == nil {
		t.Fatalf("损坏的设置文件应返回错误")
	}
}

// TestHandlerReadWrite 验证 GET/PUT 接口返回并保存最新设置。
func TestHandlerReadWrite(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatalf("创建设置失败: %v", err)
	}
	handler := NewHandler(store)

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/settings", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET 应返回 200，实际 %d", rec.Code)
	}
	var initial Settings
	if err := json.Unmarshal(rec.Body.Bytes(), &initial); err != nil {
		t.Fatalf("解析 GET 响应失败: %v", err)
	}
	if !initial.AutoLoadLyrics {
		t.Fatalf("默认应开启自动加载歌词")
	}

	body := strings.NewReader(`{"offlineMode":true,"autoLoadLyrics":false}`)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/settings", body))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT 应返回 200，实际 %d", rec.Code)
	}
	got := store.Get()
	if !got.OfflineMode || got.AutoLoadLyrics {
		t.Fatalf("PUT 未保存设置: %+v", got)
	}
}
