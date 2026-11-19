// 本文件负责音频标签文本的编码修复：
// 部分中文/日文音频的 ID3 帧声明编码与实际写入字节不一致（声明 ISO-8859-1 或 UTF-8，
// 实际写的是 GBK/GB2312、Big5 或 EUC-JP），dhowden/tag 会按声明解码，得到 Latin-1 乱码
// （如 "ÆßÉ«³±ÒôÉç"）、非法 UTF-8 字节（JSON 序列化后显示 "����"）或 Big5 乱码。
// 这里在标签写入缓存前做一次保守的还原，只修正展示数据，不改源文件。
//
// 除了「修复成什么」，本文件还对外提供分析结果（TagAnalysis）：
// 哪些候选编码可用、各自的可信度如何、是否属于无法判定需要人工抉择的情况。
// 标签修复工具（internal/tagfix）依赖这份分析决定哪些字段可以自动写入。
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
	"math"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

// 分析结果的四种分级：修复工具按分级决定「自动写入 / 留给人工抉择 / 跳过」。
const (
	// TagClean 表示原文正常，无需任何处理。
	TagClean = "clean"
	// TagAuto 表示判定唯一且可信，可以自动修复。
	TagAuto = "auto"
	// TagReview 表示存在候选但无法判定（如 GB18030 与 Big5 都成立且分数接近），
	// 或候选可信度不足，必须由人工抉择，工具不得自动写入。
	TagReview = "review"
	// TagBroken 表示标签字节本身已损坏（含替换符/私用区/控制字符），无法恢复。
	TagBroken = "broken"
)

// TagCandidate 是一个候选解码结果，供人工抉择时展示。
// 字段全部导出并带 JSON 标签：Web 工具接口会原样序列化给前端。
type TagCandidate struct {
	Encoding       string  `json:"encoding"`       // 编码来源："gb18030" 或 "big5"
	Text           string  `json:"text"`           // 解码后的文本
	CommonHanRatio float64 `json:"commonHanRatio"` // 常用汉字占比，用于判断可信度
	Acceptable     bool    `json:"acceptable"`     // 是否达到当前门槛（未达标的候选也可能是正确答案）
}

// TagAnalysis 是单个标签字段的分析结果。
type TagAnalysis struct {
	Kind       string         `json:"kind"`                 // 分级：clean/auto/review/broken
	Fixed      string         `json:"fixed"`                // 按现有规则应展示的文本（clean/review 时可能是原文）
	Reason     string         `json:"reason,omitempty"`     // 分级原因，供报告与前端说明
	Candidates []TagCandidate `json:"candidates,omitempty"` // 候选解码结果（可能为空）
}

// repairTagText 尝试把被误当作 ISO-8859-1/UTF-8 解码的标签文本还原为正确文本。
// 本函数只负责"展示时用哪个值"，行为与历史版本保持一致：
// 返回 analysis.Fixed（判定为 review/broken 时通常是原文）。
// 需要区分"自动修复"与"需人工抉择"的调用方应直接使用 AnalyzeTagText。
//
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
	return AnalyzeTagText(s).Fixed
}

// AnalyzeTagText 分析一个标签字段的编码情况并给出分级结果。
// 返回的 Fixed 与 repairTagText 完全一致（保证展示行为不变），
// Kind 则额外区分 auto（可自动写入）/ review（需人工抉择）/ broken（不可恢复）。
func AnalyzeTagText(s string) TagAnalysis {
	// 空串无需处理
	if s == "" {
		return TagAnalysis{Kind: TagClean, Fixed: s}
	}

	// 路径 2：非法 UTF-8 说明字节不是按声明编码写入的。
	// 先处理 ID3v1 的 30 字节字段截断 UTF-8（只缺尾部字符），再尝试候选编码
	if !utf8.ValidString(s) {
		if text, ok := decodeTruncatedUTF8([]byte(s)); ok {
			// 截断 UTF-8 的正文里若混有控制字节，说明字节本身还有噪声，
			// 不能自动写入，交给人工确认
			if hasControlBytes([]byte(text)) {
				return TagAnalysis{Kind: TagReview, Fixed: s, Reason: "ID3v1 字段含控制字符，需人工确认"}
			}
			return TagAnalysis{Kind: TagAuto, Fixed: text, Reason: "ID3v1 字段截断的 UTF-8 字节"}
		}
		return analyzeEncodedBytes([]byte(s), TagAnalysis{Kind: TagClean, Fixed: s}, "非法 UTF-8 字节")
	}

	// 路径 1：只有全部字符都落在 Latin-1 范围（U+0000–U+00FF）时，
	// 才能把字符串无损还原成原始字节；否则说明是真正的多字节文本，
	// 按是否含替换符/私用区/控制字符区分 clean 与 broken
	b, ok := latin1Bytes(s)
	if !ok {
		return cleanOrBroken(s)
	}

	// 路径 3：还原出的字节是合法 UTF-8 且含汉字，说明原文就是 UTF-8 中文，
	// 直接返回；这条必须在候选解码之前，否则会被二次解码成 "浜茬埍"
	if utf8.Valid(b) {
		if text := string(b); containsHan(text) {
			// 控制字节（如 BEL）常来自拷贝/截断噪声，含控制字符时不自动写入
			if hasControlBytes(b) {
				return TagAnalysis{Kind: TagReview, Fixed: s, Reason: "标签含控制字符，需人工确认"}
			}
			return TagAnalysis{Kind: TagAuto, Fixed: text, Reason: "声明 ISO-8859-1、实际是 UTF-8 中文"}
		}
	}

	// 路径 1/2 共用：按高位字节分布选择短标签规则或长序列的编码判定
	return analyzeEncodedBytes(b, TagAnalysis{Kind: TagClean, Fixed: s}, "Latin-1 乱码字节")
}

