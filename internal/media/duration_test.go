package media

import (
	"encoding/binary"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
)

// buildCBRMP3 构造指定总字节数的 CBR MP3：首帧头（MPEG1 Layer3 128kbps 44.1kHz）+ 零填充。
// 128kbps = 16000 字节/秒，便于用文件大小验证 CBR 估算。
func buildCBRMP3(total int) []byte {
	b := make([]byte, total)
	copy(b[:4], []byte{0xFF, 0xFB, 0x90, 0x00})
	return b
}

// buildXingMP3 构造带 Xing 头的 MP3：首帧头 + side info（32 字节）+ Xing + 总帧数。
// 总帧数写在 Xing 的 frames 字段（flags 最低位为 1），时长 = 帧数 × 每帧采样数 / 采样率。
func buildXingMP3(frames uint32) []byte {
	b := make([]byte, 417) // 128kbps 44.1kHz 标准帧长约 417 字节
	copy(b[:4], []byte{0xFF, 0xFB, 0x90, 0x00})
	copy(b[36:40], "Xing")                  // 4 字节帧头 + 32 字节 side info
	binary.BigEndian.PutUint32(b[40:44], 1) // flags：存在 frames 字段
	binary.BigEndian.PutUint32(b[44:48], frames)
	return b
}

// buildFLAC 构造只含 STREAMINFO 的 FLAC：采样率与总采样数决定时长。
func buildFLAC(sampleRate uint32, totalSamples uint64) []byte {
	si := make([]byte, 34)
	b := si[10:18] // 前 10 字节为块/帧大小，后 8 字节为采样信息
	b[0] = byte(sampleRate >> 12)
	b[1] = byte(sampleRate >> 4)
	// sampleRate 低 4 位 + 声道数-1(1) + 位深-1 的最高位(0)
	b[2] = byte(sampleRate&0x0F)<<4 | 0x02
	// 位深-1 的低 4 位（15 → 0xF0）+ 总采样数的高 4 位
	b[3] = 0xF0 | byte((totalSamples>>32)&0x0F)
	b[4] = byte(totalSamples >> 24)
	b[5] = byte(totalSamples >> 16)
	b[6] = byte(totalSamples >> 8)
	b[7] = byte(totalSamples)
	// "fLaC" + STREAMINFO 块头（末块标志 + 类型 0 + 长度 34）
	out := []byte{'f', 'L', 'a', 'C', 0x80, 0x00, 0x00, 0x22}
	return append(out, si...)
}

// buildMP4 构造只含 moov/mvhd 的 MP4：timescale 与 duration 决定时长。
func buildMP4(timescale, duration uint32) []byte {
	// mvhd version 0：version+flags(4) + creation(4) + modification(4) + timescale(4) + duration(4)
	mvhd := make([]byte, 20)
	binary.BigEndian.PutUint32(mvhd[12:16], timescale)
	binary.BigEndian.PutUint32(mvhd[16:20], duration)

	mvhdBox := make([]byte, 8, 8+len(mvhd))
	binary.BigEndian.PutUint32(mvhdBox[0:4], uint32(8+len(mvhd)))
	copy(mvhdBox[4:8], "mvhd")
	mvhdBox = append(mvhdBox, mvhd...)

	moovBox := make([]byte, 8, 8+len(mvhdBox))
	binary.BigEndian.PutUint32(moovBox[0:4], uint32(8+len(mvhdBox)))
	copy(moovBox[4:8], "moov")
	return append(moovBox, mvhdBox...)
}

// buildWAV 构造 fmt + data 的最小 WAV：时长 = data 字节数 / byteRate。
func buildWAV(byteRate, dataSize uint32) []byte {
	fmtChunk := make([]byte, 8+16)
	copy(fmtChunk[0:4], "fmt ")
	binary.LittleEndian.PutUint32(fmtChunk[4:8], 16)
	binary.LittleEndian.PutUint16(fmtChunk[8:10], 1) // PCM
	binary.LittleEndian.PutUint16(fmtChunk[10:12], 2)
	binary.LittleEndian.PutUint32(fmtChunk[12:16], 44100)
	binary.LittleEndian.PutUint32(fmtChunk[16:20], byteRate)
	binary.LittleEndian.PutUint16(fmtChunk[20:22], 4)
	binary.LittleEndian.PutUint16(fmtChunk[22:24], 16)

	dataChunk := make([]byte, 8+int(dataSize))
	copy(dataChunk[0:4], "data")
	binary.LittleEndian.PutUint32(dataChunk[4:8], dataSize)

	body := append(fmtChunk, dataChunk...)
	riff := make([]byte, 12)
	copy(riff[0:4], "RIFF")
	binary.LittleEndian.PutUint32(riff[4:8], uint32(4+len(body)))
	copy(riff[8:12], "WAVE")
	return append(riff, body...)
}

// near 判断浮点时长是否落在期望值 ±0.01 秒内，避免估算精度影响断言。
func near(got, want float64) bool {
	return math.Abs(got-want) <= 0.01
}

// TestMP3DurationCBR 验证 CBR 估算：16004 字节 / 128kbps ≈ 1 秒。
func TestMP3DurationCBR(t *testing.T) {
	abs := writeMP3(t, t.TempDir(), "cbr.mp3", buildCBRMP3(16004))
	if got := readDuration(abs); !near(got, 1.0) {
		t.Fatalf("CBR 时长应约 1 秒，实际 %.4f", got)
	}
}

