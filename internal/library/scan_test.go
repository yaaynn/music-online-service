package library

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"music-online-service/internal/media"
	"music-online-service/internal/roots"
)

// ---------- 测试辅助 ----------

// writeFile 在 root 下写相对路径 rel 的文件（自动创建父目录）并返回绝对路径。
func writeFile(t *testing.T, root, rel string, data []byte) string {
	t.Helper()
	abs := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("创建目录 %q: %v", filepath.Dir(abs), err)
	}
	if err := os.WriteFile(abs, data, 0o644); err != nil {
		t.Fatalf("写入 %q: %v", abs, err)
	}
	return abs
}

// mapTagger 是测试用标签解析器：按文件名返回预置标签，并统计调用次数。
// 未预置的文件返回 nil，用于模拟"解析失败/非支持扩展名"的音频。
type mapTagger struct {
	mu    sync.Mutex
	tags  map[string]*media.MediaInfo
	calls int
}

// Lookup 实现 TagLookup 接口（并发安全，便于验证扫描并发）。
func (m *mapTagger) Lookup(absPath string) *media.MediaInfo {
	m.mu.Lock()
	m.calls++
	m.mu.Unlock()
	return m.tags[filepath.Base(absPath)]
}

// CallCount 返回累计被调用的次数。
func (m *mapTagger) CallCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.calls
}

// slowTagger 在返回标签前短暂休眠，并记录调用次数与观测到的最大并发数，
// 用于验证扫描信号量上限确实生效。
type slowTagger struct {
	inflight atomic.Int32 // 当前在飞读取数
	maxSeen  atomic.Int32 // 观测到的并发峰值
	calls    atomic.Int32 // 累计调用次数
}

// Lookup 实现 TagLookup 接口：增加在飞计数、短暂休眠后递减，并更新峰值。
// 休眠取极短值：既能保证 4 个 goroutine 重叠，又不让测试依赖长时间等待。
func (s *slowTagger) Lookup(string) *media.MediaInfo {
	s.calls.Add(1)
	n := s.inflight.Add(1)
	for {
		cur := s.maxSeen.Load()
		if n <= cur || s.maxSeen.CompareAndSwap(cur, n) {
			break
		}
	}
	time.Sleep(5 * time.Millisecond)
	s.inflight.Add(-1)
	return &media.MediaInfo{}
}

// findAlbum 按专辑名查找聚合结果，找不到返回 nil。
func findAlbum(res *Result, name string) *Album {
	for i := range res.Albums {
		if res.Albums[i].Album == name {
			return &res.Albums[i]
		}
	}
	return nil
}

// albumTrackPaths 提取专辑内全部曲目路径，便于逐条断言顺序。
func albumTrackPaths(a *Album) []string {
	out := make([]string, 0, len(a.Tracks))
	for _, tr := range a.Tracks {
		out = append(out, tr.Path)
	}
	return out
}

// findArtist 按歌手名查找统计结果，找不到返回 nil。
func findArtist(res *Result, name string) *ArtistCount {
	for i := range res.Artists {
		if res.Artists[i].Artist == name {
			return &res.Artists[i]
		}
	}
	return nil
}

// ---------- 扫描与聚合 ----------

