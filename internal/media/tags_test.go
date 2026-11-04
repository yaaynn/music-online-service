package media

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
	"unicode/utf16"

	"music-online-service/internal/roots"
)

// ---------- 测试辅助：手工构造最小 ID3v2.3 MP3 字节 ----------

// utf16Text 构造 ID3v2 文本帧数据：编码字节 0x01（UTF-16 带 BOM）+ LE BOM + UTF-16LE 文本。
// 中文无法用 ISO-8859-1（编码 0）表达，"UTF-16 带 BOM" 是 ID3v2.3 规范写法，
// dhowden/tag 的 decodeUTF16WithBOM 按 FF FE 识别为 LittleEndian 解码。
func utf16Text(s string) []byte {
	out := []byte{0x01, 0xFF, 0xFE} // 编码字节 + LE BOM
	for _, u := range utf16.Encode([]rune(s)) {
		out = append(out, byte(u), byte(u>>8))
	}
	return out
}

// id3v23Frame 构造单个 ID3v2.3 帧：帧 ID(4) + 大端 uint32 长度(4，v2.3 非 syncsafe) + 标志(2) + 数据。
func id3v23Frame(id string, data []byte) []byte {
	b := make([]byte, 10, 10+len(data))
	copy(b[0:4], id)
	n := uint32(len(data))
	b[4], b[5], b[6], b[7] = byte(n>>24), byte(n>>16), byte(n>>8), byte(n)
	// b[8:10] 帧标志恒 0（无压缩/无加密）
	return append(b, data...)
}

// fakeJPEG 是带 JPEG 魔数（FF D8 FF）的最小伪图：
// 即使 Content-Type 推断走了嗅探路径，结果也稳定为 image/jpeg，断言不受平台 mime 表影响。
var fakeJPEG = []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0xFF, 0xD9}

// apicData 构造 APIC（内嵌封面）帧数据：
// 编码(0=latin1) + "image/jpeg" + NUL + 图片类型(3=front cover) + 空描述(NUL) + 图片字节。
func apicData() []byte {
	d := []byte{0x00} // 文本编码：ISO-8859-1（MIME 串必须用 latin1）
	d = append(d, []byte("image/jpeg\x00")...)
	d = append(d, 0x03) // 图片类型：front cover
	d = append(d, 0x00) // 空描述（latin1 以单 NUL 结尾）
	return append(d, fakeJPEG...)
}

// syncsafe 把整数编码为 ID3v2 头部要求的 4 字节 syncsafe 形式（每字节仅用低 7 位）。
func syncsafe(n int) []byte {
	return []byte{byte(n >> 21 & 0x7F), byte(n >> 14 & 0x7F), byte(n >> 7 & 0x7F), byte(n & 0x7F)}
}

// buildID3v23MP3 组装最小 ID3v2.3 MP3 字节（不含 TRCK 曲目序号帧）。
func buildID3v23MP3(title, artist, album string) []byte {
	return buildID3v23MP3WithTrack(title, artist, album, "")
}

// buildID3v23MP3WithTrack 在基础标签外按需加入 TRCK 帧：
// track 为空表示无曲目序号；可写 "3" 或 "3/12"（后者表示第 3 首/共 12 首）。
func buildID3v23MP3WithTrack(title, artist, album, track string) []byte {
	var frames []byte
	frames = append(frames, id3v23Frame("TIT2", utf16Text(title))...)
	frames = append(frames, id3v23Frame("TPE1", utf16Text(artist))...)
	frames = append(frames, id3v23Frame("TALB", utf16Text(album))...)
	if track != "" {
		frames = append(frames, id3v23Frame("TRCK", utf16Text(track))...)
	}
	frames = append(frames, id3v23Frame("APIC", apicData())...)

	hdr := []byte{'I', 'D', '3', 0x03, 0x00, 0x00}
	hdr = append(hdr, syncsafe(len(frames))...)
	return append(hdr, frames...)
}

