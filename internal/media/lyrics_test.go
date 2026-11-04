package media

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf16"

	"golang.org/x/text/encoding/simplifiedchinese"

	"music-online-service/internal/roots"
)

// ---------- 歌词测试辅助 ----------

// usltData 构造 ID3v2.3 的 USLT 帧数据（latin1 编码）：
// 编码字节 0x00 + 语言 "eng" + 空描述结束符 0x00 + 歌词正文。
// 歌词仅用 ASCII，避免 latin1 编码限制影响断言。
func usltData(text string) []byte {
	d := []byte{0x00, 'e', 'n', 'g', 0x00}
	return append(d, []byte(text)...)
}

// buildMP3WithLyrics 组装仅含 USLT 内嵌歌词帧的最小 ID3v2.3 MP3 字节，
// 复用 tags_test.go 中的帧与 syncsafe 辅助。
func buildMP3WithLyrics(lyrics string) []byte {
	frames := id3v23Frame("USLT", usltData(lyrics))
	hdr := []byte{'I', 'D', '3', 0x03, 0x00, 0x00}
	hdr = append(hdr, syncsafe(len(frames))...)
	return append(hdr, frames...)
}

// utf16LEBytes 把字符串编码为带 LE BOM（FF FE）的 UTF-16 字节。
func utf16LEBytes(s string) []byte {
	out := []byte{0xFF, 0xFE}
	for _, u := range utf16.Encode([]rune(s)) {
		out = append(out, byte(u), byte(u>>8))
	}
	return out
}

// utf16BEBytes 把字符串编码为带 BE BOM（FE FF）的 UTF-16 字节。
func utf16BEBytes(s string) []byte {
	out := []byte{0xFE, 0xFF}
	for _, u := range utf16.Encode([]rune(s)) {
		out = append(out, byte(u>>8), byte(u))
	}
	return out
}

// writeFileBytes 在 root 下按相对路径 rel 写原始字节（lyrics 测试专用，支持非文本内容）。
func writeFileBytes(t *testing.T, root, rel string, data []byte) {
	t.Helper()
	p := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("创建目录 %q: %v", filepath.Dir(p), err)
	}
	if err := os.WriteFile(p, data, 0o644); err != nil {
		t.Fatalf("写入文件 %q: %v", p, err)
	}
}

// decodeLyricsBody 把接口响应体解析为 LyricsResult，便于逐字段断言。
func decodeLyricsBody(t *testing.T, rec *httptest.ResponseRecorder) LyricsResult {
	t.Helper()
	var got LyricsResult
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("响应体不是合法歌词 JSON: %v，body=%s", err, rec.Body.String())
	}
	return got
}

// assertLines 逐行比较时间（浮点容差 1e-9）与文本，并断言行数一致。
func assertLines(t *testing.T, got []LyricLine, want []LyricLine) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("歌词行数不符：want %d got %d（%+v）", len(want), len(got), got)
	}
	for i := range want {
		if math.Abs(got[i].Time-want[i].Time) > 1e-9 || got[i].Text != want[i].Text {
			t.Fatalf("第 %d 行不符：want {%v %q} got {%v %q}", i, want[i].Time, want[i].Text, got[i].Time, got[i].Text)
		}
	}
}

// ---------- ParseLRC 单元测试 ----------

// TestParseLRCTimed 覆盖时间标签形态、多标签展开、元信息过滤与排序：
// [mm:ss]、[mm:ss.xx]、[mm:ss:xx] 均按秒解析；一行多时间标签复制到各时间点；
// [ar:][ti:][al:][by:] 与普通注释行不返回；结果按 time 升序且同时间保持原行序。
func TestParseLRCTimed(t *testing.T) {
	text := "\uFEFF[ar:歌手]\r\n" +
		"[ti:标题]\n" +
		"[al:专辑]\n" +
		"[by:制作者]\n" +
		"[00:10.00][00:05.00]A\n" +
		"[00:05.00]B\n" +
		"[01:02:50]C\n" +
		"[00:03]D\n" +
		"普通注释行\n" +
		"\n"

	lines, synced := ParseLRC(text)
	if !synced {
		t.Fatal("含时间标签的文本 synced 应为 true")
	}
	assertLines(t, lines, []LyricLine{
		{Time: 3, Text: "D"},
		{Time: 5, Text: "A"},
		{Time: 5, Text: "B"},
		{Time: 10, Text: "A"},
		{Time: 62.5, Text: "C"},
	})
}