// TestScanAggregates 验证多专辑/多歌手聚合、未知标签归组、
// 专辑/歌手/曲目排序，以及 coverPath 取排序后第一首有封面曲目的规则。
func TestScanAggregates(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "A/01.mp3", []byte("a1"))
	writeFile(t, root, "A/02.mp3", []byte("a2"))
	writeFile(t, root, "B/10.flac", []byte("b1"))
	writeFile(t, root, "B/11.flac", []byte("b2"))
	writeFile(t, root, "misc/nolabel.aac", []byte("x"))
	writeFile(t, root, "misc/empty.ogg", []byte("y"))

	tg := &mapTagger{tags: map[string]*media.MediaInfo{
		"01.mp3":    {Title: "甲一", Artist: "歌手甲", Album: "专辑A", HasCover: true},
		"02.mp3":    {Title: "甲二", Artist: "歌手甲", Album: "专辑A"},
		"10.flac":   {Title: "乙一", Artist: "歌手乙", Album: "专辑B"},
		"11.flac":   {Title: "乙二", Artist: "歌手乙", Album: "专辑B", HasCover: true},
		"empty.ogg": {},
		// nolabel.aac 不在表中 → tagger 返回 nil，模拟解析失败
	}}

	res, err := Scan(roots.NewSingle(root), tg)
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}

	if res.TrackCount != 6 {
		t.Fatalf("trackCount 应为 6，实际 %d", res.TrackCount)
	}
	if _, err := time.Parse(time.RFC3339, res.ScannedAt); err != nil {
		t.Fatalf("scannedAt 应为 RFC3339，实际 %q: %v", res.ScannedAt, err)
	}

	// 专辑按名称升序：专辑A、专辑B、未知专辑
	if len(res.Albums) != 3 {
		t.Fatalf("专辑数应为 3，实际 %d：%+v", len(res.Albums), res.Albums)
	}
	wantAlbumOrder := []string{"专辑A", "专辑B", "未知专辑"}
	for i, want := range wantAlbumOrder {
		if res.Albums[i].Album != want {
			t.Fatalf("专辑顺序第 %d 位应为 %q，实际 %+v", i, want, res.Albums)
		}
	}

	a := findAlbum(res, "专辑A")
	if a == nil || a.Artist != "歌手甲" {
		t.Fatalf("专辑A 应归歌手甲，实际 %+v", a)
	}
	if got, want := albumTrackPaths(a), []string{"A/01.mp3", "A/02.mp3"}; strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("专辑A 曲目顺序应为 %v，实际 %v", want, got)
	}
	// 第一首（01.mp3）有封面 → coverPath 指向它
	if a.CoverPath == nil || *a.CoverPath != "A/01.mp3" {
		t.Fatalf("专辑A coverPath 应为 A/01.mp3，实际 %v", a.CoverPath)
	}
	// 曲目 name 用文件名，非标签 title
	if a.Tracks[0].Name != "01.mp3" {
		t.Fatalf("曲目 name 应为文件名 01.mp3，实际 %q", a.Tracks[0].Name)
	}

	b := findAlbum(res, "专辑B")
	// 第一首 10.flac 无封面，第二首有 → coverPath 指向第二首
	if b == nil || b.CoverPath == nil || *b.CoverPath != "B/11.flac" {
		t.Fatalf("专辑B coverPath 应为 B/11.flac，实际 %v", b.CoverPath)
	}

	// 未知专辑：nil 与零值标签都归入，曲目按文件名升序（empty < nolabel）
	unk := findAlbum(res, UnknownAlbum)
	if unk == nil {
		t.Fatal("应存在「未知专辑」分组")
	}
	if unk.Artist != UnknownArtist {
		t.Fatalf("未知专辑的歌手应为「未知歌手」，实际 %q", unk.Artist)
	}
	if got, want := albumTrackPaths(unk), []string{"misc/empty.ogg", "misc/nolabel.aac"}; strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("未知专辑曲目顺序应为 %v，实际 %v", want, got)
	}
	if unk.CoverPath != nil {
		t.Fatalf("未知专辑无封面时 coverPath 应为 null，实际 %q", *unk.CoverPath)
	}

	// 歌手按名称字节序升序：未(U+672A) < 歌(U+6B4C)，乙(U+4E59) < 甲(U+7532)
	if len(res.Artists) != 3 {
		t.Fatalf("歌手数应为 3，实际 %d：%+v", len(res.Artists), res.Artists)
	}
	wantArtistOrder := []string{UnknownArtist, "歌手乙", "歌手甲"}
	for i, want := range wantArtistOrder {
		if res.Artists[i].Artist != want {
			t.Fatalf("歌手顺序第 %d 位应为 %q，实际 %+v", i, want, res.Artists)
		}
	}
	if got := findArtist(res, UnknownArtist); got == nil || got.TrackCount != 2 {
		t.Fatalf("未知歌手应统计 2 首，实际 %+v", got)
	}
	if got := findArtist(res, "歌手甲"); got == nil || got.TrackCount != 2 {
		t.Fatalf("歌手甲应统计 2 首，实际 %+v", got)
	}
}

