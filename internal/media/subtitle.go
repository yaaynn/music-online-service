// 本文件实现视频字幕的查找、编码解码与 SRT→WebVTT 转换（P2 断点 14）：
// 查找与视频同目录同名的 .vtt/.srt 字幕，统一输出为 WebVTT 字节流，
// 由 handler 的 GET /api/media/subtitle 返回给浏览器原生 <track> 使用。
package media

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// srtTimeRe 匹配 SRT/WebVTT 时间戳：
// mm:ss,mmm 或 hh:mm:ss,mmm（分隔符允许逗号或点号，小时/分钟允许 1~2 位）。
var srtTimeRe = regexp.MustCompile(`(?:\d{1,2}:){1,2}\d{1,2}[,.]\d{1,3}`)

// loadSubtitle 读取并转换 absVideo 对应的同名外挂字幕：
//   - 返回 WebVTT 字节与是否存在可用字幕；
//   - 字幕文件读取失败、编码无法解析、转换后没有有效 cue 时，
//     一律按「没有字幕」处理（接口层统一返回 404，前端据此不渲染 <track>）。
func loadSubtitle(absVideo string) ([]byte, bool) {
	subPath, ok := findSubtitleFile(absVideo)
	if !ok {
		return nil, false
	}

	data, err := os.ReadFile(subPath)
	if err != nil {
		// 查找后被删除/无权限等竞态：按无字幕处理，不阻断视频播放
		return nil, false
	}

	// 统一为 UTF-8 文本并规整换行，后续转换只处理 \n
	text := decodeSubtitleText(data)
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")

	// 按实际文件扩展名选择分支；.vtt 只需规整头部，.srt 需要完整转换
	if strings.EqualFold(filepath.Ext(subPath), ".vtt") {
		return normalizeVTT(text)
	}
	return convertSRT(text)
}

// findSubtitleFile 在与视频同目录下查找同名 .vtt/.srt 字幕：
//   - 文件名比较大小写不敏感，兼容 .SRT/.VTT 等大写扩展名；
//   - .vtt 优先于 .srt；
//   - 返回 ok=false 表示没有可用字幕。
//
// 只做同目录同基名的精确匹配，不支持 movie.zh.srt 之类的语言后缀。
func findSubtitleFile(absVideo string) (string, bool) {
	dir := filepath.Dir(absVideo)
	base := strings.TrimSuffix(filepath.Base(absVideo), filepath.Ext(absVideo))

	entries, err := os.ReadDir(dir)
	if err != nil {
		// 目录不可读（权限/竞态）：按无字幕处理
		return "", false
	}

	// 外层按优先级遍历扩展名，内层按目录顺序（os.ReadDir 已排序）取第一个匹配
	for _, ext := range []string{".vtt", ".srt"} {
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			if strings.EqualFold(entry.Name(), base+ext) {
				return filepath.Join(dir, entry.Name()), true
			}
		}
	}
	return "", false
}

// decodeSubtitleText 把字幕文件字节解码为 UTF-8 文本：
//   - UTF-8 BOM 直接去掉；
//   - UTF-16 LE/BE BOM 按 UTF-16 解码（复用歌词模块的 decodeUTF16）；
//   - 无 BOM：合法 UTF-8 原样使用；否则按 GB18030（兼容 GBK）解码；
//   - GB18030 也失败时退回原始字节，后续会因解析不出 cue 按无字幕处理。
func decodeSubtitleText(data []byte) string {
	switch {
	case bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}):
		return string(data[3:])
	case bytes.HasPrefix(data, []byte{0xFF, 0xFE}):
		return decodeUTF16(data[2:], binary.LittleEndian)
	case bytes.HasPrefix(data, []byte{0xFE, 0xFF}):
		return decodeUTF16(data[2:], binary.BigEndian)
	}

	// 无 BOM：优先按 UTF-8；非合法 UTF-8 时再尝试 GB18030
	if utf8.Valid(data) {
		return string(data)
	}
	decoded, err := simplifiedchinese.GB18030.NewDecoder().String(string(data))
	if err != nil {
		return string(data)
	}
	return decoded
}