// TestParseLRCOffset 验证 [offset:+/-毫秒] 全局平移：
// 正偏移延后、负偏移提前，且平移后小于 0 的时间钳为 0。
func TestParseLRCOffset(t *testing.T) {
	positive := "[offset:+500]\n[00:01.00]A\n[00:00.20]B"
	lines, _ := ParseLRC(positive)
	assertLines(t, lines, []LyricLine{
		{Time: 0.7, Text: "B"},
		{Time: 1.5, Text: "A"},
	})

	negative := "[offset:-500]\n[00:00.10]X\n[00:02.00]Y"
	lines, _ = ParseLRC(negative)
	assertLines(t, lines, []LyricLine{
		{Time: 0, Text: "X"}, // 0.1 - 0.5 = -0.4 → 钳为 0
		{Time: 1.5, Text: "Y"},
	})
}

// TestParseLRCText 验证纯文本（全文件无时间标签）：synced=false、逐行 trim、
// 空行不返回、每行 time=0。
func TestParseLRCText(t *testing.T) {
	lines, synced := ParseLRC("  第一行  \r\n\n  第二行\t\n   \n第三行")

	if synced {
		t.Fatal("无时间标签的纯文本 synced 应为 false")
	}
	assertLines(t, lines, []LyricLine{
		{Time: 0, Text: "第一行"},
		{Time: 0, Text: "第二行"},
		{Time: 0, Text: "第三行"},
	})
}

// TestParseLRCTextSkipsMetadata 验证纯文本分支同样过滤元信息行：
// [ar:][ti:][al:][by:][offset:] 及其他 [...] 开头行不得混入歌词。
func TestParseLRCTextSkipsMetadata(t *testing.T) {
	text := "[ar:歌手]\n[ti:标题]\n[al:专辑]\n[by:制作者]\n[offset:500]\n" +
		"[Chorus]\n第一行\n\n第二行\n"

	lines, synced := ParseLRC(text)
	if synced {
		t.Fatal("无时间标签的文本 synced 应为 false")
	}
	assertLines(t, lines, []LyricLine{
		{Time: 0, Text: "第一行"},
		{Time: 0, Text: "第二行"},
	})
}

// TestParseLRCSkipsEmptyTimedText 验证有标签但无文本的行按空行过滤：
// [00:01.00] 与仅含空白的文本行都不返回，其余时间行正常保留。
func TestParseLRCSkipsEmptyTimedText(t *testing.T) {
	text := "[00:01.00]\n[00:02.00]B\n[00:03.00]   \n[00:04.00][00:05.00]C"

	lines, synced := ParseLRC(text)
	if !synced {
		t.Fatal("存在时间标签时 synced 应为 true")
	}
	assertLines(t, lines, []LyricLine{
		{Time: 2, Text: "B"},
		{Time: 4, Text: "C"},
		{Time: 5, Text: "C"},
	})
}

// ---------- 歌词来源与接口测试 ----------

// TestLyricsLRCPriority 验证同名 .lrc 优先于内嵌歌词。
func TestLyricsLRCPriority(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", buildMP3WithLyrics("[00:09.00]内嵌"))
	writeFileBytes(t, root, "song.lrc", []byte("[00:01.00]文件"))

	got, err := NewCachedTagger(t.TempDir()).Lyrics(filepath.Join(root, "song.mp3"))
	if err != nil {
		t.Fatalf("读取歌词失败: %v", err)
	}
	if got.Source != "lrc" || !got.Synced {
		t.Fatalf("应优先返回 lrc 且 synced=true，实际 source=%q synced=%v", got.Source, got.Synced)
	}
	assertLines(t, got.Lines, []LyricLine{{Time: 1, Text: "文件"}})
}

// TestLyricsEmbedded 验证无 .lrc 时回退到内嵌歌词（含时间轴）。
func TestLyricsEmbedded(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", buildMP3WithLyrics("[00:03.00]inner"))

	got, err := NewCachedTagger(t.TempDir()).Lyrics(filepath.Join(root, "song.mp3"))
	if err != nil {
		t.Fatalf("读取歌词失败: %v", err)
	}
	if got.Source != "embedded" || !got.Synced {
		t.Fatalf("应返回内嵌歌词且 synced=true，实际 source=%q synced=%v", got.Source, got.Synced)
	}
	assertLines(t, got.Lines, []LyricLine{{Time: 3, Text: "inner"}})
}