// TestScanOrdersTracksByTrackNumber 验证专辑内排序：
// 优先按标签曲目序号升序；序号相同时按文件名；无序号（0）的曲目排在末尾。
func TestScanOrdersTracksByTrackNumber(t *testing.T) {
	root := t.TempDir()
	// 文件名刻意与曲目序号相反，确保断言能区分「文件名排序」与「曲目序号排序」
	writeFile(t, root, "A/z.mp3", []byte("1"))
	writeFile(t, root, "A/a.mp3", []byte("2"))
	writeFile(t, root, "A/b.mp3", []byte("3"))
	writeFile(t, root, "A/m.mp3", []byte("4"))

	tg := &mapTagger{tags: map[string]*media.MediaInfo{
		"z.mp3": {Title: "第一首", Artist: "歌手", Album: "专辑", TrackNumber: 1, HasCover: true},
		"a.mp3": {Title: "第二首", Artist: "歌手", Album: "专辑", TrackNumber: 2},
		"b.mp3": {Title: "第三首", Artist: "歌手", Album: "专辑", TrackNumber: 2},
		"m.mp3": {Title: "无序号", Artist: "歌手", Album: "专辑"},
	}}

	res, err := Scan(roots.NewSingle(root), tg)
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	a := findAlbum(res, "专辑")
	if a == nil {
		t.Fatalf("应存在「专辑」分组，实际 %+v", res.Albums)
	}
	// 序号 1 → 序号 2（a/b 同名次按文件名）→ 无序号
	want := []string{"A/z.mp3", "A/a.mp3", "A/b.mp3", "A/m.mp3"}
	if got := albumTrackPaths(a); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("曲目顺序应为 %v，实际 %v", want, got)
	}
	// 排序后首曲（z.mp3）有封面，coverPath 应随新顺序指向它
	if a.CoverPath == nil || *a.CoverPath != "A/z.mp3" {
		t.Fatalf("coverPath 应为 A/z.mp3，实际 %v", a.CoverPath)
	}
}

// TestScanExcludes 验证扫描边界：.trash、任意层级隐藏目录/文件、非音频扩展名、
// 符号链接（含目录链接）都不进入结果；路径输出相对 root 的斜杠路径。
func TestScanExcludes(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "song.mp3", []byte("ok"))
	writeFile(t, root, "sub/keep.flac", []byte("ok"))
	writeFile(t, root, ".trash/dead.mp3", []byte("no"))
	writeFile(t, root, ".hidden/dead.mp3", []byte("no"))
	writeFile(t, root, "sub/.hidden/dead.mp3", []byte("no"))
	writeFile(t, root, "sub/.dotfile.mp3", []byte("no"))
	writeFile(t, root, "notes.txt", []byte("no"))
	writeFile(t, root, "cover.jpg", []byte("no"))

	// 指向合法音频的符号链接：非普通文件，按裁决一律跳过
	if err := os.Symlink(filepath.Join(root, "song.mp3"), filepath.Join(root, "link.mp3")); err != nil {
		t.Fatalf("创建文件符号链接: %v", err)
	}
	// 指向目录的符号链接：不跟随，避免环路与越界
	if err := os.Symlink(filepath.Join(root, "sub"), filepath.Join(root, "linkdir")); err != nil {
		t.Fatalf("创建目录符号链接: %v", err)
	}

	tg := &mapTagger{tags: map[string]*media.MediaInfo{}}
	res, err := Scan(roots.NewSingle(root), tg)
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}

	if res.TrackCount != 2 {
		t.Fatalf("trackCount 应为 2，实际 %d：%+v", res.TrackCount, res.Albums)
	}
	var got []string
	for _, al := range res.Albums {
		got = append(got, albumTrackPaths(&al)...)
	}
	want := map[string]bool{"song.mp3": true, "sub/keep.flac": true}
	if len(got) != len(want) {
		t.Fatalf("曲目应为 %v，实际 %v", want, got)
	}
	for _, p := range got {
		if !want[p] {
			t.Fatalf("不应出现路径 %q（期望仅 %v）", p, want)
		}
		// 输出必须是相对路径（斜杠形式），不得是绝对路径
		if filepath.IsAbs(filepath.FromSlash(p)) {
			t.Fatalf("路径应为相对路径，实际 %q", p)
		}
	}
	// 仅两个音频文件调用 tagger（隐藏/回收站/非音频/符号链接都不解析）
	if got := tg.CallCount(); got != 2 {
		t.Fatalf("tagger 调用次数应为 2，实际 %d", got)
	}
}

