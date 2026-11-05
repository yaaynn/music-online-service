// 本文件负责音频标签文本的编码修复：
// 部分中文/日文音频的 ID3 帧声明编码与实际写入字节不一致（声明 ISO-8859-1 或 UTF-8，
// 实际写的是 GBK/GB2312、Big5 或 EUC-JP），dhowden/tag 会按声明解码，得到 Latin-1 乱码
// （如 "ÆßÉ«³±ÒôÉç"）、非法 UTF-8 字节（JSON 序列化后显示 "����"）或 Big5 乱码。
// 这里在标签写入缓存前做一次保守的还原，只修正展示数据，不改源文件。
//
// 候选编码与判定顺序：
//  1. UTF-8 优先：字节本身是合法 UTF-8 中文时不走其他解码，避免二次乱码（浜茬埍）；
//  2. GB18030：覆盖简体中文；结果含全角假名时视为日文（本库的 EUC-JP 标签恰好能被
//     GB18030 正确解码，如 さくら / キミの隣で / エウテルペ）；
//  3. Big5：覆盖繁体中文（王心凌 - 睫毛彎彎、魔法咪路咪路、雪花的快樂 等）；
//  4. 两者都可用时，用"常用汉字占比"（是否落在 GB2312 字节区）打分，
//     明显更高的一方胜出，避免把 Big5 误当 GBK 或反之。
package media

import (
	"bytes"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

// repairTagText 尝试把被误当作 ISO-8859-1/UTF-8 解码的标签文本还原为正确文本。
// 处理四条乱码来源：
//  1. ID3 帧声明 ISO-8859-1 但内容是 GBK/Big5：tag 库把每个字节直接映射为 U+00xx，
//     字符串本身是合法 UTF-8，需要先按 Latin-1 无损还原字节，再按候选编码解码；
//  2. ID3 帧声明 UTF-8 但内容是 GBK/Big5：tag 库原样返回非法 UTF-8 字节，
//     可直接对原始字节做候选解码；
//  3. ID3 帧声明 ISO-8859-1 但内容其实是 UTF-8 中文：还原出的字节本身是合法
//     UTF-8，若按 GBK 解码会得到 "浜茬埍" 这类二次乱码，必须优先按 UTF-8 解释；
//  4. ID3v1 字段固定 30 字节，多字节字符可能被从中间截断，允许裁掉尾部残缺字符。
//
// 为避免把正常西文误判成中文（例如 Müller、Raphaël、Café 这类重音字母），
// 修复采用保守门槛：连续高位字节不足 2 个时放弃；连续 2–3 个高位字节的短标签
// 仅在"单字节对且解码为常用汉字"或"含 ASCII 字母且常用字占比 >= 60%"时接受；
// 长序列还要求解码结果含至少 2 个汉字、汉字占非 ASCII 可见字符的 40% 以上
// （纯假名的日文标签除外）。不满足条件时原样返回。
func repairTagText(s string) string {
	// 空串无需处理
	if s == "" {
		return s
	}

	// 路径 2：非法 UTF-8 说明字节不是按声明编码写入的。
	// 先处理 ID3v1 的 30 字节字段截断 UTF-8（只缺尾部字符），再尝试候选编码
	if !utf8.ValidString(s) {
		if text, ok := decodeTruncatedUTF8([]byte(s)); ok {
			return text
		}
		if text, ok := repairEncodedBytes([]byte(s)); ok {
			return text
		}
		return s
	}

	// 路径 1：只有全部字符都落在 Latin-1 范围（U+0000–U+00FF）时，
	// 才能把字符串无损还原成原始字节；否则说明是真正的多字节文本，无需修复
	b, ok := latin1Bytes(s)
	if !ok {
		return s
	}

	// 路径 3：还原出的字节是合法 UTF-8 且含汉字，说明原文就是 UTF-8 中文，
	// 直接返回；这条必须在候选解码之前，否则会被二次解码成 "浜茬埍"
	if utf8.Valid(b) {
		if text := string(b); containsHan(text) {
			return text
		}
	}

	// 路径 1/2 共用：按高位字节分布选择短标签规则或长序列的编码判定
	if text, ok := repairEncodedBytes(b); ok {
		return text
	}
	return s
}

// repairEncodedBytes 对"原始字节不是 UTF-8、而是某种本地编码"的标签做候选解码：
//   - 去掉 ID3v1 字段尾部的 NUL/空格填充；
//   - 高位字节（>= 0x80）少于 2 个：不可能构成汉字/假名，直接放弃（西文重音字母多为单个）；
//   - 连续高位字节 >= 4：强信号，走完整的 GB18030/Big5 候选判定；
//   - 其余（Big5 的尾部字节常落在 ASCII 区，连续高位字节可能只有 1–3 个）：
//     先走短标签窄规则，再走带常用字占比门槛的严格候选判定，避免误伤 Müller 这类西文。
func repairEncodedBytes(b []byte) (string, bool) {
	trimmed := bytes.TrimRight(b, "\x00 ")
	if countHighBytes(trimmed) < 2 {
		return "", false
	}
	if maxHighByteRun(trimmed) >= 4 {
		return decodeBestText(trimmed, false)
	}
	if text, ok := decodeShortText(trimmed); ok {
		return text, true
	}
	return decodeBestText(trimmed, true)
}

// countHighBytes 统计高位字节（>= 0x80）数量：
// Big5 的尾字节允许落在 0x40–0x7E，连续高位字节长度不可靠，需要按数量兜底。
func countHighBytes(b []byte) int {
	n := 0
	for _, x := range b {
		if x >= 0x80 {
			n++
		}
	}
	return n
}

// latin1Bytes 把字符串按 Latin-1（ISO-8859-1）逐字符还原成原始字节：
// 仅当字符串中所有字符都 <= U+00FF 且至少有一个高位字节（>= 0x80）时返回成功；
// 含真正的多字节字符时返回 false，调用方保持原文不变。
func latin1Bytes(s string) ([]byte, bool) {
	b := make([]byte, 0, len(s))
	hasHigh := false
	for _, r := range s {
		// 超出 Latin-1 范围：不是逐字节映射产生的乱码，不能按单字节还原
		if r > 0xFF {
			return nil, false
		}
		if r >= 0x80 {
			hasHigh = true
		}
		b = append(b, byte(r))
	}
	// 纯 ASCII 不含高位字节，不可能是编码乱码
	if !hasHigh {
		return nil, false
	}
	return b, true
}

// containsHan 判断字符串是否至少包含一个汉字：
// 用于识别"字节本身是 UTF-8 中文"的情况，此时无需再尝试其他编码解码。
func containsHan(s string) bool {
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			return true
		}
	}
	return false
}

