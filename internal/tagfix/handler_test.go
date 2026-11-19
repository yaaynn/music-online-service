// Web 接口测试：覆盖扫描响应、输出副本写入、只读库原地写拦截与目录重叠校验。
package tagfix

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"music-online-service/internal/roots"
)

// newTestHandler 构造「存储根 + 一个只读库」布局下的处理器，返回存储根与只读库根。
func newTestHandler(t *testing.T) (*Handler, string, string) {
	t.Helper()
	storage := t.TempDir()
	libRoot := t.TempDir()
	layout := roots.New(storage, []roots.Library{{Name: "影音", Path: libRoot}})
	return NewHandler(layout), storage, libRoot
}

// doScan 调用扫描接口并解析响应。
func doScan(t *testing.T, h *Handler, rel string) (*httptest.ResponseRecorder, scanResponse) {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/tools/tagfix/scan?path="+url.QueryEscape(rel), nil)
	h.ServeHTTP(rec, req)
	var resp scanResponse
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("解析扫描响应失败: %v", err)
		}
	}
	return rec, resp
}

// doApply 调用执行接口（body 为 JSON 字符串）。
func doApply(t *testing.T, h *Handler, body string) (*httptest.ResponseRecorder, applyResponse) {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/tools/tagfix/apply", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(rec, req)
	var resp applyResponse
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("解析执行响应失败: %v", err)
		}
	}
	return rec, resp
}

// TestHandlerScanReadOnlyLibrary 验证只读库的扫描结果标记 readOnly，且汇总正确。
func TestHandlerScanReadOnlyLibrary(t *testing.T) {
	h, _, libRoot := newTestHandler(t)
	sub := filepath.Join(libRoot, "老唱片")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, sub, "song.mp3",
		buildTestMP3(3, 0x00, gbk(t, "爱的供养"), gbk(t, "杨幂"), gbk(t, "未知专辑")))

	rec, resp := doScan(t, h, "影音/老唱片")
	if rec.Code != http.StatusOK {
		t.Fatalf("扫描状态码 = %d（%s）", rec.Code, rec.Body.String())
	}
	if !resp.ReadOnly {
		t.Fatal("只读库内的扫描结果应标记 readOnly")
	}
	if resp.Summary.FilesScanned != 1 || resp.Summary.AutoFields != 3 {
		t.Fatalf("汇总不符: %+v", resp.Summary)
	}
	if len(resp.Files) != 1 || resp.Files[0].Path != "影音/老唱片/song.mp3" {
		t.Fatalf("文件路径应使用虚拟路径: %+v", resp.Files)
	}
}

// TestHandlerApplyOutMode 验证输出副本模式：源文件不变，副本写入可写存储区。
func TestHandlerApplyOutMode(t *testing.T) {
	h, storage, libRoot := newTestHandler(t)
	sub := filepath.Join(libRoot, "老唱片")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	orig := buildTestMP3(3, 0x00, gbk(t, "爱的供养"), gbk(t, "杨幂"), gbk(t, "未知专辑"))
	src := writeTestFile(t, sub, "song.mp3", orig)

	body := `{"path":"影音/老唱片","mode":"out","outDir":"修复输出"}`
	rec, resp := doApply(t, h, body)
	if rec.Code != http.StatusOK {
		t.Fatalf("执行状态码 = %d（%s）", rec.Code, rec.Body.String())
	}
	if resp.Result.Fixed != 1 || resp.Result.Failed != 0 {
		t.Fatalf("写入统计不符: %+v", resp.Result)
	}

	// 源文件必须保持原样
	after, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(after, orig) {
		t.Fatal("输出副本模式不应修改源文件")
	}

	// 副本按「输出目录 + 扫描根内相对路径」落位
	outPath := filepath.Join(storage, "修复输出", "song.mp3")
	gotTitle, gotArtist, gotAlbum := readTags(t, outPath)
	if gotTitle != "爱的供养" || gotArtist != "杨幂" || gotAlbum != "未知专辑" {
		t.Fatalf("副本标签不符: title=%q artist=%q album=%q", gotTitle, gotArtist, gotAlbum)
	}
}

// TestHandlerAllowsInPlaceOnReadOnlyLibrary 验证只读库内的文件可以原地写入：
// 只读库仅限制上传，标签写回照常执行（备份目录仍为强制要求）。
func TestHandlerAllowsInPlaceOnReadOnlyLibrary(t *testing.T) {
	h, storage, libRoot := newTestHandler(t)
	src := writeTestFile(t, libRoot, "song.mp3",
		buildTestMP3(3, 0x00, gbk(t, "爱的供养"), gbk(t, "杨幂"), gbk(t, "未知专辑")))

	body := `{"path":"影音","mode":"in-place","backupDir":"标签备份"}`
	rec, resp := doApply(t, h, body)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 = %d，期望 200（%s）", rec.Code, rec.Body.String())
	}
	if resp.Result.Fixed != 1 || resp.Result.Failed != 0 {
		t.Fatalf("写入统计不符: %+v", resp.Result)
	}

	// 库内源文件的标签被改写
	title, artist, album := readTags(t, src)
	if title != "爱的供养" || artist != "杨幂" || album != "未知专辑" {
		t.Fatalf("库内文件标签不符: %q/%q/%q", title, artist, album)
	}
	// 备份落到存储根的指定目录
	if _, err := os.Stat(filepath.Join(storage, "标签备份", "song.mp3")); err != nil {
		t.Fatalf("备份文件缺失: %v", err)
	}
}

// TestHandlerRejectsOverlappingOutput 验证输出目录不能位于扫描目录内（同理备份目录）。
func TestHandlerRejectsOverlappingOutput(t *testing.T) {
	h, _, libRoot := newTestHandler(t)
	writeTestFile(t, libRoot, "song.mp3",
		buildTestMP3(3, 0x00, gbk(t, "爱的供养"), gbk(t, "杨幂"), gbk(t, "未知专辑")))

	body := `{"path":"影音","mode":"out","outDir":"影音/fixed"}`
	rec, _ := doApply(t, h, body)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("状态码 = %d，期望 400（%s）", rec.Code, rec.Body.String())
	}
}