// TestScanEmpty 验证空音乐库返回非 nil 的空数组（JSON 为 [] 而非 null）。
func TestScanEmpty(t *testing.T) {
	res, err := Scan(roots.NewSingle(t.TempDir()), &mapTagger{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.TrackCount != 0 || res.Albums == nil || len(res.Albums) != 0 || res.Artists == nil || len(res.Artists) != 0 {
		t.Fatalf("空库应为 trackCount=0 且 albums/artists 为非 nil 空数组，实际 %+v", res)
	}
	b, err := json.Marshal(res)
	if err != nil {
		t.Fatalf("序列化: %v", err)
	}
	if !strings.Contains(string(b), `"albums":[]`) || !strings.Contains(string(b), `"artists":[]`) {
		t.Fatalf("空库 JSON 应含空数组，实际 %s", b)
	}
}

// TestScanMaxFiles 验证文件数上限：小上限触发 errTooManyFiles（handler 映射 400），
// 并钉住默认上限常量为 20000，避免被悄悄改小。
func TestScanMaxFiles(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "a.mp3", []byte("1"))
	writeFile(t, root, "b.mp3", []byte("2"))
	writeFile(t, root, "c.mp3", []byte("3"))

	s := newScanner(roots.NewSingle(root), &mapTagger{})
	if s.maxFiles != defaultMaxFiles {
		t.Fatalf("扫描器默认上限应为 defaultMaxFiles，实际 %d", s.maxFiles)
	}
	if defaultMaxFiles != 20000 {
		t.Fatalf("默认文件上限必须为 20000，实际 %d", defaultMaxFiles)
	}

	s.maxFiles = 2
	if _, err := s.scan(); !errors.Is(err, errTooManyFiles) {
		t.Fatalf("超过上限应返回 errTooManyFiles，实际 %v", err)
	}
}

// TestScanConcurrencyLimit 验证标签读取并发度不超过 4（信号量上限）。
func TestScanConcurrencyLimit(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 12; i++ {
		writeFile(t, root, string(rune('a'+i))+".mp3", []byte("x"))
	}

	tg := &slowTagger{}
	if _, err := Scan(roots.NewSingle(root), tg); err != nil {
		t.Fatalf("Scan: %v", err)
	}
	// 每个候选音频都必须被解析一次，避免"未解析任何文件"让上限断言空过
	if got := tg.calls.Load(); got != 12 {
		t.Fatalf("tagger 调用次数应为 12，实际 %d", got)
	}
	// 峰值必须恰好达到上限：既验证不超限，也验证确实并发执行
	if got := tg.maxSeen.Load(); got != int32(scanConcurrency) {
		t.Fatalf("标签读取并发峰值应达到 %d，实际 %d", scanConcurrency, got)
	}
}

// ---------- HTTP handler ----------

// TestHandlerCache 验证 60 秒缓存、缓存命中不重复解析、非 refresh=1 不强制重扫、
// 超时后自动重扫，以及 refresh=1 立即失效。
func TestHandlerCache(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "a.mp3", []byte("1"))
	writeFile(t, root, "b.mp3", []byte("2"))

	tg := &mapTagger{tags: map[string]*media.MediaInfo{}}
	h := newHandler(roots.NewSingle(root), tg)
	// 注入可控时钟：TTL 边界必须可测，不能依赖真实 sleep
	now := time.Unix(1700000000, 0)
	h.scan.now = func() time.Time { return now }

	// 首次请求：全量解析（2 次 Lookup）
	res1, code := getLibrary(t, h, "/api/library")
	if code != http.StatusOK {
		t.Fatalf("首次请求应 200，实际 %d", code)
	}
	if got := tg.CallCount(); got != 2 {
		t.Fatalf("首次扫描应调用 tagger 2 次，实际 %d", got)
	}

	// 60 秒内再次请求：命中缓存，不重复解析，scannedAt 保持首次时间
	res2, code := getLibrary(t, h, "/api/library")
	if code != http.StatusOK {
		t.Fatalf("缓存请求应 200，实际 %d", code)
	}
	if got := tg.CallCount(); got != 2 {
		t.Fatalf("缓存命中不应重复解析，实际调用 %d 次", got)
	}
	if res2.ScannedAt != res1.ScannedAt {
		t.Fatalf("缓存命中的 scannedAt 应保持 %q，实际 %q", res1.ScannedAt, res2.ScannedAt)
	}

	// refresh 取非 1 值：仍按缓存处理
	if _, code := getLibrary(t, h, "/api/library?refresh=0"); code != http.StatusOK {
		t.Fatalf("refresh=0 应 200，实际 %d", code)
	}
	if got := tg.CallCount(); got != 2 {
		t.Fatalf("refresh=0 不应强制重扫，实际调用 %d 次", got)
	}

	// 时钟前进 61 秒：缓存过期，自动重扫
	now = now.Add(61 * time.Second)
	res3, code := getLibrary(t, h, "/api/library")
	if code != http.StatusOK {
		t.Fatalf("过期后请求应 200，实际 %d", code)
	}
	if got := tg.CallCount(); got != 4 {
		t.Fatalf("缓存过期后应重新解析（共 4 次），实际 %d", got)
	}
	if res3.ScannedAt == res1.ScannedAt {
		t.Fatalf("重扫后 scannedAt 应更新，实际仍为 %q", res3.ScannedAt)
	}

	// refresh=1：即使缓存仍新鲜也强制重扫
	if _, code := getLibrary(t, h, "/api/library?refresh=1"); code != http.StatusOK {
		t.Fatalf("refresh=1 应 200，实际 %d", code)
	}
	if got := tg.CallCount(); got != 6 {
		t.Fatalf("refresh=1 应强制重扫（共 6 次），实际 %d", got)
	}
}