// decodeTruncatedUTF8 处理 ID3v1 标签的典型情况：字段固定 30 字节，
// 中文字符被从中间截断，导致尾部残留 1–3 个不完整 UTF-8 字节。
// 先去掉字段末尾的 NUL/空格填充，再最多裁掉 3 个尾部字节尝试解码；
// 只有当剩余前缀是合法 UTF-8 且含汉字时才返回，避免把 GBK 等编码误认成截断 UTF-8。
func decodeTruncatedUTF8(b []byte) (string, bool) {
	trimmed := bytes.TrimRight(b, "\x00 ")
	for cut := 0; cut < 3 && cut < len(trimmed); cut++ {
		prefix := trimmed[:len(trimmed)-cut]
		if !utf8.Valid(prefix) {
			continue
		}
		s := string(prefix)
		if containsHan(s) {
			return s, true
		}
	}
	return "", false
}

// maxHighByteRun 返回字节序列中最长的一段连续高位字节（>= 0x80）长度；
// 用于区分"多字节文本连续乱码"与"西文零散重音字母"。
func maxHighByteRun(b []byte) int {
	maxRun, cur := 0, 0
	for _, x := range b {
		if x >= 0x80 {
			cur++
			if cur > maxRun {
				maxRun = cur
			}
			continue
		}
		cur = 0
	}
	return maxRun
}

