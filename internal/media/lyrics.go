// 本文件实现媒体包的歌词解析与读取（P2 任务 1）：
// 优先读取与音频同目录同名的 .lrc 文件，其次回退到音频内嵌歌词
// （dhowden/tag 的 Metadata.Lyrics，覆盖 ID3 USLT / FLAC LYRICS / MP4 ©lyr）；
// 两条来源都统一交给 ParseLRC 解析，接口契约由 handler 的
// GET /api/media/lyrics 输出。
package media

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// LyricLine 是一行歌词：Time 为秒（float64，可带小数），非同步歌词恒为 0。
type LyricLine struct {
	Time float64 `json:"time"` // 该行歌词出现的秒数
	Text string  `json:"text"` // 歌词文本（已去除首尾空白）
}

// LyricsResult 是歌词查询接口的响应体，字段名已由 API 契约锁定。
type LyricsResult struct {
	Synced      bool        `json:"synced"`                // 是否存在时间轴
	Source      string      `json:"source"`                // 歌词来源："lrc" / "embedded" / "bound" / "none"
	Lines       []LyricLine `json:"lines"`                 // 歌词行；无歌词时为空数组（不能为 null）
	Translation []LyricLine `json:"translation,omitempty"` // 翻译歌词行（仅关联歌词可能带翻译）
}

// lrcTimeRe 匹配时间标签内容：[mm:ss]、[mm:ss.xx]、[mm:ss:xx]。
// 分钟允许多位；秒 1~2 位；小数部分 1~3 位（按 10^-位数 折算为秒）。
var lrcTimeRe = regexp.MustCompile(`^(\d+):(\d{1,2})(?:[.:](\d{1,3}))?$`)

// lrcOffsetRe 匹配全局偏移标签内容：offset:+500 / offset:-500 / offset:500（毫秒）。
var lrcOffsetRe = regexp.MustCompile(`(?i)^offset:\s*([+-]?\d+)$`)

// ParseLRC 解析歌词文本，返回歌词行数组与 synced 标记：
//   - 支持 [mm:ss]、[mm:ss.xx]、[mm:ss:xx]，一行多个时间标签时该行复制到每个时间点；
//   - [offset:+/-毫秒] 对全部行做整体平移，结果小于 0 时钳为 0；
//   - [ar:][ti:][al:][by:] 等元信息行、以及存在时间轴时不含时间标签的普通行均忽略；
//   - 全文件没有任何时间标签时按纯文本处理：逐行 trim、空行与 [...] 开头的元信息行跳过、
//     synced=false、time=0；
//   - 有标签但文本为空的歌词行不返回（按"空行不返回"处理）；
//   - 最终按 time 升序稳定排序（相同时间保持原行出现顺序）。
func ParseLRC(text string) ([]LyricLine, bool) {
	// 去掉可能残留的 UTF-8 BOM，避免首个标签被 BOM 破坏
	text = strings.TrimPrefix(text, "\uFEFF")

	// 统一换行后按行处理（需求只要求 \r\n 与 \n）
	rawLines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")

	// raws 暂存未应用 offset 的原始时间，offset 可能在文件任意位置出现
	type rawLine struct {
		time float64
		text string
	}
	var raws []rawLine
	offsetMs := 0
	hasTime := false

	for _, raw := range rawLines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		tags, rest := parseLeadingTags(line)
		if len(tags) == 0 {
			// 无标签的普通行：存在时间轴时由末尾的 hasTime 分支自然忽略
			continue
		}
		for _, tag := range tags {
			if t, ok := parseTimeTag(tag); ok {
				// 时间标签存在即视为有同步歌词，即使该行没有可显示的文本
				hasTime = true
				text := strings.TrimSpace(rest)
				if text == "" {
					continue // 有标签但无文本的行按空行处理，不返回
				}
				// 同一行的多个时间标签按出现顺序各生成一条，文本相同
				raws = append(raws, rawLine{time: t, text: text})
				continue
			}
			// [offset:...] 是全局设置，后出现者覆盖先出现者
			if ms, ok := parseOffsetTag(tag); ok {
				offsetMs = ms
			}
		}
	}

	// 存在时间轴：只返回带时间标签的行，应用偏移并稳定排序
	if hasTime {
		offsetSec := float64(offsetMs) / 1000
		lines := make([]LyricLine, 0, len(raws))
		for _, r := range raws {
			t := r.time + offsetSec
			if t < 0 {
				t = 0 // 负偏移把时间推到 0 之前时钳为 0，不返回负数
			}
			lines = append(lines, LyricLine{Time: t, Text: r.text})
		}
		sort.SliceStable(lines, func(i, j int) bool { return lines[i].Time < lines[j].Time })
		return lines, true
	}

	// 全文件无时间标签：按非同步歌词逐行返回
	lines := make([]LyricLine, 0, len(rawLines))
	for _, raw := range rawLines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue // 空行不返回
		}
		// 与时间轴分支同一口径：[...] 开头的元信息/注释行不是歌词正文
		if isMetadataLine(line) {
			continue
		}
		lines = append(lines, LyricLine{Time: 0, Text: line})
	}
	return lines, false
}

