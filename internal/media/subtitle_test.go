package media

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/text/encoding/simplifiedchinese"

	"music-online-service/internal/roots"
)

// ---------- SRT/VTT 转换单元测试 ----------

// TestConvertSRTToVTT 覆盖基本转换规则：序号行删除、时间戳逗号改点号、
// 多行正文保留、箭头后的 X1/Y1 定位参数丢弃。
func TestConvertSRTToVTT(t *testing.T) {
	in := "1\n00:00:01,000 --> 00:00:03,500\n第一行\n\n" +
		"2\n00:00:05,000 --> 00:00:07,000\n第二行\n第三行\n\n" +
		"3\n00:01:00.250 --> 00:01:02.750 X1:10 X2:100\n末尾\n"

	out, ok := convertSRT(in)
	if !ok {
		t.Fatal("含有效 cue 的 SRT 应转换成功")
	}
	got := string(out)

	if !strings.HasPrefix(got, "WEBVTT\n\n") {
		t.Fatalf("输出必须以 WEBVTT 头开始，实际: %q", got)
	}
	// 必须保留的规范化时间轴与正文
	for _, want := range []string{
		"00:00:01.000 --> 00:00:03.500",
		"00:00:05.000 --> 00:00:07.000",
		"第二行\n第三行",
		"00:01:00.250 --> 00:01:02.750",
		"末尾",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("转换结果应包含 %q，实际:\n%s", want, got)
		}
	}
	// 必须丢弃的内容：序号行、逗号时间戳、定位参数
	for _, unwant := range []string{"1\n00:00", "2\n00:00", "3\n00:01", ",", "X1:10"} {
		if strings.Contains(got, unwant) {
			t.Fatalf("转换结果不应包含 %q，实际:\n%s", unwant, got)
		}
	}
}

// TestConvertSRTWithoutCues 验证没有有效 cue 的文本一律按无字幕处理：
// 空文本、只有序号行、纯文本都不应产生可播放字幕。
func TestConvertSRTWithoutCues(t *testing.T) {
	for _, in := range []string{"", "1\n\n2\n\n", "纯文本没有时间轴"} {
		if _, ok := convertSRT(in); ok {
			t.Fatalf("无有效 cue 的文本不应转换成功: %q", in)
		}
	}
}

// TestNormalizeVTT 验证 .vtt 规整：已有 WEBVTT 头保持不变，
// 缺头时补齐，BOM 去掉，且无时间轴时按无效字幕处理。
func TestNormalizeVTT(t *testing.T) {
	withHeader := "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nA\n"
	out, ok := normalizeVTT(withHeader)
	if !ok {
		t.Fatal("含时间轴的 vtt 应有效")
	}
	if got := string(out); got != "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nA\n" {
		t.Fatalf("已含 WEBVTT 头的内容不应被改动，实际: %q", got)
	}

	out, ok = normalizeVTT("\uFEFF00:00:01.000 --> 00:00:02.000\nA\n")
	if !ok {
		t.Fatal("缺头但有时间轴的 vtt 应补头后有效")
	}
	if got := string(out); !strings.HasPrefix(got, "WEBVTT\n\n") || !strings.Contains(got, "\nA\n") {
		t.Fatalf("缺头 vtt 应补 WEBVTT 头并保留正文，实际: %q", got)
	}

	if _, ok := normalizeVTT("WEBVTT\n\n只有说明没有时间轴\n"); ok {
		t.Fatal("无时间轴的 vtt 不应视为有效字幕")
	}
}

// TestDecodeTextBytes 覆盖歌词/字幕共享解码：UTF-8 BOM、UTF-16 LE、GBK 与普通 UTF-8。
func TestDecodeTextBytes(t *testing.T) {
	const want = "中文字幕"

	utf8BOM := append([]byte{0xEF, 0xBB, 0xBF}, []byte(want)...)
	if got := decodeTextBytes(utf8BOM); got != want {
		t.Fatalf("UTF-8 BOM 解码错误：want %q got %q", want, got)
	}

	if got := decodeTextBytes(utf16LEBytes(want)); got != want {
		t.Fatalf("UTF-16 LE 解码错误：want %q got %q", want, got)
	}

	gbk, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(want))
	if err != nil {
		t.Fatalf("构造 GBK 测试数据失败: %v", err)
	}
	if got := decodeTextBytes(gbk); got != want {
		t.Fatalf("GBK 解码错误：want %q got %q", want, got)
	}

	if got := decodeTextBytes([]byte("plain ascii")); got != "plain ascii" {
		t.Fatalf("普通 UTF-8 解码错误：%q", got)
	}
}

// ---------- 字幕文件查找与接口测试 ----------

// requestSubtitle 按相对路径请求字幕接口，返回响应记录器（不经过鉴权中间件）。
func requestSubtitle(root, rel string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/api/media/subtitle?path="+url.QueryEscape(rel), nil)
	rec := httptest.NewRecorder()
	NewHandler(roots.NewSingle(root), nil).ServeHTTP(rec, req)
	return rec
}