// writeMP3 在 root 下写相对路径 rel 的文件并返回其绝对路径：
// 测试与断言共用同一字符串，保证 sha256 缓存键计算与被测代码完全一致。
func writeMP3(t *testing.T, root, rel string, content []byte) string {
	t.Helper()
	abs := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("创建目录: %v", err)
	}
	if err := os.WriteFile(abs, content, 0o644); err != nil {
		t.Fatalf("写入 %q: %v", abs, err)
	}
	return abs
}

// tagCachePath 返回标签缓存 json 的约定路径 <cacheDir>/tags/<sha256(abs)>.json（简报锁定布局）。
func tagCachePath(cacheDir, abs string) string {
	sum := sha256.Sum256([]byte(abs))
	return filepath.Join(cacheDir, "tags", hex.EncodeToString(sum[:])+".json")
}

// coverPath 返回封面缓存文件的约定路径 <cacheDir>/covers/<sha256(abs)>.jpg（简报锁定布局）。
func coverPath(cacheDir, abs string) string {
	sum := sha256.Sum256([]byte(abs))
	return filepath.Join(cacheDir, "covers", hex.EncodeToString(sum[:])+".jpg")
}

// ---------- 简报规定的五个测试 + nil-tagger 占位约束 ----------

// TestLookupParsesTags 验证标签解析与封面提取：
// 带完整 ID3v2.3 标签的 mp3 → Title/Artist/Album 逐字命中，HasCover=true，
// 且封面与标签缓存按简报布局落盘（<cacheDir>/covers|tags/<sha256(abs)>.<ext>）。
func TestLookupParsesTags(t *testing.T) {
	root := t.TempDir()
	cacheDir := t.TempDir()
	abs := writeMP3(t, root, "song.mp3", buildID3v23MP3("标题X", "歌手Y", "专辑Z"))

	info := NewCachedTagger(cacheDir).Lookup(abs)

	if info == nil {
		t.Fatal("带标签 mp3 应解析出 MediaInfo，实际 nil")
	}
	if info.Title != "标题X" || info.Artist != "歌手Y" || info.Album != "专辑Z" {
		t.Fatalf("标签解析不符：title=%q artist=%q album=%q", info.Title, info.Artist, info.Album)
	}
	if !info.HasCover {
		t.Fatal("含 APIC 帧的文件 HasCover 应为 true")
	}
	if _, err := os.Stat(coverPath(cacheDir, abs)); err != nil {
		t.Fatalf("封面应落盘 %s: %v", coverPath(cacheDir, abs), err)
	}
	if _, err := os.Stat(tagCachePath(cacheDir, abs)); err != nil {
		t.Fatalf("标签缓存 json 应落盘 %s: %v", tagCachePath(cacheDir, abs), err)
	}
}

// TestLookupParsesTrackNumber 验证 TRCK 帧解析：
// "3/12" 取曲目序号 3，并经磁盘缓存跨实例复用，避免排序字段丢失。
func TestLookupParsesTrackNumber(t *testing.T) {
	root := t.TempDir()
	cacheDir := t.TempDir()
	abs := writeMP3(t, root, "tracked.mp3", buildID3v23MP3WithTrack("标题", "歌手", "专辑", "3/12"))

	info := NewCachedTagger(cacheDir).Lookup(abs)
	if info == nil {
		t.Fatal("带 TRCK 的 mp3 应解析出 MediaInfo，实际 nil")
	}
	if info.TrackNumber != 3 {
		t.Fatalf("曲目序号应为 3，实际 %d", info.TrackNumber)
	}

	// 新实例读取磁盘缓存（版本已随 TrackNumber 升到 v2），序号仍需保留
	cached := NewCachedTagger(cacheDir).Lookup(abs)
	if cached == nil || cached.TrackNumber != 3 {
		t.Fatalf("缓存复用的曲目序号应为 3，实际 %+v", cached)
	}
}

// TestLookupNoTagFile 验证无标签音频的约定返回：零值 MediaInfo（非 nil）、HasCover=false。
func TestLookupNoTagFile(t *testing.T) {
	root := t.TempDir()
	abs := writeMP3(t, root, "bare.mp3", []byte("raw audio bytes without any tag"))

	info := NewCachedTagger(t.TempDir()).Lookup(abs)

	if info == nil {
		t.Fatal("无标签音频应返回零值 MediaInfo 而非 nil")
	}
	if *info != (MediaInfo{}) {
		t.Fatalf("无标签音频应为零值 MediaInfo，实际 %+v", *info)
	}
}