// isMetadataLine 判断一行是否属于元信息/注释行：
// 以 [...] 标签开头且所有标签都不是时间标签（如 [ar:]、[ti:]、[offset:]、[Chorus]）。
// 时间轴分支与纯文本分支共用该口径，避免元信息混进歌词。
func isMetadataLine(line string) bool {
	tags, _ := parseLeadingTags(line)
	if len(tags) == 0 {
		return false
	}
	for _, tag := range tags {
		if _, ok := parseTimeTag(tag); ok {
			return false
		}
	}
	return true
}

// parseLeadingTags 提取一行开头连续的 [..] 标签内容，并返回标签之后的剩余文本。
// 例如 "[00:01.00][00:02.00]歌词" → tags=["00:01.00","00:02.00"], rest="歌词"。
func parseLeadingTags(line string) (tags []string, rest string) {
	i := 0
	for i < len(line) && line[i] == '[' {
		// 在剩余部分中查找配对的右括号；缺失右括号则停止标签扫描
		end := strings.IndexByte(line[i:], ']')
		if end < 0 {
			break
		}
		tags = append(tags, line[i+1:i+end])
		i += end + 1
	}
	return tags, line[i:]
}

// parseTimeTag 解析单个时间标签内容；不是时间标签时返回 false。
func parseTimeTag(tag string) (float64, bool) {
	m := lrcTimeRe.FindStringSubmatch(strings.TrimSpace(tag))
	if m == nil {
		return 0, false
	}
	minutes, err := strconv.Atoi(m[1])
	if err != nil {
		return 0, false
	}
	seconds, err := strconv.Atoi(m[2])
	if err != nil {
		return 0, false
	}
	t := float64(minutes*60 + seconds)
	// 小数位按 10^-位数 折算：.5 → 0.5 秒，.05 → 0.05 秒，.005 → 0.005 秒
	if m[3] != "" {
		frac, err := strconv.Atoi(m[3])
		if err != nil {
			return 0, false
		}
		t += float64(frac) / math.Pow(10, float64(len(m[3])))
	}
	return t, true
}

// parseOffsetTag 解析 [offset:±毫秒] 标签内容；不是 offset 标签时返回 false。
func parseOffsetTag(tag string) (int, bool) {
	m := lrcOffsetRe.FindStringSubmatch(strings.TrimSpace(tag))
	if m == nil {
		return 0, false
	}
	ms, err := strconv.Atoi(m[1])
	if err != nil {
		return 0, false
	}
	return ms, true
}

