// 本文件实现 ID3v2 标签的解析与重建：
// 解析时逐帧保留原始字节（除文本帧外不改动任何帧），重建时只替换
// TIT2（标题）/ TPE1（歌手）/ TALB（专辑）三个文本帧，音频数据原样保留。
//
// 兼容策略：
//   - 已有 ID3v2.3 标签 → 文本帧写 UTF-16（带 BOM），老播放器兼容性最好；
//   - 已有 ID3v2.4 标签 → 文本帧写 UTF-8；
//   - 只有 ID3v1（或完全没有标签）→ 新建 ID3v2.3 标签放在文件头部，
//     原 ID3v1 块保留在文件尾部（不影响本服务展示，老播放器仍可读到旧值）。
package tagfix

import (
	"bytes"
	"encoding/binary"
	"fmt"
)

// ID3v2 文本帧的编码字节（帧体第一个字节）。
const (
	id3EncLatin1 = 0 // ISO-8859-1
	id3EncUTF16  = 1 // UTF-16（带 BOM，v2.3 常用）
	id3EncUTF8   = 3 // UTF-8（仅 v2.4 合法）
)

// id3Frame 是一个原样保留的 ID3v2 帧。
type id3Frame struct {
	ID    string  // 四字符帧标识，如 TIT2
	Flags [2]byte // 帧标志位（替换文本帧时会清零）
	Body  []byte  // 帧体原始字节
}

// id3Tag 是一个已解析的 ID3v2 标签块。
type id3Tag struct {
	Present     bool       // 是否是可重建的 v2.3/v2.4 标签
	Version     byte       // 主版本：3 或 4；Present=false 时可能为 0
	Frames      []id3Frame // 全部帧（保持原顺序）
	Padding     int        // 原标签尾部填充长度
	AudioOffset int        // 原文件中音频数据的起始偏移
}

// fieldFrameID 把字段名映射到 ID3v2 帧标识。
var fieldFrameID = map[string]string{
	FieldTitle:  "TIT2",
	FieldArtist: "TPE1",
	FieldAlbum:  "TALB",
}

// parseID3Tag 解析文件头部的 ID3v2 标签块。
// 即使版本不受支持（如 ID3v2.2），也会记录 AudioOffset 与 Present=false：
// 写回时会用新标签替换掉旧块，而不是把旧块当成音频数据留下。
func parseID3Tag(data []byte) *id3Tag {
	t := &id3Tag{}
	if len(data) < 10 || string(data[:3]) != "ID3" {
		return t
	}

	// 标签总长度由 4 字节 syncsafe 整数表示，不含 10 字节头
	ver := data[3]
	size := syncsafeToInt(data[6:10])
	audioOffset := 10 + size
	if audioOffset > len(data) {
		audioOffset = len(data)
	}
	t.AudioOffset = audioOffset
	t.Version = ver

	// 只支持 v2.3/v2.4：其余版本按"不重建"处理，由调用方新建 v2.3 标签
	if ver != 3 && ver != 4 {
		return t
	}

	flags := data[5]
	body := data[10:audioOffset]
	// 标签级 unsynchronisation：还原后的字节才能按帧解析（写回时不再启用该标志）
	if flags&0x80 != 0 {
		body = deUnsynchronise(body)
	}

	pos := 0
	// 扩展头只承载 CRC/限制信息，重建时直接丢弃（长度变化会让 CRC 失效）
	if flags&0x40 != 0 {
		if ver == 3 && len(body) >= 4 {
			pos = 4 + int(binary.BigEndian.Uint32(body[0:4]))
		} else if ver == 4 && len(body) >= 4 {
			pos = syncsafeToInt(body[0:4])
		}
		if pos > len(body) {
			pos = 0
		}
	}

	// 逐帧解析，遇到 0 字节或非法帧标识即视为进入填充区
	for pos+10 <= len(body) {
		if body[pos] == 0 {
			break
		}
		id := string(body[pos : pos+4])
		if !validFrameID(id) {
			break
		}
		var frameSize int
		if ver == 4 {
			frameSize = syncsafeToInt(body[pos+4 : pos+8])
		} else {
			frameSize = int(binary.BigEndian.Uint32(body[pos+4 : pos+8]))
		}
		if frameSize <= 0 || pos+10+frameSize > len(body) {
			// 长度越界说明标签损坏：停止解析，保留已识别部分
			break
		}
		t.Frames = append(t.Frames, id3Frame{
			ID:    id,
			Flags: [2]byte{body[pos+8], body[pos+9]},
			Body:  append([]byte(nil), body[pos+10:pos+10+frameSize]...),
		})
		pos += 10 + frameSize
	}
	t.Padding = len(body) - pos
	if t.Padding < 0 {
		t.Padding = 0
	}
	t.Present = true
	return t
}

