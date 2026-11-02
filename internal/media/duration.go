// 音频时长解析：只读取文件头部（标签缓存未命中时调用一次），
// 支持 MP3 / FLAC / M4A(MP4) / WAV；OGG 等暂不支持，返回 0 由前端显示占位符。
// 解析失败一律返回 0，不影响标签信息与目录浏览。
package media

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
)

// readDuration 返回 absPath 音频文件的时长（秒）；无法解析或格式不支持返回 0。
// 按扩展名分派，避免对每个文件都尝试全部格式。
func readDuration(absPath string) float64 {
	switch strings.ToLower(filepath.Ext(absPath)) {
	case ".mp3":
		return mp3Duration(absPath)
	case ".flac":
		return flacDuration(absPath)
	case ".m4a", ".mp4":
		return mp4Duration(absPath)
	case ".wav":
		return wavDuration(absPath)
	}
	return 0
}

// findFrameSync 在 buf 中查找 MPEG 帧同步字（0xFF + 高 3 位全 1）；
// 找不到返回 -1。最多扫描调用方给定的窗口，避免损坏文件导致长距离扫描。
func findFrameSync(buf []byte) int {
	for i := 0; i+4 <= len(buf); i++ {
		if buf[i] == 0xFF && buf[i+1]&0xE0 == 0xE0 {
			return i
		}
	}
	return -1
}

// mp3Duration 解析 MP3 时长：优先使用 Xing/Info 头中的总帧数，
// 否则按首帧码率做 CBR 估算（VBR 且无 Xing 时结果为近似值）。
// 只读取文件头部 64KB 与尾部 ID3v1 标记，不扫描全部音频帧。
func mp3Duration(absPath string) float64 {
	f, err := os.Open(absPath)
	if err != nil {
		return 0
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return 0
	}

	// ID3v2 头：10 字节 + syncsafe 总长；flags 的 footer 位（0x10）再补 10 字节。
	// 跳过标签后才是第一个 MPEG 帧。
	audioStart := int64(0)
	hdr := make([]byte, 10)
	if _, err := f.ReadAt(hdr, 0); err == nil && string(hdr[:3]) == "ID3" {
		audioStart = 10 +
			int64(hdr[6]&0x7F)<<21 +
			int64(hdr[7]&0x7F)<<14 +
			int64(hdr[8]&0x7F)<<7 +
			int64(hdr[9]&0x7F)
		if hdr[5]&0x10 != 0 {
			audioStart += 10
		}
	}
	if audioStart >= fi.Size() {
		return 0
	}

	// 头部窗口：最多 64KB，覆盖首个帧头与 Xing/Info 字段。
	const maxScan = 64 * 1024
	buf := make([]byte, maxScan)
	n, _ := f.ReadAt(buf, audioStart)
	buf = buf[:n]
	idx := findFrameSync(buf)
	if idx < 0 || idx+4 > len(buf) {
		return 0
	}

	// 帧头字段：版本 / 层 / 码率索引 / 采样率索引
	h := buf[idx:]
	version := (h[1] >> 3) & 0x03 // 0=MPEG2.5，1=保留，2=MPEG2，3=MPEG1
	layer := (h[1] >> 1) & 0x03   // 1=Layer3，2=Layer2，3=Layer1
	bitrateIdx := int(h[2] >> 4)
	sampleIdx := int((h[2] >> 2) & 0x03)
	if version == 1 || layer == 0 || bitrateIdx == 0 || bitrateIdx == 15 || sampleIdx == 3 {
		return 0
	}
	bitrate := mp3Bitrate(version, layer, bitrateIdx) // 单位 bit/s
	sampleRate := mp3SampleRate(version, sampleIdx)
	if bitrate == 0 || sampleRate == 0 {
		return 0
	}
	samplesPerFrame := mp3SamplesPerFrame(version, layer)

	// Xing/Info 头位于帧头 + side info 之后，flags 最低位表示是否存在总帧数。
	channels := (h[3] >> 6) & 0x03 // 3=单声道，其余为立体声/联合立体声
	side := mp3SideInfoSize(version, channels == 3)
	xingOff := idx + 4 + side
	if xingOff+8 <= len(buf) &&
		(string(buf[xingOff:xingOff+4]) == "Xing" || string(buf[xingOff:xingOff+4]) == "Info") {
		flags := binary.BigEndian.Uint32(buf[xingOff+4 : xingOff+8])
		if flags&0x01 != 0 && xingOff+12 <= len(buf) {
			frames := binary.BigEndian.Uint32(buf[xingOff+8 : xingOff+12])
			if frames > 0 {
				return float64(frames) * float64(samplesPerFrame) / float64(sampleRate)
			}
		}
	}

	// CBR 估算：音频字节数 / 码率（bit/s）。文件尾部若有 ID3v1（"TAG" 开头 128 字节）需扣除。
	audioBytes := fi.Size() - audioStart
	if audioBytes >= 128 {
		tail := make([]byte, 3)
		if _, err := f.ReadAt(tail, fi.Size()-128); err == nil && string(tail) == "TAG" {
			audioBytes -= 128
		}
	}
	if audioBytes <= 0 {
		return 0
	}
	return float64(audioBytes) * 8 / float64(bitrate)
}

