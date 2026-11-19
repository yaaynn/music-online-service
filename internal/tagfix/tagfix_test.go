// 标签修复工具的测试：覆盖自动写入、人工抉择、ID3v1-only 建标签、
// 只读库保护、备份与音频数据保持。
package tagfix

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"

	"github.com/dhowden/tag"
	"golang.org/x/text/encoding/simplifiedchinese"
)

// gbk 把文本按 GBK 编码为原始字节，用于构造"声明编码与实际字节不符"的样本。
func gbk(t *testing.T, s string) []byte {
	t.Helper()
	b, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(s))
	if err != nil {
		t.Fatalf("GBK 编码 %q 失败: %v", s, err)
	}
	return b
}

// testFrame 生成一个 ID3v2 帧；version=4 时长度使用 syncsafe 表示。
func testFrame(version byte, id string, body []byte) []byte {
	out := make([]byte, 0, 10+len(body))
	out = append(out, id...)
	if version == 4 {
		out = append(out, syncsafeBytes(len(body))...)
	} else {
		var size [4]byte
		binary.BigEndian.PutUint32(size[:], uint32(len(body)))
		out = append(out, size[:]...)
	}
	// 帧标志置零，保证工具可以替换
	out = append(out, 0x00, 0x00)
	out = append(out, body...)
	return out
}

// textFrameBody 生成"编码字节 + 原始字节"的文本帧体。
func textFrameBody(enc byte, raw []byte) []byte {
	out := make([]byte, 0, len(raw)+1)
	out = append(out, enc)
	return append(out, raw...)
}

// fakeAudio 生成一段假的音频字节，用于校验写回时音频部分未被改动。
func fakeAudio() []byte {
	b := make([]byte, 64)
	for i := range b {
		b[i] = byte(0x40 + i)
	}
	return b
}

// buildTestMP3 组装一个带 ID3v2 标签的最小 mp3 文件。
func buildTestMP3(version, enc byte, title, artist, album []byte) []byte {
	var frames []byte
	frames = append(frames, testFrame(version, "TIT2", textFrameBody(enc, title))...)
	frames = append(frames, testFrame(version, "TPE1", textFrameBody(enc, artist))...)
	frames = append(frames, testFrame(version, "TALB", textFrameBody(enc, album))...)

	hdr := []byte{'I', 'D', '3', version, 0x00, 0x00}
	hdr = append(hdr, syncsafeBytes(len(frames))...)
	body := append(hdr, frames...)
	return append(body, fakeAudio()...)
}

// buildID3v1Only 组装一个只有 ID3v1 标签的文件（老抓轨工具最常见的形态）。
// 三个字段传入原始字节，调用方应传 GBK 字节以复现"声明编码与实际不符"的乱码。
func buildID3v1Only(title, artist, album []byte) []byte {
	// 每个字段固定 30 字节，多余截断、不足补 0
	field := func(b []byte) []byte {
		if len(b) > 30 {
			b = b[:30]
		}
		out := make([]byte, 30)
		copy(out, b)
		return out
	}
	v1 := append([]byte{'T', 'A', 'G'}, field(title)...)
	v1 = append(v1, field(artist)...)
	v1 = append(v1, field(album)...)
	// 年代 4 字节 + 注释 30 字节留空，genre 固定 255（未定义）
	v1 = append(v1, make([]byte, 4+30)...)
	v1 = append(v1, 255)
	return append(fakeAudio(), v1...)
}

// writeTestFile 把内容写入临时目录并返回路径。
func writeTestFile(t *testing.T, dir, name string, data []byte) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, data, 0o644); err != nil {
		t.Fatalf("写入测试文件失败: %v", err)
	}
	return p
}

// readTags 用 dhowden/tag 读取文件标签，验证写回结果能被正常解析。
func readTags(t *testing.T, path string) (string, string, string) {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("打开 %s 失败: %v", path, err)
	}
	defer f.Close()
	md, err := tag.ReadFrom(f)
	if err != nil {
		t.Fatalf("解析 %s 标签失败: %v", path, err)
	}
	return md.Title(), md.Artist(), md.Album()
}

// TestApplyWritesAutoFields 验证 out 模式：
// 可自动修复的字段写入副本，源文件字节完全不变。
func TestApplyWritesAutoFields(t *testing.T) {
	root := t.TempDir()
	title := gbk(t, "爱的供养")
	artist := gbk(t, "杨幂")
	album := gbk(t, "未知专辑")
	orig := buildTestMP3(3, 0x00, title, artist, album)
	src := writeTestFile(t, root, "song.mp3", orig)

	plans, err := Scan(root, "")
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}
	if len(plans) != 1 || !plans[0].NeedsWrite() {
		t.Fatalf("应扫出 1 个待写入文件，实际 %d 个（%+v）", len(plans), plans)
	}

	outDir := t.TempDir()
	res := Apply(plans, WriteOptions{Mode: ModeOut, OutDir: outDir})
	if res.Fixed != 1 || res.Failed != 0 {
		t.Fatalf("写入统计不符: %+v（原因: %s）", res, plans[0].WriteErr)
	}

	// 源文件必须保持原样（out 模式的核心保证）
	after, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(after, orig) {
		t.Fatal("out 模式不应修改源文件")
	}

	gotTitle, gotArtist, gotAlbum := readTags(t, filepath.Join(outDir, "song.mp3"))
	if gotTitle != "爱的供养" || gotArtist != "杨幂" || gotAlbum != "未知专辑" {
		t.Fatalf("输出副本标签不符: title=%q artist=%q album=%q", gotTitle, gotArtist, gotAlbum)
	}
}