// TestHandlerInvalidate 验证文件变化后 Invalidate 立即清空缓存：
// 不等待 60 秒 TTL，下一次请求即重新扫描并看到新文件。
func TestHandlerInvalidate(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "a.mp3", []byte("1"))

	tg := &mapTagger{tags: map[string]*media.MediaInfo{}}
	h := newHandler(roots.NewSingle(root), tg)
	// 固定时钟：确保"缓存仍新鲜"是测试前提，而不是碰巧没到期
	now := time.Unix(1700000000, 0)
	h.scan.now = func() time.Time { return now }

	// 首次请求：缓存 1 首
	res1, code := getLibrary(t, h, "/api/library")
	if code != http.StatusOK {
		t.Fatalf("首次请求应 200，实际 %d", code)
	}
	if res1.TrackCount != 1 {
		t.Fatalf("首次扫描应为 1 首，实际 %d", res1.TrackCount)
	}

	// 模拟上传落位：新增文件，但时钟未前进且未失效 → 仍返回旧结果
	writeFile(t, root, "b.mp3", []byte("2"))
	res2, code := getLibrary(t, h, "/api/library")
	if code != http.StatusOK {
		t.Fatalf("缓存请求应 200，实际 %d", code)
	}
	if res2.TrackCount != 1 {
		t.Fatalf("失效前应命中缓存（1 首），实际 %d", res2.TrackCount)
	}

	// 文件变更通知触发失效：下一次请求跳过缓存，扫描到 2 首
	h.Invalidate()
	res3, code := getLibrary(t, h, "/api/library")
	if code != http.StatusOK {
		t.Fatalf("失效后请求应 200，实际 %d", code)
	}
	if res3.TrackCount != 2 {
		t.Fatalf("失效后应重扫到 2 首，实际 %d", res3.TrackCount)
	}
}

// TestHandlerTooManyFiles 验证文件数超限时返回 400 与契约消息。
func TestHandlerTooManyFiles(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "a.mp3", []byte("1"))
	writeFile(t, root, "b.mp3", []byte("2"))

	// 通过内部扫描器的未导出字段构造小上限，避免真的创建 2 万个文件
	h := newHandler(roots.NewSingle(root), &mapTagger{})
	h.scan.maxFiles = 1

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/library", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("超限应 400，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("错误响应应为 JSON: %v", err)
	}
	if body["error"] != "音乐库文件过多，请缩小目录范围" {
		t.Fatalf("错误消息不符，实际 %q", body["error"])
	}
}

// TestHandlerScanError 验证根目录不可读时返回 500「扫描音乐库失败」。
func TestHandlerScanError(t *testing.T) {
	// 不存在的根目录：WalkDir 立即报错
	h := newHandler(roots.NewSingle(filepath.Join(t.TempDir(), "missing")), &mapTagger{})

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/library", nil))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("扫描失败应 500，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("错误响应应为 JSON: %v", err)
	}
	if body["error"] != "扫描音乐库失败" {
		t.Fatalf("错误消息不符，实际 %q", body["error"])
	}
}