// mp3Bitrate 按 MPEG 版本与层查询码率表，返回 bit/s；索引 0/15 为非法值由调用方过滤。
func mp3Bitrate(version, layer uint8, idx int) int {
	// 表按 kbps 定义，最终乘以 1000；索引 0 占位 0（非法）
	mpeg1 := map[uint8][]int{
		3: {0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448}, // Layer1
		2: {0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384},    // Layer2
		1: {0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320},     // Layer3
	}
	mpeg2 := map[uint8][]int{
		3: {0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256}, // Layer1
		2: {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160},      // Layer2
		1: {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160},      // Layer3
	}
	table := mpeg1
	if version != 3 {
		table = mpeg2
	}
	row, ok := table[layer]
	if !ok || idx < 0 || idx >= len(row) {
		return 0
	}
	return row[idx] * 1000
}

// mp3SampleRate 按 MPEG 版本返回采样率（Hz）；索引 3 为非法值由调用方过滤。
func mp3SampleRate(version uint8, idx int) int {
	var rates []int
	switch version {
	case 3:
		rates = []int{44100, 48000, 32000}
	case 2:
		rates = []int{22050, 24000, 16000}
	default:
		rates = []int{11025, 12000, 8000}
	}
	if idx < 0 || idx >= len(rates) {
		return 0
	}
	return rates[idx]
}

// mp3SamplesPerFrame 返回单帧采样数：Layer1 固定 384；
// Layer2 固定 1152；Layer3 在 MPEG1 为 1152，MPEG2/2.5 为 576。
func mp3SamplesPerFrame(version, layer uint8) int {
	switch layer {
	case 3:
		return 384
	case 2:
		return 1152
	default:
		if version == 3 {
			return 1152
		}
		return 576
	}
}

// mp3SideInfoSize 返回 side info 字节数：MPEG1 单声道 17、其余 32；
// MPEG2/2.5 单声道 9、其余 17。
func mp3SideInfoSize(version uint8, mono bool) int {
	if version == 3 {
		if mono {
			return 17
		}
		return 32
	}
	if mono {
		return 9
	}
	return 17
}

// flacDuration 解析 FLAC 时长：STREAMINFO 块的采样率与总采样数。
// STREAMINFO 必须是第一个元数据块，长度固定 34 字节。
func flacDuration(absPath string) float64 {
	f, err := os.Open(absPath)
	if err != nil {
		return 0
	}
	defer f.Close()

	marker := make([]byte, 4)
	if _, err := f.ReadAt(marker, 0); err != nil || string(marker) != "fLaC" {
		return 0
	}
	// 块头：1 字节（末块标志 + 类型）+ 3 字节长度
	bh := make([]byte, 4)
	if _, err := f.ReadAt(bh, 4); err != nil || bh[0]&0x7F != 0 {
		return 0
	}
	si := make([]byte, 34)
	if _, err := f.ReadAt(si, 8); err != nil {
		return 0
	}
	// 前 10 字节为块/帧大小，后 8 字节：20 位采样率 + 3 位声道 + 5 位位深 + 36 位总采样数
	b := si[10:18]
	sampleRate := uint32(b[0])<<12 | uint32(b[1])<<4 | uint32(b[2])>>4
	total := uint64(b[3]&0x0F)<<32 |
		uint64(b[4])<<24 | uint64(b[5])<<16 | uint64(b[6])<<8 | uint64(b[7])
	if sampleRate == 0 || total == 0 {
		return 0
	}
	return float64(total) / float64(sampleRate)
}

// boxHeader 是 MP4 box 头解析结果：总大小、类型与头部长度（64 位大小字段时 16）。
type boxHeader struct {
	size   int64
	typ    string
	hdrLen int64
}