// TestFindSubtitleFilePriorityAndCase 验证 .vtt 优先，且文件基名/扩展名比较大小写不敏感。
func TestFindSubtitleFilePriorityAndCase(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "movies/Video.MP4", "video")
	mustWrite(t, root, "movies/video.srt", "srt")
	mustWrite(t, root, "movies/VIDEO.VTT", "vtt")

	got, ok := findSubtitleFile(filepath.Join(root, "movies/Video.MP4"))
	if !ok {
		t.Fatal("应找到同名 .vtt 字幕")
	}
	if base := filepath.Base(got); base != "VIDEO.VTT" {
		t.Fatalf(".vtt 应优先于 .srt，实际命中 %q", base)
	}
}

// TestSubtitleHandlerSRT 验证接口返回转换后的 WebVTT 与正确响应头。
func TestSubtitleHandlerSRT(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "movies/a.mp4", "video")
	mustWrite(t, root, "movies/a.srt", "1\n00:00:01,000 --> 00:00:02,000\n第一句\n")

	rec := requestSubtitle(root, "movies/a.mp4")
	if rec.Code != http.StatusOK {
		t.Fatalf("有字幕应返回 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "text/vtt; charset=utf-8" {
		t.Fatalf("Content-Type 应为 text/vtt，实际 %q", ct)
	}
	body := rec.Body.String()
	if !strings.HasPrefix(body, "WEBVTT\n\n") || !strings.Contains(body, "00:00:01.000 --> 00:00:02.000") {
		t.Fatalf("响应体不是预期 WebVTT: %s", body)
	}
}

// TestSubtitleHandlerPrefersVTT 验证同名 .vtt 与 .srt 同时存在时接口优先返回 .vtt。
func TestSubtitleHandlerPrefersVTT(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp4", "video")
	mustWrite(t, root, "a.srt", "1\n00:00:01,000 --> 00:00:02,000\nSRT字幕\n")
	mustWrite(t, root, "a.vtt", "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nVTT字幕\n")

	rec := requestSubtitle(root, "a.mp4")
	if rec.Code != http.StatusOK {
		t.Fatalf("有 vtt 应返回 200，实际 %d", rec.Code)
	}
	if body := rec.Body.String(); !strings.Contains(body, "VTT字幕") || strings.Contains(body, "SRT字幕") {
		t.Fatalf("应优先返回 .vtt 内容，实际: %s", body)
	}
}

// TestSubtitleHandlerGBK 验证 GBK 编码的 SRT 能被正确解码并转换。
func TestSubtitleHandlerGBK(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp4", "video")
	gbk, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("1\n00:00:01,000 --> 00:00:02,000\n中文字幕\n"))
	if err != nil {
		t.Fatalf("构造 GBK 字幕失败: %v", err)
	}
	writeFileBytes(t, root, "a.srt", gbk)

	rec := requestSubtitle(root, "a.mp4")
	if rec.Code != http.StatusOK {
		t.Fatalf("GBK 字幕应返回 200，实际 %d", rec.Code)
	}
	if body := rec.Body.String(); !strings.Contains(body, "中文字幕") {
		t.Fatalf("GBK 字幕未正确解码: %s", body)
	}
}

// TestSubtitleHandlerNotFound 验证无字幕或字幕无有效 cue 时统一返回 404。
func TestSubtitleHandlerNotFound(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "no-sub.mp4", "video")
	mustWrite(t, root, "bad.mp4", "video")
	mustWrite(t, root, "bad.srt", "1\n\n2\n\n")

	if rec := requestSubtitle(root, "no-sub.mp4"); rec.Code != http.StatusNotFound {
		t.Fatalf("无字幕应返回 404，实际 %d", rec.Code)
	}
	if rec := requestSubtitle(root, "bad.mp4"); rec.Code != http.StatusNotFound {
		t.Fatalf("无有效 cue 应返回 404，实际 %d", rec.Code)
	}
}

// TestSubtitleHandlerBadRequests 验证路径穿越/目录 → 400，主文件不存在 → 404。
func TestSubtitleHandlerBadRequests(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "movies/a.mp4", "video")

	if rec := requestSubtitle(root, "../escape.mp4"); rec.Code != http.StatusBadRequest {
		t.Fatalf("路径穿越应返回 400，实际 %d", rec.Code)
	}
	if rec := requestSubtitle(root, "movies"); rec.Code != http.StatusBadRequest {
		t.Fatalf("目录应返回 400，实际 %d", rec.Code)
	}
	if rec := requestSubtitle(root, "movies/missing.mp4"); rec.Code != http.StatusNotFound {
		t.Fatalf("主文件不存在应返回 404，实际 %d", rec.Code)
	}
}

// TestSubtitleHandlerHead 验证 HEAD 探测（前端 probeSubtitle 使用）能拿到 200 与正确类型。
func TestSubtitleHandlerHead(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "a.mp4", "video")
	mustWrite(t, root, "a.srt", "1\n00:00:01,000 --> 00:00:02,000\n第一句\n")

	req := httptest.NewRequest(http.MethodHead, "/api/media/subtitle?path=a.mp4", nil)
	rec := httptest.NewRecorder()
	NewHandler(roots.NewSingle(root), nil).ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("HEAD 有字幕应返回 200，实际 %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "text/vtt; charset=utf-8" {
		t.Fatalf("HEAD Content-Type 应为 text/vtt，实际 %q", ct)
	}
}