// TestLyricsEmbeddedPlain 验证内嵌歌词无时间轴时按非同步歌词返回。
func TestLyricsEmbeddedPlain(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", buildMP3WithLyrics("line one\nline two"))

	got, err := NewCachedTagger(t.TempDir()).Lyrics(filepath.Join(root, "song.mp3"))
	if err != nil {
		t.Fatalf("读取歌词失败: %v", err)
	}
	if got.Source != "embedded" || got.Synced {
		t.Fatalf("应返回非同步内嵌歌词，实际 source=%q synced=%v", got.Source, got.Synced)
	}
	assertLines(t, got.Lines, []LyricLine{
		{Time: 0, Text: "line one"},
		{Time: 0, Text: "line two"},
	})
}

// TestLyricsNone 验证无任何歌词来源时返回 source=none、空行数组。
func TestLyricsNone(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "bare.mp3", []byte("raw audio bytes without any tag"))

	got, err := NewCachedTagger(t.TempDir()).Lyrics(filepath.Join(root, "bare.mp3"))
	if err != nil {
		t.Fatalf("读取歌词失败: %v", err)
	}
	if got.Source != "none" || got.Synced || len(got.Lines) != 0 {
		t.Fatalf("无歌词应 source=none、synced=false、无行，实际 %+v", got)
	}
}

// TestLyricsEmptyLRCPriority 固化空 .lrc 的优先级行为：
// 同名 .lrc 存在但无内容时仍视为 lrc 来源，不回退内嵌歌词，返回空行数组。
func TestLyricsEmptyLRCPriority(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", buildMP3WithLyrics("[00:09.00]inner"))
	writeFileBytes(t, root, "song.lrc", []byte{})

	got, err := NewCachedTagger(t.TempDir()).Lyrics(filepath.Join(root, "song.mp3"))
	if err != nil {
		t.Fatalf("读取歌词失败: %v", err)
	}
	if got.Source != "lrc" || got.Synced {
		t.Fatalf("空 .lrc 应为 lrc 来源且 synced=false，实际 source=%q synced=%v", got.Source, got.Synced)
	}
	if got.Lines == nil || len(got.Lines) != 0 {
		t.Fatalf("空 .lrc 应返回空数组，实际 %+v", got.Lines)
	}
}

// TestLyricsEncoding 验证 .lrc 的编码解码：UTF-8 BOM、UTF-16 LE/BE BOM 与 GBK。
func TestLyricsEncoding(t *testing.T) {
	// GBK 歌词是中文用户的常见场景，先构造 GBK 字节再走真实的 .lrc 读取链路
	gbkLyrics, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("[00:01.00]你好"))
	if err != nil {
		t.Fatalf("构造 GBK 歌词失败: %v", err)
	}

	cases := []struct {
		name string
		data []byte
		want string
	}{
		{"utf8-bom", append([]byte{0xEF, 0xBB, 0xBF}, []byte("[00:01.00]你好")...), "你好"},
		{"utf16-le", utf16LEBytes("[00:01.00]你好"), "你好"},
		{"utf16-be", utf16BEBytes("[00:01.00]你好"), "你好"},
		{"gbk", gbkLyrics, "你好"},
		// 代理对（emoji）+ 末尾奇数单字节：utf16.Decode 合并代理对，末尾残缺字节忽略
		{"utf16-le-surrogate-odd", append(utf16LEBytes("[00:01.00]😀"), 0x00), "😀"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			writeMP3(t, root, "song.mp3", []byte("audio"))
			writeFileBytes(t, root, "song.lrc", tc.data)

			got, err := NewCachedTagger(t.TempDir()).Lyrics(filepath.Join(root, "song.mp3"))
			if err != nil {
				t.Fatalf("读取歌词失败: %v", err)
			}
			if got.Source != "lrc" {
				t.Fatalf("source 应为 lrc，实际 %q", got.Source)
			}
			assertLines(t, got.Lines, []LyricLine{{Time: 1, Text: tc.want}})
		})
	}
}