// Lyrics 按优先级读取 absPath 对应歌词：
//   - 同目录同名 .lrc（"歌曲.mp3" → "歌曲.lrc"），读取失败按无歌词处理；
//   - 其次音频内嵌歌词；空串等同于没有内嵌歌词；
//   - 都没有时返回 source:"none"、lines 为空数组。
//
// 返回 error 仅用于音频主文件不存在/不可访问/是目录的异常情形（接口层据此 404 / 400）；
// .lrc 读取失败、标签解析失败等均不报错，降级为无歌词。
func (t *CachedTagger) Lyrics(absPath string) (LyricsResult, error) {
	fi, err := os.Stat(absPath)
	if err != nil {
		return noLyrics(), err
	}
	if fi.IsDir() {
		return noLyrics(), fmt.Errorf("路径 %q 是目录", absPath)
	}

	// 1) 同名 .lrc 优先
	if res, ok := readLRCFile(absPath); ok {
		return res, nil
	}

	// 2) 回退到内嵌歌词（无标签/格式不支持时 parse 报错，按无歌词处理）
	md, err := t.parse(absPath)
	if err != nil {
		return noLyrics(), nil
	}
	text := strings.TrimSpace(md.Lyrics())
	if text == "" {
		return noLyrics(), nil
	}
	lines, synced := ParseLRC(text)
	return LyricsResult{Synced: synced, Source: "embedded", Lines: lines}, nil
}

// noLyrics 返回无歌词的标准结果：lines 必须初始化为空切片，保证 JSON 序列化为 [] 而非 null。
func noLyrics() LyricsResult {
	return LyricsResult{Source: "none", Lines: []LyricLine{}}
}

// readLRCFile 读取与音频同目录同名的 .lrc 并解析：
// 文件不存在/不可读/是目录时返回 ok=false（调用方可继续尝试内嵌来源）。
// absPath 已由 pathsafe.Resolve 校验在存储根内，同名派生路径不会借 ".." 越界；
// 但符号链接可能指向存储根外——此行为与既有 stream/cover 一致，本接口不额外处理。
func readLRCFile(absPath string) (LyricsResult, bool) {
	lrcPath := strings.TrimSuffix(absPath, filepath.Ext(absPath)) + ".lrc"
	data, err := os.ReadFile(lrcPath)
	if err != nil {
		return LyricsResult{}, false
	}
	lines, synced := ParseLRC(decodeTextBytes(data))
	return LyricsResult{Synced: synced, Source: "lrc", Lines: lines}, true
}

// DecodeText 把歌词/字幕文件字节统一解码为 UTF-8，
// 供歌词检索等外部模块复用与 .lrc 读取完全一致的 BOM/GBK 处理。
func DecodeText(data []byte) string {
	return decodeTextBytes(data)
}

// decodeTextBytes 把歌词/字幕文件字节统一解码为 UTF-8 文本（两个读取路径共用）：
//   - UTF-8 BOM（EF BB BF）→ 去掉 BOM 后按 UTF-8；
//   - UTF-16 LE BOM（FF FE）/ BE BOM（FE FF）→ unicode/utf16 解码；
//   - 无 BOM：合法 UTF-8 原样使用；
//   - 非合法 UTF-8（常见于 GBK/GB18030 编码的中文歌词）按 GB18030 解码；
//   - GB18030 也失败时退回原始字节，交由下游解析按无效内容处理。
func decodeTextBytes(data []byte) string {
	switch {
	case bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}):
		return string(data[3:])
	case bytes.HasPrefix(data, []byte{0xFF, 0xFE}):
		return decodeUTF16(data[2:], binary.LittleEndian)
	case bytes.HasPrefix(data, []byte{0xFE, 0xFF}):
		return decodeUTF16(data[2:], binary.BigEndian)
	}

	// 无 BOM：优先按 UTF-8；非合法 UTF-8 时再尝试 GB18030（兼容 GBK/GB2312）
	if utf8.Valid(data) {
		return string(data)
	}
	decoded, err := simplifiedchinese.GB18030.NewDecoder().String(string(data))
	if err != nil {
		return string(data)
	}
	return decoded
}

// decodeUTF16 按给定字节序把 UTF-16 字节解码为字符串；
// 末尾不完整的单字节直接忽略，代理对由 utf16.Decode 正确合并。
func decodeUTF16(b []byte, order binary.ByteOrder) string {
	units := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		units = append(units, order.Uint16(b[i:]))
	}
	return string(utf16.Decode(units))
}