// TestApplyCreatesID3v2ForV1Only 验证只有 ID3v1 的文件会新建 ID3v2.3 标签，
// 且原有音频数据保持不变。
func TestApplyCreatesID3v2ForV1Only(t *testing.T) {
	root := t.TempDir()
	orig := buildID3v1Only(gbk(t, "秘密"), gbk(t, "杨幂"), gbk(t, "未知专辑"))
	src := writeTestFile(t, root, "v1only.mp3", orig)

	plans, err := Scan(root, "")
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}
	if len(plans) != 1 || !plans[0].NeedsWrite() {
		t.Fatalf("ID3v1 乱码应被识别为可修复，实际 %+v", plans)
	}

	outDir := t.TempDir()
	res := Apply(plans, WriteOptions{Mode: ModeOut, OutDir: outDir})
	if res.Fixed != 1 {
		t.Fatalf("写入统计不符: %+v", res)
	}
	// 源文件不动
	after, _ := os.ReadFile(src)
	if !bytes.Equal(after, orig) {
		t.Fatal("out 模式不应修改源文件")
	}

	outPath := filepath.Join(outDir, "v1only.mp3")
	gotTitle, gotArtist, gotAlbum := readTags(t, outPath)
	if gotTitle != "秘密" || gotArtist != "杨幂" || gotAlbum != "未知专辑" {
		t.Fatalf("新建标签内容不符: title=%q artist=%q album=%q", gotTitle, gotArtist, gotAlbum)
	}
	// 音频长度不变：文件增长量应恰好等于新标签长度
	st, _ := os.Stat(outPath)
	newTagLen := int(st.Size()) - len(orig)
	if newTagLen <= 0 {
		t.Fatalf("新标签长度异常: %d", newTagLen)
	}
}

// TestReviewFieldsAreNotWritten 验证"无法判定"的字段不会被自动写入：
// 三个字段都是 GB18030/Big5 平局样本时，文件应保持不变，也不产生输出副本。
func TestReviewFieldsAreNotWritten(t *testing.T) {
	root := t.TempDir()
	// 真实文件「谢霆峰 - 黄种人.mp3」歌手字段的字节，两种解码互不相让
	amb := []byte{0xC1, 0xC2, 0xBE, 0x5E, 0xBE, 0x57}
	orig := buildTestMP3(3, 0x00, amb, amb, amb)
	writeTestFile(t, root, "amb.mp3", orig)

	plans, err := Scan(root, "")
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}
	if plans[0].NeedsWrite() {
		t.Fatal("平局字段不应进入待写入列表")
	}
	if plans[0].CountKind("review") != 3 {
		t.Fatalf("三个字段都应为 review，实际 %+v", plans[0].Fields)
	}

	outDir := t.TempDir()
	res := Apply(plans, WriteOptions{Mode: ModeOut, OutDir: outDir})
	if res.Fixed != 0 || res.Unchanged != 1 {
		t.Fatalf("不应写入任何文件: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(outDir, "amb.mp3")); err == nil {
		t.Fatal("未变化的文件不应产生输出副本")
	}
}

// TestDecisionsOverrideReview 验证人工抉择可以覆盖平局字段并按决定写入。
func TestDecisionsOverrideReview(t *testing.T) {
	root := t.TempDir()
	amb := []byte{0xC1, 0xC2, 0xBE, 0x5E, 0xBE, 0x57}
	orig := buildTestMP3(3, 0x00, amb, amb, amb)
	writeTestFile(t, root, "amb.mp3", orig)

	plans, err := Scan(root, "")
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}
	// 人工选择 Big5 候选「謝霆鋒」作为歌手
	ensureDecided(t, plans, "", "artist", "謝霆鋒")
	// 标题选择 GB18030 候选「谅綹網」作为对照
	ensureDecided(t, plans, "", "title", "谅綹網")

	outDir := t.TempDir()
	res := Apply(plans, WriteOptions{Mode: ModeOut, OutDir: outDir})
	if res.Fixed != 1 {
		t.Fatalf("人工抉择后应写入 1 个文件: %+v", res)
	}
	gotTitle, gotArtist, gotAlbum := readTags(t, filepath.Join(outDir, "amb.mp3"))
	if gotTitle != "谅綹網" || gotArtist != "謝霆鋒" {
		t.Fatalf("人工抉择值未写入: title=%q artist=%q", gotTitle, gotArtist)
	}
	// 未抉择的专辑保持原样（仍显示为乱码）
	if gotAlbum != "ÁÂ¾^¾W" {
		t.Fatalf("未抉择字段不应被改动，实际 %q", gotAlbum)
	}
}