// TestLookupNonAudio 验证非音频扩展名直接返回 nil（不读文件、不解析）。
func TestLookupNonAudio(t *testing.T) {
	root := t.TempDir()
	abs := writeMP3(t, root, "note.txt", []byte("just text"))

	if info := NewCachedTagger(t.TempDir()).Lookup(abs); info != nil {
		t.Fatalf("非音频扩展名应返回 nil，实际 %+v", *info)
	}
}

// TestCacheInvalidation 验证 mtime 失效机制：
// 首次解析结果（内存+磁盘两级）在文件 mtime 变化后必须作废，重新解析出改动后的新标题。
func TestCacheInvalidation(t *testing.T) {
	root := t.TempDir()
	cacheDir := t.TempDir()
	abs := writeMP3(t, root, "song.mp3", buildID3v23MP3("旧标题", "歌手Y", "专辑Z"))

	tg := NewCachedTagger(cacheDir)
	if got := tg.Lookup(abs); got == nil || got.Title != "旧标题" {
		t.Fatalf("首次解析应得 %q，实际 %+v", "旧标题", got)
	}

	// 改写内容，并显式把 mtime 前移 2 小时（os.Chtimes），
	// 保证与缓存记录的 ModTime 确定不一致，两级缓存都必须判定失效
	if err := os.WriteFile(abs, buildID3v23MP3("新标题", "歌手Y", "专辑Z"), 0o644); err != nil {
		t.Fatalf("改写文件: %v", err)
	}
	future := time.Now().Add(2 * time.Hour)
	if err := os.Chtimes(abs, future, future); err != nil {
		t.Fatalf("os.Chtimes: %v", err)
	}

	info := tg.Lookup(abs)
	if info == nil || info.Title != "新标题" {
		t.Fatalf("mtime 变化后应重新解析得 %q，实际 %+v", "新标题", info)
	}
}

// TestCoverEndpoint 验证封面端点真身：
// 有封面的文件 → 200 + image/jpeg + 响应体即图片字节；无封面的文件 → 404。
func TestCoverEndpoint(t *testing.T) {
	root := t.TempDir()
	cacheDir := t.TempDir()
	writeMP3(t, root, "song.mp3", buildID3v23MP3("标题X", "歌手Y", "专辑Z"))
	writeMP3(t, root, "bare.mp3", []byte("no tags here"))

	h := NewHandler(roots.NewSingle(root), NewCachedTagger(cacheDir))

	// 有封面：端点内部触发解析落盘后应返回封面图
	req := httptest.NewRequest(http.MethodGet, "/api/media/cover?path=song.mp3", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("有封面应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "image/jpeg" {
		t.Fatalf("Content-Type 应为 image/jpeg，实际 %q", ct)
	}
	if got := rec.Body.String(); got != string(fakeJPEG) {
		t.Fatalf("响应体应为图片字节（%d 字节），实际 %d 字节", len(fakeJPEG), len(got))
	}

	// 无封面（音频但无标签）：404
	req2 := httptest.NewRequest(http.MethodGet, "/api/media/cover?path=bare.mp3", nil)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)

	if rec2.Code != http.StatusNotFound {
		t.Fatalf("无封面应 404，实际 %d，body: %s", rec2.Code, rec2.Body.String())
	}
}

// TestCoverNilTagger 钉住任务上下文的签名约束：tagger 传 nil（未装配标签解析）时
// cover 维持任务 10 的 404 占位行为，不得 panic。
func TestCoverNilTagger(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", buildID3v23MP3("标题X", "歌手Y", "专辑Z"))

	h := NewHandler(roots.NewSingle(root), nil)

	req := httptest.NewRequest(http.MethodGet, "/api/media/cover?path=song.mp3", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("tagger 为 nil 时 cover 应 404，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}