// TestMP3DurationXing 验证优先使用 Xing 帧数：100 帧 × 1152 / 44100 ≈ 2.61 秒。
func TestMP3DurationXing(t *testing.T) {
	abs := writeMP3(t, t.TempDir(), "xing.mp3", buildXingMP3(100))
	want := 100 * 1152 / 44100.0
	if got := readDuration(abs); !near(got, want) {
		t.Fatalf("Xing 时长应约 %.4f 秒，实际 %.4f", want, got)
	}
}

// TestMP3DurationSkipsID3v2 验证 ID3v2 标签被跳过：标签后的音频数据才计入时长。
func TestMP3DurationSkipsID3v2(t *testing.T) {
	// 10 字节头（版本 3、无标志、syncsafe 帧总长 0）+ 16004 字节音频
	content := append([]byte{'I', 'D', '3', 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00}, buildCBRMP3(16004)...)
	abs := writeMP3(t, t.TempDir(), "tagged.mp3", content)
	if got := readDuration(abs); !near(got, 1.0) {
		t.Fatalf("跳过 ID3v2 后时长应约 1 秒，实际 %.4f", got)
	}
}

// TestFLACDuration 验证 STREAMINFO：441000 采样 / 44100Hz = 10 秒。
func TestFLACDuration(t *testing.T) {
	abs := writeMP3(t, t.TempDir(), "song.flac", buildFLAC(44100, 441000))
	if got := readDuration(abs); !near(got, 10.0) {
		t.Fatalf("FLAC 时长应约 10 秒，实际 %.4f", got)
	}
}

// TestMP4Duration 验证 mvhd：duration 10000 / timescale 1000 = 10 秒。
func TestMP4Duration(t *testing.T) {
	abs := writeMP3(t, t.TempDir(), "song.m4a", buildMP4(1000, 10000))
	if got := readDuration(abs); !near(got, 10.0) {
		t.Fatalf("M4A 时长应约 10 秒，实际 %.4f", got)
	}
}

// TestWAVDuration 验证 fmt/data：80000 字节 / 8000 B/s = 10 秒。
func TestWAVDuration(t *testing.T) {
	abs := writeMP3(t, t.TempDir(), "song.wav", buildWAV(8000, 80000))
	if got := readDuration(abs); !near(got, 10.0) {
		t.Fatalf("WAV 时长应约 10 秒，实际 %.4f", got)
	}
}

// TestDurationUnsupportedAndCorrupt 验证不支持格式与损坏文件统一返回 0，不产生错误。
func TestDurationUnsupportedAndCorrupt(t *testing.T) {
	root := t.TempDir()
	cases := []struct {
		name    string
		content []byte
	}{
		{"empty.mp3", nil},
		{"broken.flac", []byte("fLaC")},
		{"broken.m4a", []byte("not an mp4 box")},
		{"broken.wav", []byte("RIFF")},
		{"unsupported.ogg", []byte("OggS")},
	}
	for _, c := range cases {
		abs := writeMP3(t, root, c.name, c.content)
		if got := readDuration(abs); got != 0 {
			t.Errorf("%s 应返回 0，实际 %.4f", c.name, got)
		}
	}
	// 不存在的文件同样返回 0
	if got := readDuration(filepath.Join(root, "missing.mp3")); got != 0 {
		t.Errorf("不存在的文件应返回 0，实际 %.4f", got)
	}
}

// TestLookupCachesDuration 验证时长随标签一起进入缓存：第二次 Lookup 命中缓存仍返回时长。
func TestLookupCachesDuration(t *testing.T) {
	abs := writeMP3(t, t.TempDir(), "cached.mp3", buildCBRMP3(16004))
	tg := NewCachedTagger(t.TempDir())
	for i := 0; i < 2; i++ {
		info := tg.Lookup(abs)
		if info == nil || !near(info.Duration, 1.0) {
			t.Fatalf("第 %d 次 Lookup 时长应约 1 秒，实际 %+v", i+1, info)
		}
	}
}

// TestLookupRebuildsLegacyCache 验证版本化缓存：旧缓存（version=0、无时长）被视为未命中，
// 重新解析后补齐 Duration，而不是继续返回 0。
func TestLookupRebuildsLegacyCache(t *testing.T) {
	root := t.TempDir()
	cacheDir := t.TempDir()
	abs := writeMP3(t, root, "legacy.mp3", buildCBRMP3(16004))
	fi, err := os.Stat(abs)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}

	// 手工写入旧版缓存：版本 0、mtime 与文件一致，但不含时长
	dir := filepath.Join(cacheDir, "tags")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("创建缓存目录: %v", err)
	}
	legacy, err := json.Marshal(cacheEntry{Version: 0, ModTime: fi.ModTime()})
	if err != nil {
		t.Fatalf("序列化旧缓存: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, hashKey(abs)+".json"), legacy, 0o644); err != nil {
		t.Fatalf("写入旧缓存: %v", err)
	}

	info := NewCachedTagger(cacheDir).Lookup(abs)
	if info == nil || !near(info.Duration, 1.0) {
		t.Fatalf("旧缓存应被重建并补齐时长，实际 %+v", info)
	}
}