// normalizeVTT 规整 .vtt 文本：
//   - 缺少 WEBVTT 头时补上（部分文件由 SRT 改名而来）；
//   - 去掉多余的尾部空行并保证以换行结尾；
//   - 不含任何时间轴行时视为无效字幕，避免前端渲染空轨道。
func normalizeVTT(text string) ([]byte, bool) {
	text = strings.TrimLeft(text, "\uFEFF")
	if !strings.HasPrefix(text, "WEBVTT") {
		text = "WEBVTT\n\n" + text
	}
	text = strings.TrimRight(text, "\n") + "\n"
	if !strings.Contains(text, "-->") {
		return nil, false
	}
	return []byte(text), true
}

// convertSRT 把 SRT 文本转换为 WebVTT 字节流：
//   - 跳过空行与紧邻时间轴行的纯数字序号行；
//   - 时间轴标准化为「开始 --> 结束」，时间戳逗号统一改点号；
//   - 保留 cue 内多行文本（<i>/<b> 等 WebVTT 支持的内联标签原样保留）；
//   - 至少解析出一条含正文的 cue 才返回 ok=true，否则视为无字幕。
func convertSRT(text string) ([]byte, bool) {
	lines := strings.Split(text, "\n")

	var b strings.Builder
	b.WriteString("WEBVTT\n\n")
	count := 0

	for i := 0; i < len(lines); {
		line := strings.TrimRight(lines[i], " \t")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			i++
			continue
		}

		// 序号行：仅当下一非空行确实是时间轴时才跳过，避免误删纯数字字幕正文
		if isDigits(trimmed) {
			j := nextNonEmptyLine(lines, i+1)
			if j >= 0 {
				if _, ok := normalizeTimingLine(lines[j]); ok {
					i = j
					continue
				}
			}
		}

		// 非时间轴行（SRT 头部杂项等）直接丢弃
		timing, ok := normalizeTimingLine(line)
		if !ok {
			i++
			continue
		}
		i++

		// 收集 cue 正文：遇到空行、下一条时间轴或下一条 cue 的序号行即结束
		body := make([]string, 0, 4)
		for i < len(lines) {
			bodyTrimmed := strings.TrimSpace(lines[i])
			if bodyTrimmed == "" {
				i++
				break
			}
			if _, ok := normalizeTimingLine(lines[i]); ok {
				break
			}
			if isDigits(bodyTrimmed) {
				j := nextNonEmptyLine(lines, i+1)
				if j >= 0 {
					if _, ok := normalizeTimingLine(lines[j]); ok {
						break
					}
				}
			}
			body = append(body, strings.TrimRight(lines[i], " \t"))
			i++
		}

		// 空正文 cue 丢弃，避免浏览器显示空白字幕
		if len(body) == 0 {
			continue
		}

		b.WriteString(timing)
		b.WriteString("\n")
		for _, l := range body {
			b.WriteString(l)
			b.WriteString("\n")
		}
		b.WriteString("\n")
		count++
	}

	if count == 0 {
		return nil, false
	}
	return []byte(b.String()), true
}

// normalizeTimingLine 把一行 SRT 时间轴转换为 WebVTT 形式：
//   - 取箭头两侧的第一个时间戳；
//   - 逗号统一为点号；
//   - 丢弃 X1/Y1 定位参数与箭头后的其他设置。
func normalizeTimingLine(line string) (string, bool) {
	left, right, ok := strings.Cut(line, "-->")
	if !ok {
		return "", false
	}
	start := srtTimeRe.FindString(strings.TrimSpace(left))
	end := srtTimeRe.FindString(strings.TrimSpace(right))
	if start == "" || end == "" {
		return "", false
	}
	return strings.ReplaceAll(start, ",", ".") + " --> " + strings.ReplaceAll(end, ",", "."), true
}

// isDigits 判断字符串是否全为 ASCII 数字（空串不算）。
func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// nextNonEmptyLine 返回 from 之后第一个非空行的下标；没有则返回 -1。
func nextNonEmptyLine(lines []string, from int) int {
	for i := from; i < len(lines); i++ {
		if strings.TrimSpace(lines[i]) != "" {
			return i
		}
	}
	return -1
}