// analyzeEncodedBytes 对"原始字节不是 UTF-8、而是某种本地编码"的标签做候选解码，
// 并据此给出分级：
//   - 去掉 ID3v1 字段尾部的 NUL/空格填充；
//   - 高位字节（>= 0x80）少于 2 个：不可能构成汉字/假名，直接按 clean/broken 返回；
//   - 连续高位字节 >= 4：强信号，走完整的 GB18030/Big5 候选判定（非严格门槛）；
//   - 其余（Big5 的尾部字节常落在 ASCII 区，连续高位字节可能只有 1–3 个）：
//     先走短标签窄规则，再走带常用字占比门槛的严格候选判定。
func analyzeEncodedBytes(b []byte, base TagAnalysis, reason string) TagAnalysis {
	trimmed := bytes.TrimRight(b, "\x00 ")
	if countHighBytes(trimmed) < 2 {
		return brokenOrClean(base)
	}

	// 两种编码都试一遍，供后续判定与人工抉择展示
	gbk, gbkOK, big5, big5OK := decodePair(trimmed)
	strict := maxHighByteRun(trimmed) < 4
	// 控制字节（BEL 等）不属于可展示文本，视为字节噪声：
	// 候选会清洗掉这些字符供人工选用，但不允许工具自动写入
	dirty := hasControlBytes(trimmed)
	cands := buildCandidates(gbk, gbkOK, big5, big5OK, strict, countHighBytes(trimmed))
	result := TagAnalysis{Candidates: cands}

	// 短标签窄规则：命中即视为唯一可信结果（与历史 repairTagText 行为一致）
	if strict && !dirty {
		if text, ok := decodeShortText(trimmed); ok {
			result.Kind = TagAuto
			result.Fixed = text
			result.Reason = reason + "（短标签窄规则）"
			return result
		}
	}

	// 长序列或短标签兜底：按常用字占比在 GB18030 与 Big5 之间选择
	chosen, chosenOK, ambiguous := chooseEncoding(gbk, gbkOK, big5, big5OK, strict)
	switch {
	case chosenOK && !ambiguous:
		// 候选在解码时已清洗控制字符，编码方向唯一时可直接采用
		result.Kind = TagAuto
		result.Fixed = chosen
		result.Reason = reason + "（候选编码判定唯一）"
	case chosenOK && ambiguous:
		// 两种编码都可信且分数接近：保留既有猜测用于展示，但标记为需人工抉择，
		// 工具不得据此自动写入源文件
		result.Kind = TagReview
		result.Fixed = chosen
		result.Reason = reason + "（GB18030 与 Big5 均可信，需人工确认）"
	case len(cands) > 0:
		// 有候选但都未达到门槛：不自动修复，交给人工判断
		result.Kind = TagReview
		result.Fixed = base.Fixed
		result.Reason = reason + "（候选可信度不足，需人工确认）"
	default:
		// 没有任何像中文/日文的候选：按原文是否损坏区分 clean 与 broken
		return brokenOrClean(base)
	}
	return result
}

// decodePair 分别用 GB18030 与 Big5 解码同一段字节，并返回清洗后的结果。
// ok=false 表示该编码解码失败或结果含替换符/私用区，不能作为候选。
func decodePair(b []byte) (gbk string, gbkOK bool, big5 string, big5OK bool) {
	gbkOut, gbkErr := simplifiedchinese.GB18030.NewDecoder().Bytes(b)
	gbk, gbkOK = cleanCandidate(string(gbkOut), gbkErr)
	big5Out, big5Err := traditionalchinese.Big5.NewDecoder().Bytes(b)
	big5, big5OK = cleanCandidate(string(big5Out), big5Err)
	return gbk, gbkOK, big5, big5OK
}