// encode 重建标签字节（不含音频数据）：
// replacements 的键是帧标识（TIT2/TPE1/TALB），值是要写入的文本。
// 已存在的同名帧被替换，缺失的帧追加在末尾；其余帧逐字节保留。
func (t *id3Tag) encode(replacements map[string]string) []byte {
	version := t.Version
	if !t.Present || (version != 3 && version != 4) {
		// 新建标签统一用 v2.3：兼容面最广，且支持 UTF-16 中文
		version = 3
	}

	var body bytes.Buffer
	seen := make(map[string]bool, len(replacements))
	for _, f := range t.Frames {
		// 只替换无特殊标志的文本帧：带压缩/加密/分组等标志的帧保持原样，
		// 避免破坏其内部结构
		newText, wantReplace := replacements[f.ID]
		if wantReplace && f.Flags == [2]byte{0, 0} {
			writeFrame(&body, version, f.ID, [2]byte{0, 0}, encodeTextBody(version, newText))
			seen[f.ID] = true
			continue
		}
		// 未替换的帧连帧标志一起逐字节保留
		writeFrame(&body, version, f.ID, f.Flags, f.Body)
		seen[f.ID] = true
	}
	// 缺失的文本帧按固定顺序追加，保证输出稳定
	for _, id := range []string{"TIT2", "TPE1", "TALB"} {
		if text, ok := replacements[id]; ok && !seen[id] {
			writeFrame(&body, version, id, [2]byte{0, 0}, encodeTextBody(version, text))
		}
	}

	// 填充：沿用原标签的填充长度；新建标签给 1024 字节，便于后续编辑
	padding := t.Padding
	if !t.Present {
		padding = 1024
	}
	body.Write(make([]byte, padding))

	// 标签头固定 10 字节：标识(3) + 版本(1) + 修订(1) + 标志(1) + 长度(4)；
	// 标志位全部清零（不再启用 unsync/扩展头/页脚）
	out := make([]byte, 0, 10+body.Len())
	out = append(out, 'I', 'D', '3', version, 0x00, 0x00)
	out = append(out, syncsafeBytes(body.Len())...)
	out = append(out, body.Bytes()...)
	return out
}

// encodeTextBody 生成文本帧的帧体：编码字节 + 文本内容。
// v2.4 写 UTF-8；v2.3 写 UTF-16LE（带 BOM），老播放器兼容性最好。
func encodeTextBody(version byte, text string) []byte {
	if version == 4 {
		return append([]byte{id3EncUTF8}, []byte(text)...)
	}
	var buf bytes.Buffer
	buf.Write([]byte{id3EncUTF16, 0xFF, 0xFE}) // UTF-16LE BOM
	for _, r := range text {
		// BMP 之外的字符需要拆成代理对，按 little-endian 写入
		if r > 0xFFFF {
			r -= 0x10000
			hi := 0xD800 + (r >> 10)
			lo := 0xDC00 + (r & 0x3FF)
			buf.Write([]byte{byte(hi & 0xFF), byte((hi >> 8) & 0xFF), byte(lo & 0xFF), byte((lo >> 8) & 0xFF)})
			continue
		}
		buf.Write([]byte{byte(r & 0xFF), byte((r >> 8) & 0xFF)})
	}
	return buf.Bytes()
}

// writeFrame 写入一个帧头 + 帧体（v2.3 用普通大端长度，v2.4 用 syncsafe 长度）。
// 帧标志按调用方传入值写入：替换过的文本帧传 {0,0}，未替换的帧保留原标志。
func writeFrame(buf *bytes.Buffer, version byte, id string, flags [2]byte, body []byte) {
	// 帧标识固定 4 字节 ASCII
	buf.WriteString(id)
	if version == 4 {
		buf.Write(syncsafeBytes(len(body)))
	} else {
		var size [4]byte
		binary.BigEndian.PutUint32(size[:], uint32(len(body)))
		buf.Write(size[:])
	}
	buf.Write(flags[:])
	buf.Write(body)
}

// syncsafeToInt 把 4 字节 syncsafe 整数还原为 int（每个字节只使用低 7 位）。
func syncsafeToInt(b []byte) int {
	if len(b) < 4 {
		return 0
	}
	return int(b[0]&0x7F)<<21 | int(b[1]&0x7F)<<14 | int(b[2]&0x7F)<<7 | int(b[3]&0x7F)
}

