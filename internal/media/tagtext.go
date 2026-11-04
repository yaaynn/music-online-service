// 本文件负责音频标签文本的编码修复：
// 部分中文音频的 ID3 帧声明编码与实际写入字节不一致（声明 ISO-8859-1 或 UTF-8，
// 实际写的是 GBK/GB2312），dhowden/tag 会按声明解码，得到 Latin-1 乱码
// （如 "ÆßÉ«³±ÒôÉç"）或非法 UTF-8 字节（JSON 序列化后显示 "����"）。
// 这里在标签写入缓存前做一次保守的 GB18030 还原，只修正展示数据，不改源文件。
package media

import (
	"bytes"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// repairTagText 尝试把被误当作 ISO-8859-1/UTF-8 解码的标签文本还原为正确中文。
// 处理三条乱码来源：
//  1. ID3 帧声明 ISO-8859-1 但内容是 GBK：tag 库把每个字节直接映射为 U+00xx，
//     字符串本身是合法 UTF-8，需要先按 Latin-1 无损还原字节，再按 GB18030 解码；
//  2. ID3 帧声明 UTF-8 但内容是 GBK：tag 库原样返回非法 UTF-8 字节，
//     可直接对原始字节做 GB18030 解码；
//  3. ID3 帧声明 ISO-8859-1 但内容其实是 UTF-8 中文：还原出的字节本身是合法
//     UTF-8，若按 GBK 解码会得到 "浜茬埍" 这类二次乱码，必须优先按 UTF-8 解释。
//
// 为避免把正常西文误判成 GBK（例如 Müller、Raphaël、Café 这类重音字母），
// 修复采用保守门槛：连续 2 个以上高位字节才可能是 GBK 汉字；包含多个汉字时
// 要求连续 4 个以上高位字节（约 2 个连续汉字），且解码结果含至少 2 个汉字、
// 汉字占非 ASCII 可见字符的 40% 以上；只含 1 个汉字的短标签还需通过
// "含 ASCII 字母 + GBK 字节回环一致"校验。不满足条件时原样返回。
func repairTagText(s string) string {
	// 空串无需处理
	if s == "" {
		return s
	}

	// 路径 2：非法 UTF-8 说明字节不是按声明编码写入的。
	// 先处理 ID3v1 的 30 字节字段截断 UTF-8（只缺尾部字符），再尝试 GB18030
	if !utf8.ValidString(s) {
		if text, ok := decodeTruncatedUTF8([]byte(s)); ok {
			return text
		}
		if repaired, ok := decodeGB18030Text([]byte(s)); ok {
			return repaired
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
	// 直接返回；这条必须在 GBK 尝试之前，否则会被二次解码成 "浜茬埍"
	if utf8.Valid(b) {
		if text := string(b); containsHan(text) {
			return text
		}
	}

	// 连续高位字节不足 2 个：不可能是 GBK 汉字序列（正常西文重音字母通常只有 1 个），放弃
	run := maxHighByteRun(b)
	if run < 2 {
		return s
	}

	// 连续 4 个以上高位字节（约 2 个及以上连续汉字）：按常规中文可信度判定
	if run >= 4 {
		if repaired, ok := decodeGB18030Text(b); ok {
			return repaired
		}
		return s
	}

	// 连续 2–3 个高位字节只够 1 个汉字：走单字窄规则（MCÃÎ → MC梦、
	// BlueBrand 2¼… → 2辑）。必须同时满足“含 ASCII 字母”和“GBK 字节回环一致”，
	// 以排除 ÆØÅ 这类全高位字节的拉丁字母以及 Big5/Shift-JIS 的巧合映射
	if repaired, ok := decodeSingleHanText(b); ok {
		return repaired
	}
	return s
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
	// 纯 ASCII 不含高位字节，不可能是 GBK 乱码
	if !hasHigh {
		return nil, false
	}
	return b, true
}

// containsHan 判断字符串是否至少包含一个汉字：
// 用于识别"字节本身是 UTF-8 中文"的情况，此时无需再尝试 GBK 解码。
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
// 用于区分"GBK 汉字连续乱码"与"西文零散重音字母"。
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

// decodeGB18030Text 把原始字节按 GB18030（GBK/GB2312 的超集）解码；
// 解码失败或结果不像中文时返回 false，保证不把其他编码/正常文本误转换。
//
// 注意 x/text 的 GB18030 解码器对无法映射的字节会用 U+FFFD 顶替而不是返回错误：
//   - 替换符只出现在尾部时，通常是 ID3v1 字段 30 字节截断留下的残缺汉字，
//     裁掉替换符后按剩余中文判定即可（丢一个被截断的尾字符，好过整段乱码）；
//   - 替换符出现在中间时说明字节流并非 GBK（可能是 Shift-JIS/Big5 等），
//     此时放弃修复，避免把其他编码转成另一段乱码。
func decodeGB18030Text(b []byte) (string, bool) {
	out, err := simplifiedchinese.GB18030.NewDecoder().Bytes(b)
	if err != nil {
		return "", false
	}
	s := string(out)
	// 含替换符：只允许出现在尾部，裁掉后再判定
	if strings.ContainsRune(s, utf8.RuneError) {
		trimmed := strings.TrimRight(s, string(utf8.RuneError))
		// 裁掉后仍含替换符（说明错误在中间）或没有中文时，放弃修复
		if trimmed == "" || strings.ContainsRune(trimmed, utf8.RuneError) || !hasEnoughHan(trimmed) {
			return "", false
		}
		return trimmed, true
	}
	if !hasEnoughHan(s) {
		return "", false
	}
	return s, true
}

// hasEnoughHan 判断解码结果的中文可信度：至少 2 个汉字，
// 且汉字数量不少于非 ASCII 可见字符的 40%（空格不计）。
// 该门槛用于拒绝"西文重音字母恰好能按 GBK 解码出个别汉字"的误判场景。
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

// countHan 统计字符串中的汉字数量，供单字短标签的窄规则使用。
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
// 用于单字窄规则，排除 ÆØÅ 这类纯高位字节的拉丁字母组合。
func hasASCIILetter(b []byte) bool {
	for _, x := range b {
		if (x >= 'A' && x <= 'Z') || (x >= 'a' && x <= 'z') {
			return true
		}
	}
	return false
}

// decodeSingleHanText 处理只含 1 个汉字的短标签（如 "MCÃÎ" → "MC梦"）：
// 要求原文含 ASCII 字母，且解码结果重新按 GB18030 编码后与原始字节完全一致
// （字节级回环）。回环校验可排除 Big5/Shift-JIS 等编码的巧合映射，
// 因为这些编码的字节重新按 GBK 编码通常无法原样还原。
func decodeSingleHanText(b []byte) (string, bool) {
	// 无 ASCII 字母时不处理：ÆØÅ 这类全高位字节的拉丁文本不应被当作 GBK
	if !hasASCIILetter(b) {
		return "", false
	}
	out, err := simplifiedchinese.GB18030.NewDecoder().Bytes(b)
	if err != nil {
		return "", false
	}
	s := string(out)
	// 含替换符说明字节流不完整或并非 GBK，不做单字修复
	if strings.ContainsRune(s, utf8.RuneError) {
		return "", false
	}
	// 必须恰好 1 个汉字，多汉字场景交给常规路径
	if countHan(s) != 1 {
		return "", false
	}
	// 字节回环：重新编码结果必须与原始字节完全一致
	enc, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(s))
	if err != nil || !bytes.Equal(enc, b) {
		return "", false
	}
	return s, true
}