// buildCandidates 构造供人工抉择展示的候选列表：
//   - 只收录"像中文/日文"的结果，过滤掉西文误判产生的结果
//     （如 Müller 的字节按 GB18030 恰好解出 2 个生僻汉字，不能进入抉择清单）；
//   - accept 标注该候选是否达到当前门槛，未达标者仍展示（可能是正确答案，
//     例如常用字占比只有 33% 但确实是歌手名 藍又時）。
func buildCandidates(gbk string, gbkOK bool, big5 string, big5OK bool, strict bool, highBytes int) []TagCandidate {
	cands := make([]TagCandidate, 0, 2)
	add := func(enc, text string) {
		// 候选必须"看起来像中文/日文"，否则只会给人工抉择制造噪声
		if !candidateEligible(text, highBytes) {
			return
		}
		cands = append(cands, TagCandidate{
			Encoding:       enc,
			Text:           text,
			CommonHanRatio: commonHanRatio(text),
			Acceptable:     textAcceptable(text, strict),
		})
	}
	// GB18030 候选：允许纯假名的日文标签（汉字数可为 0）
	if gbkOK {
		add("gb18030", gbk)
	}
	// Big5 候选：繁体中文
	if big5OK {
		add("big5", big5)
	}
	return cands
}

// candidateEligible 判断一个解码结果是否值得列入人工抉择清单：
//   - 含全角假名（日文标签）；
//   - 常用汉字占比 >= 60%（正常中文）；
//   - 或"全部非 ASCII 字符都是汉字"、原始高位字节 >= 3 且常用字占比 >= 30%：
//     覆盖纯汉字但常用字占比偏低的繁体候选（藍又時 / 霆鋒 / 鋼琴），
//     同时排除只有 2 个高位字节的西文巧合映射（Müller 的 M黮ler & S鰄ne）
//     与几乎全是生僻字的错误解码（Big5 字节按 GBK 解出的 芅衱媆，占比 0）。
func candidateEligible(text string, highBytes int) bool {
	if containsKana(text) {
		return true
	}
	ratio := commonHanRatio(text)
	if ratio >= 0.6 {
		return true
	}
	return highBytes >= 3 && ratio >= 0.3 && hasEnoughHan(text) && countHan(text) == countNonASCII(text)
}

// chooseEncoding 复刻历史 decodeBestText 的判定优先级，并额外报告是否处于"平局"：
//   - 日文假名优先：GB18030 解出全角假名时直接采用；
//   - 只有一方可用时采用该方，但仍要通过 textAcceptable 门槛；
//   - 两方都可用时按常用字占比打分，明显更高的一方胜出；
//   - 分数接近时沿用"优先 GB18030"的既有行为，同时把 ambiguous 置为 true，
//     供工具标记为需人工抉择（展示行为保持不变）。
func chooseEncoding(gbk string, gbkOK bool, big5 string, big5OK bool, strict bool) (string, bool, bool) {
	// 日文优先：GB18030 能正确解出全角假名（本库的 EUC-JP 标签属于此类），
	// 此时即使汉字很少也接受，例如 "さくら～あなたに出会えてよかった～"
	if gbkOK && containsKana(gbk) {
		return gbk, true, false
	}

	gbkAccept := gbkOK && textAcceptable(gbk, strict)
	big5Accept := big5OK && textAcceptable(big5, strict)

	// 一方不可用（解码失败、含 PUA/中间替换符）：采用另一方，
	// 严格模式还要求结果含足够汉字、常用字占比达标
	if gbkOK && !big5OK {
		if gbkAccept {
			return gbk, true, false
		}
		return "", false, false
	}
	if !gbkOK && big5OK {
		if big5Accept {
			return big5, true, false
		}
		return "", false, false
	}
	if !gbkOK && !big5OK {
		return "", false, false
	}

	// 两方都可用：用"常用汉字占比"打分。
	// Big5 字节按 GBK 解码常得到生僻字（如 臸猭珆隔），而正确一方的汉字
	// 多落在 GB2312 常用区；占比明显更高的一方胜出。
	// 严格模式下即便分数领先，也要通过 textAcceptable 的汉字数量/占比门槛，
	// 避免 "ÆØÅ" 这类只有 1 个巧合汉字的西文被采纳
	gbkRatio, big5Ratio := commonHanRatio(gbk), commonHanRatio(big5)
	switch {
	case big5Ratio >= 0.8 && gbkRatio < 0.6:
		if !big5Accept {
			return "", false, false
		}
		return big5, true, false
	case gbkRatio >= 0.8 && big5Ratio < 0.6:
		if !gbkAccept {
			return "", false, false
		}
		return gbk, true, false
	case big5Ratio >= gbkRatio+0.25:
		if !big5Accept {
			return "", false, false
		}
		return big5, true, false
	}

	// 分数接近：沿用既有行为优先用 GB18030；只有双方都达到门槛且差距严格小于 0.25
	// 时才视为"平局"，因为差距达到 0.25 已属于明显偏向（如 爱的供养 1.0 vs 乾腔鼎欱 0.75）
	if gbkAccept && big5Accept && math.Abs(gbkRatio-big5Ratio) < 0.25 {
		return gbk, true, true
	}
	if gbkAccept {
		return gbk, true, false
	}
	if big5Accept {
		return big5, true, false
	}
	return "", false, false
}