// TestLyricsEndpoint 验证 GET /api/media/lyrics 的 JSON 契约：
// 有时间轴 → 200 + synced/source/lines 逐字段命中；无歌词 → 200 + source=none + lines 为 []。
func TestLyricsEndpoint(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", []byte("audio"))
	writeFileBytes(t, root, "song.lrc", []byte("[00:12.34]第一行\n[00:20.00]第二行\n"))
	writeMP3(t, root, "bare.mp3", []byte("raw bytes"))

	h := NewHandler(roots.NewSingle(root), NewCachedTagger(t.TempDir()))

	req := httptest.NewRequest(http.MethodGet, "/api/media/lyrics?path=song.mp3", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("有歌词应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type 应为 application/json，实际 %q", ct)
	}
	got := decodeLyricsBody(t, rec)
	if got.Source != "lrc" || !got.Synced {
		t.Fatalf("响应应为 lrc + synced=true，实际 %+v", got)
	}
	assertLines(t, got.Lines, []LyricLine{
		{Time: 12.34, Text: "第一行"},
		{Time: 20, Text: "第二行"},
	})

	req2 := httptest.NewRequest(http.MethodGet, "/api/media/lyrics?path=bare.mp3", nil)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)

	if rec2.Code != http.StatusOK {
		t.Fatalf("无歌词也应 200，实际 %d", rec2.Code)
	}
	got2 := decodeLyricsBody(t, rec2)
	if got2.Source != "none" || got2.Lines == nil || len(got2.Lines) != 0 {
		t.Fatalf("无歌词应 source=none 且 lines 为空数组，实际 %+v（body=%s）", got2, rec2.Body.String())
	}
	if body := rec2.Body.String(); !strings.Contains(body, `"lines":[]`) {
		t.Fatalf("lines 必须序列化为 [] 而非 null，实际 body=%s", body)
	}
}

// TestLyricsEndpointNilTagger 验证 tagger 为 nil 时仍可读取同名 .lrc。
func TestLyricsEndpointNilTagger(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", []byte("audio"))
	writeFileBytes(t, root, "song.lrc", []byte("[00:02.00]文件"))

	h := NewHandler(roots.NewSingle(root), nil)

	req := httptest.NewRequest(http.MethodGet, "/api/media/lyrics?path=song.mp3", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("tagger=nil 读 .lrc 应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	got := decodeLyricsBody(t, rec)
	if got.Source != "lrc" || !got.Synced {
		t.Fatalf("应为 lrc 来源，实际 %+v", got)
	}
	assertLines(t, got.Lines, []LyricLine{{Time: 2, Text: "文件"}})
}

// TestLyricsEndpointErrors 钉住错误口径：
// 路径穿越 → 400；文件不存在 → 404；path 指向目录 → 400。
func TestLyricsEndpointErrors(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", []byte("audio"))
	if err := os.MkdirAll(filepath.Join(root, "sub"), 0o755); err != nil {
		t.Fatalf("创建目录: %v", err)
	}

	h := NewHandler(roots.NewSingle(root), NewCachedTagger(t.TempDir()))

	cases := []struct {
		name string
		url  string
		want int
	}{
		{"穿越", "/api/media/lyrics?path=../../etc/passwd", http.StatusBadRequest},
		{"不存在", "/api/media/lyrics?path=missing.mp3", http.StatusNotFound},
		{"目录", "/api/media/lyrics?path=sub", http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.url, nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("want %d，实际 %d，body: %s", tc.want, rec.Code, rec.Body.String())
			}
		})
	}
}

// TestLyricsLRCUnreadable 验证 .lrc 读取失败按无歌词处理而非 500。
// root 下无内嵌歌词，故最终应 200 + source=none。
func TestLyricsLRCUnreadable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("以 root 运行时 chmod 000 无法阻止读取")
	}
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", []byte("audio"))
	lrc := filepath.Join(root, "song.lrc")
	writeFileBytes(t, root, "song.lrc", []byte("[00:01.00]不可读"))
	if err := os.Chmod(lrc, 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(lrc, 0o644) })

	h := NewHandler(roots.NewSingle(root), NewCachedTagger(t.TempDir()))

	req := httptest.NewRequest(http.MethodGet, "/api/media/lyrics?path=song.mp3", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf(".lrc 不可读不应阻断，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	got := decodeLyricsBody(t, rec)
	if got.Source != "none" {
		t.Fatalf("不可读 .lrc 应视为无歌词，实际 source=%q", got.Source)
	}
}