// readBoxHeader 读取 off 处的 box 头：size==0 延伸到 limit；size==1 使用随后的 64 位大小。
// 解析失败或越过边界返回 ok=false。
func readBoxHeader(f *os.File, off, limit int64) (boxHeader, bool) {
	h := make([]byte, 8)
	if _, err := f.ReadAt(h, off); err != nil {
		return boxHeader{}, false
	}
	size := int64(binary.BigEndian.Uint32(h[:4]))
	typ := string(h[4:8])
	hdrLen := int64(8)
	if size == 1 {
		big := make([]byte, 8)
		if _, err := f.ReadAt(big, off+8); err != nil {
			return boxHeader{}, false
		}
		size = int64(binary.BigEndian.Uint64(big))
		hdrLen = 16
	} else if size == 0 {
		size = limit - off
	}
	if size < hdrLen || off+size > limit {
		return boxHeader{}, false
	}
	return boxHeader{size: size, typ: typ, hdrLen: hdrLen}, true
}

// mp4Duration 解析 MP4/M4A 时长：顶层找 moov，再在 moov 内找 mvhd，
// 用 timescale 与 duration 计算秒数。不进入其他容器，避免遍历大文件。
func mp4Duration(absPath string) float64 {
	f, err := os.Open(absPath)
	if err != nil {
		return 0
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return 0
	}

	// 顶层 box 顺序扫描，找到 moov 即停止
	var moovOff, moovEnd int64
	for off := int64(0); off+8 <= fi.Size(); {
		box, ok := readBoxHeader(f, off, fi.Size())
		if !ok {
			return 0
		}
		if box.typ == "moov" {
			moovOff = off + box.hdrLen
			moovEnd = off + box.size
			break
		}
		off += box.size
	}
	if moovEnd <= moovOff {
		return 0
	}

	// moov 内查找 mvhd
	for off := moovOff; off+8 <= moovEnd; {
		box, ok := readBoxHeader(f, off, moovEnd)
		if !ok {
			return 0
		}
		if box.typ == "mvhd" {
			dataLen := box.size - box.hdrLen
			if dataLen < 20 {
				return 0
			}
			// mvhd 通常只有一百字节左右；限制读取长度，避免异常文件占用内存
			if dataLen > 4096 {
				dataLen = 4096
			}
			data := make([]byte, dataLen)
			if _, err := f.ReadAt(data, off+box.hdrLen); err != nil {
				return 0
			}
			var timescale, duration uint64
			if data[0] == 1 {
				// version 1：creation/modification 各 8 字节，timescale 在 20，duration 在 24
				if len(data) < 32 {
					return 0
				}
				timescale = uint64(binary.BigEndian.Uint32(data[20:24]))
				duration = binary.BigEndian.Uint64(data[24:32])
			} else {
				// version 0：creation/modification 各 4 字节，timescale 在 12，duration 在 16
				timescale = uint64(binary.BigEndian.Uint32(data[12:16]))
				duration = uint64(binary.BigEndian.Uint32(data[16:20]))
			}
			if timescale == 0 {
				return 0
			}
			return float64(duration) / float64(timescale)
		}
		off += box.size
	}
	return 0
}

// wavDuration 解析 WAV 时长：fmt 块的 byteRate 与 data 块大小。
// RIFF chunk 按 2 字节对齐（奇数长度后补 1 字节填充）。
func wavDuration(absPath string) float64 {
	f, err := os.Open(absPath)
	if err != nil {
		return 0
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return 0
	}

	h := make([]byte, 12)
	if _, err := f.ReadAt(h, 0); err != nil || string(h[:4]) != "RIFF" || string(h[8:12]) != "WAVE" {
		return 0
	}
	var byteRate uint32
	var dataSize uint64
	for off := int64(12); off+8 <= fi.Size(); {
		ch := make([]byte, 8)
		if _, err := f.ReadAt(ch, off); err != nil {
			break
		}
		id := string(ch[:4])
		size := int64(binary.LittleEndian.Uint32(ch[4:8]))
		body := off + 8
		if size < 0 || body+size > fi.Size() {
			break
		}
		switch id {
		case "fmt ":
			// fmt 块前 12 字节：格式(2)/声道(2)/采样率(4)/byteRate(4)
			if size >= 12 {
				b := make([]byte, 12)
				if _, err := f.ReadAt(b, body); err == nil {
					byteRate = binary.LittleEndian.Uint32(b[8:12])
				}
			}
		case "data":
			// 部分文件的 data 长度字段与实际大小不符，取较小值避免超出文件
			dataSize = uint64(size)
			if remain := uint64(fi.Size() - body); dataSize > remain {
				dataSize = remain
			}
		}
		off = body + size
		if size%2 == 1 {
			off++ // 奇数块长度后补 1 字节
		}
	}
	if byteRate == 0 || dataSize == 0 {
		return 0
	}
	return float64(dataSize) / float64(byteRate)
}
