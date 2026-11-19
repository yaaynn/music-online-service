// HTTP 层测试：扫描接口输出 NDJSON 进度与结果、移动接口校验哈希格式并触发变更通知。
package dedupe

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"music-online-service/internal/roots"
)

// TestHandlerScanStreamsProgressAndResult 校验扫描响应是 NDJSON，且以 done 事件给出重复组。
func TestHandlerScanStreamsProgressAndResult(t *testing.T) {
	storage := t.TempDir()
	writeFile(t, storage, "a.mp3", "dup")
	writeFile(t, storage, "b.mp3", "dup")
	h := NewHandler(roots.NewSingle(storage), nil)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/tools/dedupe/scan", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("扫描状态码 = %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/x-ndjson; charset=utf-8" {
		t.Fatalf("Content-Type = %q", ct)
	}

	var done *scanEvent
	scanner := bufio.NewScanner(bytes.NewReader(rec.Body.Bytes()))
	for scanner.Scan() {
		var ev scanEvent
		if err := json.Unmarshal(scanner.Bytes(), &ev); err != nil {
			t.Fatalf("解析事件失败: %v", err)
		}
		if ev.Type == "done" {
			done = &ev
		}
	}
	if done == nil || done.Result == nil {
		t.Fatalf("未收到 done 事件")
	}
	if len(done.Result.Groups) != 1 || len(done.Result.Groups[0].Files) != 2 {
		t.Fatalf("重复组不正确: %+v", done.Result.Groups)
	}
}

// TestHandlerMoveExecutesAndNotifies 校验成功移动后返回结果并回调 notifier。
func TestHandlerMoveExecutesAndNotifies(t *testing.T) {
	storage := t.TempDir()
	keepAbs := writeFile(t, storage, "a/keep.mp3", "dup")
	moveAbs := writeFile(t, storage, "a/move.mp3", "dup")
	hash, err := hashFile(context.Background(), moveAbs)
	if err != nil {
		t.Fatalf("计算哈希失败: %v", err)
	}
	h := NewHandler(roots.NewSingle(storage), nil)
	var notified []string
	h.SetMoveNotifier(func(paths []string) { notified = paths })

	body, _ := json.Marshal(MoveRequest{
		BackupDir: ".dedupe-backup/t1",
		Items:     []MoveItem{{Path: "a/move.mp3", Hash: hash, KeepPath: "a/keep.mp3"}},
	})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/tools/dedupe/move", bytes.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("移动状态码 = %d, body=%s", rec.Code, rec.Body.String())
	}
	var result MoveResult
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatalf("解析移动结果失败: %v", err)
	}
	if result.OkCount != 1 {
		t.Fatalf("期望成功 1 项: %+v", result)
	}
	// 被移动文件已离开原路径，保留文件仍在
	if _, statErr := os.Stat(moveAbs); !os.IsNotExist(statErr) {
		t.Fatalf("待移动文件应已不存在")
	}
	if _, statErr := os.Stat(keepAbs); statErr != nil {
		t.Fatalf("保留文件不应被移动: %v", statErr)
	}
	if len(notified) != 1 || notified[0] != "a/move.mp3" {
		t.Fatalf("notifier 未收到移动路径: %v", notified)
	}
}

// TestHandlerMoveRejectsBadHashFormat 校验非 64 位哈希在进入移动逻辑前即被拒绝。
func TestHandlerMoveRejectsBadHashFormat(t *testing.T) {
	storage := t.TempDir()
	h := NewHandler(roots.NewSingle(storage), nil)
	body := []byte(`{"backupDir":".dedupe-backup/t","items":[{"path":"a.mp3","hash":"short","keepPath":"b.mp3"}]}`)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/tools/dedupe/move", bytes.NewReader(body)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非法哈希应返回 400，实际 %d", rec.Code)
	}
}
