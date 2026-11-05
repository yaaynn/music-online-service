// 标签文本编码修复的测试：覆盖 GBK / Big5 / 日文（EUC-JP 字节）三类乱码，
// 以及正常中文/日文/西文、截断字段与单字短标签的边界。
package media

import (
	"testing"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

// gbkBytes 把中文按 GBK 编码为原始字节，用于构造"声明编码与实际字节不符"的标签样本。
func gbkBytes(t *testing.T, s string) []byte {
	t.Helper()
	b, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(s))
	if err != nil {
		t.Fatalf("GBK 编码 %q 失败: %v", s, err)
	}
	return b
}

// big5Bytes 把繁体中文按 Big5 编码为原始字节，用于构造 Big5 乱码样本。
func big5Bytes(t *testing.T, s string) []byte {
	t.Helper()
	b, err := traditionalchinese.Big5.NewEncoder().Bytes([]byte(s))
	if err != nil {
		t.Fatalf("Big5 编码 %q 失败: %v", s, err)
	}
	return b
}

// latin1OfBytes 把原始字节逐字节映射为 U+00xx 字符，
// 模拟"标签声明 ISO-8859-1、内容是 GBK/Big5/EUC-JP"时 dhowden/tag 返回的字符串。
func latin1OfBytes(b []byte) string {
	runes := make([]rune, len(b))
	for i, x := range b {
		runes[i] = rune(x)
	}
	return string(runes)
}

// textFrameData 在原始字节前加上 ID3v2 文本帧的编码字节：
// 0x00=ISO-8859-1，0x03=UTF-8（dhowden/tag 按该字节选择解码方式）。
func textFrameData(enc byte, raw []byte) []byte {
	data := make([]byte, 0, len(raw)+1)
	data = append(data, enc)
	return append(data, raw...)
}

// latin1StringOfUTF8 把 UTF-8 字节逐字节映射为 U+00xx 字符，
// 模拟"标签声明 ISO-8859-1、内容其实是 UTF-8 中文"时 dhowden/tag 返回的字符串。
func latin1StringOfUTF8(s string) string {
	raw := []byte(s)
	runes := make([]rune, len(raw))
	for i, b := range raw {
		runes[i] = rune(b)
	}
	return string(runes)
}

// buildMisencodedMP3 组装一个标签帧内容为 GBK 字节、但声明编码为 enc 的最小 MP3：
// version 取 0x03（ID3v2.3）或 0x04（ID3v2.4）。帧长度按 v2.3 的大端 uint32 写入，
// 测试样本长度均小于 128，与 v2.4 的 syncsafe 表示字节相同，两种版本都可正确解析。
func buildMisencodedMP3(t *testing.T, version, enc byte, title, artist, album string) []byte {
	t.Helper()
	return buildRawTaggedMP3(version, enc,
		gbkBytes(t, title), gbkBytes(t, artist), gbkBytes(t, album))
}

// buildRawTaggedMP3 用给定的原始字节组装最小 MP3 标签，供 GBK/Big5 等不同编码的样本复用。
func buildRawTaggedMP3(version, enc byte, title, artist, album []byte) []byte {
	var frames []byte
	frames = append(frames, id3v23Frame("TIT2", textFrameData(enc, title))...)
	frames = append(frames, id3v23Frame("TPE1", textFrameData(enc, artist))...)
	frames = append(frames, id3v23Frame("TALB", textFrameData(enc, album))...)

	hdr := []byte{'I', 'D', '3', version, 0x00, 0x00}
	hdr = append(hdr, syncsafe(len(frames))...)
	return append(hdr, frames...)
}