// decodeBestText 处理高位字节 >= 4 或低连续度但多高位字节的情况：分别尝试
// GB18030 与 Big5，再按"假名优先、常用字占比"的规则选出更可信的一方。
// strict=true 时要求最终结果至少含 2 个汉字且常用字占比 >= 60%，
// 用于 Big5 尾字节落在 ASCII 区（连续高位字节不足 4）的兜底判定，
// 避免把 Müller 这类正常西文按 GBK 解码成个别生僻汉字。
// 返回 false 表示两种编码都无法得到可信文本，调用方保持原文。
func decodeBestText(b []byte, strict bool) (string, bool) {
	gbkOut, gbkErr := simplifiedchinese.GB18030.NewDecoder().Bytes(b)
	big5Out, big5Err := traditionalchinese.Big5.NewDecoder().Bytes(b)
	gbk, gbkOK := cleanCandidate(string(gbkOut), gbkErr)
	big5, big5OK := cleanCandidate(string(big5Out), big5Err)

	// 日文优先：GB18030 能正确解出全角假名（本库的 EUC-JP 标签属于此类），
	// 此时即使汉字很少也接受，例如 "さくら～あなたに出会えてよかった～"
	if gbkOK && containsKana(gbk) {
		return gbk, true
	}

	// 一方不可用（解码失败、含 PUA/中间替换符）：采用另一方，
	// 严格模式还要求结果含足够汉字、常用字占比达标
	if gbkOK && !big5OK {
		if textAcceptable(gbk, strict) {
			return gbk, true
		}
		return "", false
	}
	if !gbkOK && big5OK {
		if textAcceptable(big5, strict) {
			return big5, true
		}
		return "", false
	}
	if !gbkOK && !big5OK {
		return "", false
	}

	// 两方都可用：用"常用汉字占比"打分。
	// Big5 字节按 GBK 解码常得到生僻字（如 臸猭珆隔），而正确一方的汉字
	// 多落在 GB2312 常用区；占比明显更高的一方胜出。
	// 严格模式下即便分数领先，也要通过 textAcceptable 的汉字数量/占比门槛，
	// 避免 "ÆØÅ" 这类只有 1 个巧合汉字的西文被采纳
	gbkRatio, big5Ratio := commonHanRatio(gbk), commonHanRatio(big5)
	switch {
	case big5Ratio >= 0.8 && gbkRatio < 0.6:
		if !textAcceptable(big5, strict) {
			return "", false
		}
		return big5, true
	case gbkRatio >= 0.8 && big5Ratio < 0.6:
		if !textAcceptable(gbk, strict) {
			return "", false
		}
		return gbk, true
	case big5Ratio >= gbkRatio+0.25:
		if !textAcceptable(big5, strict) {
			return "", false
		}
		return big5, true
	}

	// 分数接近时保持既有行为优先用 GB18030；GBK 结果不达标时再退回 Big5
	if textAcceptable(gbk, strict) {
		return gbk, true
	}
	if textAcceptable(big5, strict) {
		return big5, true
	}
	return "", false
}

// textAcceptable 判断候选解码结果是否达到采用门槛：
// 非严格模式只要求"至少 2 个汉字且汉字占比 >= 40%"（hasEnoughHan）；
// 严格模式（低连续高位字节的兜底路径）额外要求常用字占比 >= 60%。
func textAcceptable(s string, strict bool) bool {
	if !hasEnoughHan(s) {
		return false
	}
	return !strict || commonHanRatio(s) >= 0.6
}

// cleanCandidate 清洗候选解码结果：
//   - 解码器返回错误 → 不可用；
//   - 只允许替换符出现在尾部（ID3v1 30 字节截断留下的残缺字符），裁掉后返回；
//   - 中间含替换符、含私用区（PUA）字符时视为错误解码，直接拒绝。
func cleanCandidate(s string, err error) (string, bool) {
	if err != nil {
		return "", false
	}
	trimmed := strings.TrimRight(s, string(utf8.RuneError))
	if strings.ContainsRune(trimmed, utf8.RuneError) || containsPrivateUse(trimmed) {
		return "", false
	}
	if trimmed == "" {
		return "", false
	}
	return trimmed, true
}