// brokenOrClean 在"没有可用候选"时区分三种情形：
//   - 原文正常 → clean；
//   - 仅含控制字符（无替换符/私用区）→ 可确定地清除噪声，归为 auto；
//   - 含替换符/私用区，或清除后为空 → 字节已损坏（broken）。
func brokenOrClean(base TagAnalysis) TagAnalysis {
	return classifyPlainText(base, base.Fixed)
}

// cleanOrBroken 对"未进入候选解码流程"的原文做同样的区分，
// 用于原文本身就是合法多字节文本（无需按 Latin-1 还原）的情况。
func cleanOrBroken(s string) TagAnalysis {
	return classifyPlainText(TagAnalysis{}, s)
}

// classifyPlainText 对一个已经不涉及编码歧义的文本做最终分级：
// 控制字符是确定的噪声，可以安全删除；替换符/私用区则说明字节不可恢复。
func classifyPlainText(base TagAnalysis, s string) TagAnalysis {
	if !looksBroken(s) {
		base.Kind = TagClean
		base.Fixed = s
		return base
	}
	// 只含控制字符（不含替换符/私用区）时，删除噪声是确定操作，可自动修复
	if !hasReplacementOrPUA(s) {
		if cleaned := stripControlChars(s); cleaned != "" && !looksBroken(cleaned) {
			base.Kind = TagAuto
			base.Fixed = cleaned
			base.Reason = "清除标签中的控制字符"
			return base
		}
	}
	base.Kind = TagBroken
	base.Fixed = s
	base.Reason = "标签字节已损坏，无法恢复"
	return base
}

// looksBroken 判断文本是否明显损坏：
// 含 U+FFFD 替换符、私用区字符，或除制表符外的控制字符，都说明原始字节不可用。
func looksBroken(s string) bool {
	if hasReplacementOrPUA(s) {
		return true
	}
	for _, r := range s {
		// 换行/制表符在标签里罕见但可能合法，只有其余控制字符视为损坏
		if isControlRune(r) {
			return true
		}
	}
	return false
}

// hasReplacementOrPUA 判断文本是否含替换符（U+FFFD）或私用区字符（U+E000–U+F8FF）。
// 两类字符都说明解码结果无法映射到真实字符，不能靠清洗控制字符恢复。
func hasReplacementOrPUA(s string) bool {
	for _, r := range s {
		if r == utf8.RuneError || (r >= 0xE000 && r <= 0xF8FF) {
			return true
		}
	}
	return false
}

// isControlRune 判断字符是否为需要清除的控制字符（制表符/换行/回车保留）。
func isControlRune(r rune) bool {
	if r < 0x20 {
		return r != '\t' && r != '\n' && r != '\r'
	}
	return r >= 0x7F && r <= 0x9F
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
	// 清洗控制字符：候选是「可供用户直接选用的目标文本」，
	// 若保留 BEL 等噪声，写回后会再次被判为损坏
	trimmed = stripControlChars(trimmed)
	if trimmed == "" {
		return "", false
	}
	return trimmed, true
}

// stripControlChars 删除文本中的控制字符（制表符/换行/回车保留）：
// 标签里的 BEL（0x07）等通常是拷贝或截断留下的噪声，不属于可展示内容。
func stripControlChars(s string) string {
	return strings.Map(func(r rune) rune {
		if isControlRune(r) {
			return -1
		}
		return r
	}, s)
}

// hasControlBytes 判断原始字节中是否含控制字节（0x00–0x1F、0x7F，制表符/换行/回车除外）。
// 用于避免短标签窄规则把混入噪声的字节当成可信文本（候选解码本身会清洗控制字符）。
func hasControlBytes(b []byte) bool {
	for _, x := range b {
		if (x < 0x20 && x != '\t' && x != '\n' && x != '\r') || x == 0x7F {
			return true
		}
	}
	return false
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

// countNonASCII 统计非 ASCII 且非空白的字符数量：
// 用于判断候选是否"全部非 ASCII 字符都是汉字"。
func countNonASCII(s string) int {
	n := 0
	for _, r := range s {
		if r >= utf8.RuneSelf && !unicode.IsSpace(r) {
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