// TestRepairTagText 验证纯函数层面的还原与放行规则：
// GBK 乱码能还原为中文，正常多字节文本与零散西文重音字符保持原样。
func TestRepairTagText(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		// 路径 1：声明 ISO-8859-1、实际 GBK 的 Latin-1 乱码
		{"Latin-1 乱码专辑名（含网址前缀）", "(www.in7se.com)ÆßÉ«³±ÒôÉç", "(www.in7se.com)七色潮音社"},
		{"Latin-1 乱码歌手名", "ÍôËÕãñ", "汪苏泷"},
		{"Latin-1 乱码专辑名（数字开头）", "12ÔÂÍøÂçºì¸è", "12月网络红歌"},
		// 路径 2：声明 UTF-8、实际 GBK 的非法 UTF-8 字节
		{"UTF-8 声明下的 GBK 原始字节", string(gbkBytes(t, "未知艺术家")), "未知艺术家"},
		// 路径 3：声明 ISO-8859-1、内容其实是 UTF-8 中文（不能按 GBK 二次解码）
		{"UTF-8 中文被声明为 ISO-8859-1", latin1StringOfUTF8("亲爱的"), "亲爱的"},
		// 路径 4：ID3v1 字段截断 UTF-8（尾部缺少 1–2 字节，裁掉残缺尾字符）
		{"ID3v1 截断 UTF-8（缺 2 字节）", "03.亲爱的，那不是爱" + string([]byte{0xE6, 0x83}), "03.亲爱的，那不是爱"},
		{"ID3v1 截断 UTF-8（缺 1 字节）", "张韶" + string([]byte{0xE6, 0xB6}), "张韶"},
		// 路径 5：GBK 内容被 ID3v1 30 字节字段截断，GB18030 解码尾部出现替换符
		{"ID3v1 截断 GBK（尾部残缺汉字）", latin1StringOfUTF8(string(append(gbkBytes(t, "海阔天空"), 0xBA))), "海阔天空"},
		// 单字短标签：连续高位字节不足 4，但字节回环一致且含 ASCII 字母时可修复
		{"短标签 1 个汉字（歌手）", latin1StringOfUTF8("MC" + string(gbkBytes(t, "梦"))), "MC梦"},
		{"短标签 1 个汉字（专辑）", latin1StringOfUTF8("BlueBrand 2" + string(gbkBytes(t, "辑")) + " Trauma Part 2"), "BlueBrand 2辑 Trauma Part 2"},
		{"短标签 1 个汉字（标题）", latin1StringOfUTF8("QQ" + string(gbkBytes(t, "爱")) + " - www.6621.com"), "QQ爱 - www.6621.com"},
		// 短标签：GBK 3 个汉字且含 ASCII 字母（梁靜茹），修复后交给常用字占比校验
		{"短标签 3 个汉字（含 ASCII 字母）", latin1OfBytes(gbkBytes(t, "梁靜茹")), "梁靜茹"},
		// 单字标签：整个字段就是一个双字节汉字（如 "梦"），允许不含 ASCII 字母
		{"单字标签（无 ASCII 字母）", latin1OfBytes(gbkBytes(t, "梦")), "梦"},
		// Big5 繁体：GB18030 解码落进私用区或生僻字，需切换到 Big5
		{"Big5 歌手名", latin1OfBytes(big5Bytes(t, "王心凌")), "王心凌"},
		{"Big5 标题（含破折号）", latin1OfBytes(big5Bytes(t, "王心凌 - 睫毛彎彎")), "王心凌 - 睫毛彎彎"},
		{"Big5 专辑名", latin1OfBytes(big5Bytes(t, "花言喬語")), "花言喬語"},
		{"Big5 连续汉字专辑名", latin1OfBytes(big5Bytes(t, "魔法咪路咪路")), "魔法咪路咪路"},
		{"Big5 标题（含括号）", latin1OfBytes(big5Bytes(t, "黃種人(國)")), "黃種人(國)"},
		{"Big5 截断（尾部残缺汉字）", latin1OfBytes(append(big5Bytes(t, "雪花的快樂"), 0xBA)), "雪花的快樂"},
		// 日文 EUC-JP：GB18030 恰好能正确解码，结果含全角假名，按假名优先放行
		{"日文标题 さくら", "¤µ¤¯¤é¡«¤¢¤Ê¤¿¤Ë³ö»á¤¨¤Æ¤è¤«¤Ã¤¿¡«", "さくら～あなたに出会えてよかった～"},
		{"日文标题 キミの隣で", "¥\u00ad¥ß¤ÎëO¤Ç¡\u00ad", "キミの隣で…"},
		{"日文标题 エウテルペ", "02.¥¨¥¦¥Æ¥ë¥Ú", "02.エウテルペ"},
		{"日文专辑 メグメル", "¥á¥°¥á¥ë/¤À¤ó¤´´ó¼Ò×å", "メグメル/だんご大家族"},
		// 反例：全高位字节的拉丁字母、西文重音字母、正常多字节文本不得误转
		{"纯高位拉丁字母不误转", "ÆØÅ", "ÆØÅ"},
		{"连续重音字母不误转", "ÀÖÜx", "ÀÖÜx"},
		// 正常文本不得被误改
		{"正常中文", "周杰伦", "周杰伦"},
		{"正常日文", "約束", "約束"},
		{"正常英文", "Almost Lover", "Almost Lover"},
		{"德文重音字母", "Müller & Söhne", "Müller & Söhne"},
		{"法文重音字母", "Raphaël Beau", "Raphaël Beau"},
		{"单个重音字符", "Café", "Café"},
		{"空串", "", ""},
		{"纯 ASCII", "abc123", "abc123"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := repairTagText(tc.in); got != tc.want {
				t.Fatalf("repairTagText(%q) = %q，期望 %q", tc.in, got, tc.want)
			}
		})
	}
}