// decodeShortText 处理连续高位字节 2–3 的短标签（GBK/GB2312 环境下最常见）：
//   - 整个标签就是一个双字节字符（如 "梦" 的 GBK 字节 C3 CE）：允许无 ASCII 字母；
//   - 其余情况要求含 ASCII 字母，且解码结果的常用汉字占比 >= 60%；
//     用于放过 MC梦 / 梁靜茹，拒绝 ÆØÅ、Müller、ÀÖÜx 这类拉丁文本的巧合映射。
func decodeShortText(b []byte) (string, bool) {
	trimmed := bytes.TrimRight(b, "\x00 ")
	out, err := simplifiedchinese.GB18030.NewDecoder().Bytes(trimmed)
	if err != nil {
		return "", false
	}
	s := string(out)
	// 含替换符/私用区说明字节流不完整或并非 GBK，不做短标签修复
	if strings.ContainsRune(s, utf8.RuneError) || containsPrivateUse(s) {
		return "", false
	}
	han := countHan(s)
	if han == 0 {
		return "", false
	}
	ratio := commonHanRatio(s)
	// 单独一个双字节字符：标签本身就是一个汉字（如 "梦"）
	if len(trimmed) == 2 && han == 1 && ratio == 1.0 {
		return s, true
	}
	// 其余短标签必须含 ASCII 字母且常用字占比过半，避免误判西文
	if !hasASCIILetter(trimmed) || ratio < 0.6 {
		return "", false
	}
	return s, true
}

// containsKana 判断字符串是否含全角平假名/片假名（U+3040–U+30FF）：
// 半角片假名（U+FF66–FF9D）不算，避免把 Big5 字节按 Shift-JIS 解出的
// "ﾁﾂｾ..." 误判成日文。
func containsKana(s string) bool {
	for _, r := range s {
		if r >= 0x3040 && r <= 0x30FF {
			return true
		}
	}
	return false
}

// containsPrivateUse 判断字符串是否含私用区字符（U+E000–U+F8FF）：
// 解码器把无法映射的字节落进私用区时，说明编码选错了（如 Big5 字节按 GBK 解码）。
func containsPrivateUse(s string) bool {
	for _, r := range s {
		if r >= 0xE000 && r <= 0xF8FF {
			return true
		}
	}
	return false
}

// commonHanRatio 返回解码结果中"常用汉字"占全部汉字的比例：
// 常用判定采用 GB2312 字节区（GBK 编码后首字节 0xA1–0xF7、次字节 0xA1–0xFE）。
// 该比例用于在 GB18030 与 Big5 都能解码时选出正确的一方：
// 正确解码通常得到常用字，错误解码多得到生僻字（如 谅綹網 vs 謝霆鋒）。
// 没有汉字时返回 0。
func commonHanRatio(s string) float64 {
	han, common := 0, 0
	for _, r := range s {
		if !unicode.Is(unicode.Han, r) {
			continue
		}
		han++
		// 单字编码到 GBK：落在 GB2312 区间的视为常用字
		b, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(string(r)))
		if err == nil && len(b) == 2 &&
			b[0] >= 0xA1 && b[0] <= 0xF7 &&
			b[1] >= 0xA1 && b[1] <= 0xFE {
			common++
		}
	}
	if han == 0 {
		return 0
	}
	return float64(common) / float64(han)
}

// hasEnoughHan 判断解码结果的中文可信度：至少 2 个汉字，
// 且汉字数量不少于非 ASCII 可见字符的 40%（空格不计）。
// 该门槛用于拒绝"西文重音字母恰好能按 GBK 解码出个别汉字"的误判场景；
// 纯假名的日文标签由 containsKana 分支单独放行。
func hasEnoughHan(s string) bool {
	han, nonASCII := 0, 0
	for _, r := range s {
		// 空白字符不参与占比计算，避免长空格稀释比例
		if unicode.IsSpace(r) {
			continue
		}
		// 非 ASCII 字符是判断依据；ASCII 部分（英文、数字、符号）保持原样
		if r >= utf8.RuneSelf {
			nonASCII++
		}
		if unicode.Is(unicode.Han, r) {
			han++
		}
	}
	return han >= 2 && han*5 >= nonASCII*2
}

// countHan 统计字符串中的汉字数量，供短标签窄规则使用。
func countHan(s string) int {
	n := 0
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			n++
		}
	}
	return n
}

// hasASCIILetter 判断字节序列中是否含 ASCII 字母（A-Z/a-z）：
// 用于短标签窄规则，排除 ÆØÅ 这类纯高位字节的拉丁字母组合。
func hasASCIILetter(b []byte) bool {
	for _, x := range b {
		if (x >= 'A' && x <= 'Z') || (x >= 'a' && x <= 'z') {
			return true
		}
	}
	return false
}