// getLibrary 发起一次 GET /api/library 请求并按契约结构解析响应。
func getLibrary(t *testing.T, h http.Handler, target string) (*Result, int) {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
	if rec.Code != http.StatusOK {
		return nil, rec.Code
	}
	var res Result
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("响应 JSON 解析失败: %v，body: %s", err, rec.Body.String())
	}
	return &res, rec.Code
}

// TestScanReadOnlyLibraryMergesAlbums 验证多根扫描的核心语义：
//   - 存储根与只读库中的同专辑歌曲合并到同一专辑分组；
//   - 只读库曲目路径带 "<库名>/" 前缀（前端可直接用该虚拟路径播放/取封面）；
//   - 歌手统计跨根累计。
func TestScanReadOnlyLibraryMergesAlbums(t *testing.T) {
	storage := t.TempDir()
	lib := t.TempDir()
	writeFile(t, storage, "专辑A/01.mp3", []byte("storage-track"))
	writeFile(t, lib, "专辑A/02.mp3", []byte("library-track"))

	layout := roots.New(storage, []roots.Library{{Name: "音乐库", Path: lib}})
	tg := &mapTagger{tags: map[string]*media.MediaInfo{
		"01.mp3": {Album: "专辑A", Artist: "歌手A", TrackNumber: 1},
		"02.mp3": {Album: "专辑A", Artist: "歌手A", TrackNumber: 2},
	}}

	res, err := Scan(layout, tg)
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.TrackCount != 2 {
		t.Fatalf("应扫描到 2 首曲目，实际 %d", res.TrackCount)
	}

	album := findAlbum(res, "专辑A")
	if album == nil {
		t.Fatalf("未找到跨根合并的专辑，实际结果: %+v", res.Albums)
	}
	want := []string{"专辑A/01.mp3", "音乐库/专辑A/02.mp3"}
	got := albumTrackPaths(album)
	if len(got) != len(want) {
		t.Fatalf("专辑曲目数应为 %d，实际 %d: %v", len(want), len(got), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("第 %d 首路径应为 %q，实际 %q（完整: %v）", i, want[i], got[i], got)
		}
	}

	// 歌手统计跨根累计
	if len(res.Artists) != 1 || res.Artists[0].Artist != "歌手A" || res.Artists[0].TrackCount != 2 {
		t.Errorf("歌手统计应跨根累计为 歌手A=2，实际: %+v", res.Artists)
	}
}

// TestScanSkipsMissingLibrary 验证只读库物理根运行期消失时跳过该库，
// 存储根扫描结果仍正常返回（不因外接盘未挂载而整次失败）。
func TestScanSkipsMissingLibrary(t *testing.T) {
	storage := t.TempDir()
	writeFile(t, storage, "a.mp3", []byte("track"))

	layout := roots.New(storage, []roots.Library{{
		Name: "离线库",
		Path: filepath.Join(t.TempDir(), "missing"),
	}})

	res, err := Scan(layout, &mapTagger{})
	if err != nil {
		t.Fatalf("只读库缺失不应导致扫描失败: %v", err)
	}
	if res.TrackCount != 1 {
		t.Errorf("应只扫描到存储根的 1 首曲目，实际 %d", res.TrackCount)
	}
}

// TestScanMaxFilesAcrossRoots 验证文件上限按全部扫描根累计：
// 单根各自未超限、合计超限时同样返回 errTooManyFiles。
func TestScanMaxFilesAcrossRoots(t *testing.T) {
	storage := t.TempDir()
	lib := t.TempDir()
	writeFile(t, storage, "a.mp3", []byte("1"))
	writeFile(t, lib, "b.mp3", []byte("2"))

	layout := roots.New(storage, []roots.Library{{Name: "音乐库", Path: lib}})
	s := newScanner(layout, nil)
	s.maxFiles = 1 // 上限 1，但两个根各有一首 → 合计超限

	_, err := s.scan()
	if !errors.Is(err, errTooManyFiles) {
		t.Fatalf("合计超限应返回 errTooManyFiles，实际: %v", err)
	}
}