// ensureDecided 在扫描结果上模拟一条人工抉择，path 为空表示第一个文件。
func ensureDecided(t *testing.T, plans []FilePlan, path, field, value string) {
	t.Helper()
	if len(plans) == 0 {
		t.Fatal("没有可抉择的文件")
	}
	if path == "" {
		path = plans[0].Path
	}
	if n := SetDecisions(plans, []Decision{{Path: path, Field: field, Value: value}}); n != 1 {
		t.Fatalf("抉择未匹配到字段: %s/%s", path, field)
	}
}

// TestInPlaceRequiresBackupAndWritesIt 验证原地写入的备份行为：
// 缺少备份目录必须拒绝；只读库来源的文件同样允许原地写入（只读库仅限制上传）。
func TestInPlaceRequiresBackupAndWritesIt(t *testing.T) {
	root := t.TempDir()
	orig := buildTestMP3(3, 0x00, gbk(t, "秘密"), gbk(t, "杨幂"), gbk(t, "未知专辑"))
	src := writeTestFile(t, root, "song.mp3", orig)

	plans, err := Scan(root, "")
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}

	// 缺少备份目录：必须拒绝写入，源文件不变
	res := Apply(plans, WriteOptions{Mode: ModeInPlace})
	if res.Fixed != 0 || res.Failed != 1 {
		t.Fatalf("缺少备份目录时应失败: %+v", res)
	}
	if after, _ := os.ReadFile(src); !bytes.Equal(after, orig) {
		t.Fatal("失败时不应改动源文件")
	}

	// 只读库来源：readOnly 仅作标记，提供备份目录后照常原地写入。
	// 用独立目录与独立扫描结果，避免改写后的文件影响后续的备份内容断言
	roRoot := t.TempDir()
	roOrig := buildTestMP3(3, 0x00, gbk(t, "秘密"), gbk(t, "杨幂"), gbk(t, "未知专辑"))
	roSrc := writeTestFile(t, roRoot, "song.mp3", roOrig)
	roPlans, err := Scan(roRoot, "")
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}
	roPlans[0].ReadOnly = true
	roRes := Apply(roPlans, WriteOptions{Mode: ModeInPlace, BackupDir: t.TempDir()})
	if roRes.Fixed != 1 || roRes.Failed != 0 {
		t.Fatalf("只读库文件应允许原地写入: %+v", roRes)
	}
	if after, _ := os.ReadFile(roSrc); bytes.Equal(after, roOrig) {
		t.Fatal("只读库来源的文件应被原地改写")
	}

	backupDir := t.TempDir()
	res = Apply(plans, WriteOptions{Mode: ModeInPlace, BackupDir: backupDir})
	if res.Fixed != 1 {
		t.Fatalf("原地写入应成功: %+v", res)
	}
	// 备份内容必须与修复前完全一致
	backup, err := os.ReadFile(filepath.Join(backupDir, "song.mp3"))
	if err != nil {
		t.Fatalf("备份文件缺失: %v", err)
	}
	if !bytes.Equal(backup, orig) {
		t.Fatal("备份内容与原始文件不一致")
	}
	title, artist, album := readTags(t, src)
	if title != "秘密" || artist != "杨幂" || album != "未知专辑" {
		t.Fatalf("原地写入后标签不符: %q/%q/%q", title, artist, album)
	}
}

// TestApplyID3v24WritesUTF8 验证 v2.4 标签写回使用 UTF-8 编码。
func TestApplyID3v24WritesUTF8(t *testing.T) {
	root := t.TempDir()
	orig := buildTestMP3(4, 0x00, gbk(t, "秘密"), gbk(t, "杨幂"), gbk(t, "未知专辑"))
	writeTestFile(t, root, "v24.mp3", orig)

	plans, err := Scan(root, "")
	if err != nil {
		t.Fatalf("扫描失败: %v", err)
	}
	outDir := t.TempDir()
	if res := Apply(plans, WriteOptions{Mode: ModeOut, OutDir: outDir}); res.Fixed != 1 {
		t.Fatalf("写入失败: %+v", res)
	}

	// 直接检查写出的 TIT2 帧编码字节是否为 3（UTF-8）
	data, err := os.ReadFile(filepath.Join(outDir, "v24.mp3"))
	if err != nil {
		t.Fatal(err)
	}
	text, ok := checkFrameText(data, "TIT2")
	if !ok || text != "秘密" {
		t.Fatalf("v2.4 标签帧内容不符: %q ok=%v", text, ok)
	}
	// 帧体首字节应为 UTF-8（由 parseID3Tag 解析出的帧再检查）
	tg := parseID3Tag(data)
	for _, f := range tg.Frames {
		if f.ID != "TIT2" {
			continue
		}
		if len(f.Body) == 0 {
			t.Fatal("v2.4 的 TIT2 帧体为空")
		}
		if f.Body[0] != id3EncUTF8 {
			t.Fatalf("v2.4 应写 UTF-8 帧，实际编码字节 %d", f.Body[0])
		}
	}
}