// syncsafeBytes 把长度编码为 4 字节 syncsafe 整数。
func syncsafeBytes(n int) []byte {
	return []byte{
		byte(n>>21) & 0x7F,
		byte(n>>14) & 0x7F,
		byte(n>>7) & 0x7F,
		byte(n) & 0x7F,
	}
}

// deUnsynchronise 还原 ID3v2 的 unsynchronisation（把 FF 00 还原为 FF）。
func deUnsynchronise(b []byte) []byte {
	out := make([]byte, 0, len(b))
	for i := 0; i < len(b); i++ {
		out = append(out, b[i])
		if b[i] == 0xFF && i+1 < len(b) && b[i+1] == 0x00 {
			i++
		}
	}
	return out
}

// validFrameID 判断四字符帧标识是否合法（A-Z 与 0-9）。
func validFrameID(id string) bool {
	if len(id) != 4 {
		return false
	}
	for _, c := range id {
		if (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		return false
	}
	return true
}

// buildReplacements 把文件计划中的"可写字段"转换成帧标识到文本的映射。
func buildReplacements(p FilePlan) (map[string]string, map[string]string) {
	replacements := make(map[string]string, 3)
	targets := make(map[string]string, 3)
	for _, f := range p.Fields {
		text, ok := f.target()
		if !ok {
			continue
		}
		id, ok := fieldFrameID[f.Field]
		if !ok {
			continue
		}
		replacements[id] = text
		targets[f.Field] = text
	}
	return replacements, targets
}

// buildFile 生成修复后的完整文件字节：新标签 + 原音频数据。
// 返回新标签长度与音频长度，供写回后校验文件结构是否完整。
func buildFile(orig []byte, replacements map[string]string) ([]byte, int, int) {
	tg := parseID3Tag(orig)
	// 音频起点之后的全部内容（含可能的 ID3v1）原样保留；
	// 没有任何标签时 AudioOffset 为 0，audio 就是整个文件
	audio := orig[tg.AudioOffset:]
	tagBytes := tg.encode(replacements)
	out := make([]byte, 0, len(tagBytes)+len(audio))
	out = append(out, tagBytes...)
	out = append(out, audio...)
	return out, len(tagBytes), len(audio)
}

// checkFrameText 解析标签字节中的指定帧文本，用于写回后的自检。
// 返回 ok=false 表示帧不存在或格式无法识别。
func checkFrameText(tagBytes []byte, id string) (string, bool) {
	tg := parseID3Tag(tagBytes)
	for _, f := range tg.Frames {
		if f.ID != id || len(f.Body) == 0 {
			continue
		}
		text, err := decodeFrameText(f.Body)
		if err != nil {
			return "", false
		}
		return text, true
	}
	return "", false
}

// decodeFrameText 按帧体首字节声明的编码解码文本，供写回自检使用。
func decodeFrameText(body []byte) (string, error) {
	enc := body[0]
	data := body[1:]
	switch enc {
	case id3EncLatin1:
		// ISO-8859-1：逐字节映射
		runes := make([]rune, len(data))
		for i, b := range data {
			runes[i] = rune(b)
		}
		return string(runes), nil
	case id3EncUTF16:
		// UTF-16 带 BOM：按 BOM 判断大小端
		if len(data) < 2 {
			return "", fmt.Errorf("UTF-16 帧体过短")
		}
		bigEndian := data[0] == 0xFE && data[1] == 0xFF
		data = data[2:]
		var runes []rune
		for i := 0; i+1 < len(data); i += 2 {
			var u uint16
			if bigEndian {
				u = binary.BigEndian.Uint16(data[i : i+2])
			} else {
				u = binary.LittleEndian.Uint16(data[i : i+2])
			}
			// 高代理：与下一个低代理组合
			if u >= 0xD800 && u <= 0xDBFF && i+3 < len(data) {
				var lo uint16
				if bigEndian {
					lo = binary.BigEndian.Uint16(data[i+2 : i+4])
				} else {
					lo = binary.LittleEndian.Uint16(data[i+2 : i+4])
				}
				if lo >= 0xDC00 && lo <= 0xDFFF {
					runes = append(runes, 0x10000+(rune(u-0xD800)<<10)+(rune(lo-0xDC00)))
					i += 2
					continue
				}
			}
			runes = append(runes, rune(u))
		}
		return string(runes), nil
	case id3EncUTF8:
		return string(data), nil
	}
	return "", fmt.Errorf("不支持的帧编码字节 %d", enc)
}