// TestLookupRepairsMisencodedGBKTags 验证从真实文件解析到缓存的两级链路：
// 两种声明编码的 GBK 标签都应返回修复后的中文，且磁盘缓存复用（新实例）仍是修复值。
func TestLookupRepairsMisencodedGBKTags(t *testing.T) {
	const (
		wantTitle  = "杨幂  爱的供养"
		wantArtist = "未知艺术家"
		wantAlbum  = "未知专辑"
	)
	cases := []struct {
		name         string
		version, enc byte
	}{
		{"ID3v2.3 声明 ISO-8859-1 实际 GBK", 0x03, 0x00},
		{"ID3v2.4 声明 UTF-8 实际 GBK", 0x04, 0x03},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			cacheDir := t.TempDir()
			abs := writeMP3(t, root, "song.mp3", buildMisencodedMP3(t, tc.version, tc.enc, wantTitle, wantArtist, wantAlbum))

			// 首次解析：缓存未命中，走实时解析 + 修复
			info := NewCachedTagger(cacheDir).Lookup(abs)
			if info == nil {
				t.Fatal("带标签 mp3 应解析出 MediaInfo，实际 nil")
			}
			if info.Title != wantTitle || info.Artist != wantArtist || info.Album != wantAlbum {
				t.Fatalf("修复后标签不符：title=%q artist=%q album=%q", info.Title, info.Artist, info.Album)
			}

			// 第二个实例强制走磁盘缓存：验证落盘的是修复后的文本，而非旧乱码
			cached := NewCachedTagger(cacheDir).Lookup(abs)
			if cached == nil {
				t.Fatal("磁盘缓存命中时不应返回 nil")
			}
			if cached.Title != wantTitle || cached.Artist != wantArtist || cached.Album != wantAlbum {
				t.Fatalf("磁盘缓存回读标签不符：title=%q artist=%q album=%q", cached.Title, cached.Artist, cached.Album)
			}
		})
	}
}

// TestLookupRepairsBig5Tags 验证 Big5（繁体中文）标签从解析到磁盘缓存的完整链路：
// 帧声明 ISO-8859-1、实际写入 Big5 时，应返回正确的繁体文本，缓存落盘的也是修复值。
func TestLookupRepairsBig5Tags(t *testing.T) {
	const (
		wantTitle  = "王心凌 - 睫毛彎彎"
		wantArtist = "王心凌"
		wantAlbum  = "花言喬語"
	)
	root := t.TempDir()
	cacheDir := t.TempDir()
	abs := writeMP3(t, root, "song.mp3", buildRawTaggedMP3(0x03, 0x00,
		big5Bytes(t, wantTitle), big5Bytes(t, wantArtist), big5Bytes(t, wantAlbum)))

	// 首次解析：缓存未命中，走实时解析 + Big5 修复
	info := NewCachedTagger(cacheDir).Lookup(abs)
	if info == nil {
		t.Fatal("带标签 mp3 应解析出 MediaInfo，实际 nil")
	}
	if info.Title != wantTitle || info.Artist != wantArtist || info.Album != wantAlbum {
		t.Fatalf("修复后标签不符：title=%q artist=%q album=%q", info.Title, info.Artist, info.Album)
	}

	// 第二个实例强制走磁盘缓存：验证落盘的是修复后的繁体文本
	cached := NewCachedTagger(cacheDir).Lookup(abs)
	if cached == nil {
		t.Fatal("磁盘缓存命中时不应返回 nil")
	}
	if cached.Title != wantTitle || cached.Artist != wantArtist || cached.Album != wantAlbum {
		t.Fatalf("磁盘缓存回读标签不符：title=%q artist=%q album=%q", cached.Title, cached.Artist, cached.Album)
	}
}
