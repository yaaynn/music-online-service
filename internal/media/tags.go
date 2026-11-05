// Package media 的音频标签解析与两级缓存（设计文档 6.5 节）：
// 内存 map（RWMutex 保护）优先 → 磁盘 JSON 缓存 → dhowden/tag 实时解析，
// 以源文件 mtime 变化作为唯一失效依据；解析时顺带提取内嵌封面落盘。
// 不做后台扫描、不改源文件，全部产物只写入缓存目录。
package media

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/dhowden/tag"
)

// audioExts 是参与标签解析的音频扩展名集合（简报锁定清单）；查找前统一转小写比较。
var audioExts = map[string]bool{
	".mp3":  true,
	".flac": true,
	".ogg":  true,
	".oga":  true,
	".m4a":  true,
	".mp4":  true,
	".wav":  true,
}

// tagCacheVersion 是标签缓存记录的版本号：
// v2 新增 TrackNumber 字段；v3 修复被误当作 ISO-8859-1/UTF-8 解码的 GBK 标签文本；
// v4 在修复逻辑中补充"UTF-8 中文被声明为 ISO-8859-1"的优先判定（避免二次乱码）；
// v5 补充 ID3v1 字段截断 UTF-8 的还原；v6 处理 GB18030 解码尾部的替换符（截断汉字）；
// v7 增加单汉字短标签（MCÃÎ → MC梦）的字节回环修复；
// v8 增加 Big5（繁体中文）与日文假名的候选解码，并放宽单字/短标签判定。
// 旧缓存（无 version 或版本不符）必须重新解析，避免继续返回乱码标签或 TrackNumber=0。
const tagCacheVersion = 8

// cacheEntry 是一条标签缓存记录：内存 map 与磁盘 JSON 共用同一结构。
type cacheEntry struct {
	Version  int       `json:"version"`            // 缓存版本；与 tagCacheVersion 不符时视为未命中
	Info     MediaInfo `json:"info"`               // 解析出的标签信息
	ModTime  time.Time `json:"modTime"`            // 解析时源文件的修改时间（缓存失效依据）
	CoverExt string    `json:"coverExt,omitempty"` // 封面扩展名（含点，如 ".jpg"）；空表示无封面
}

// CachedTagger 提供带两级缓存的音频标签解析：
//   - mem：以文件绝对路径为键的内存缓存（RWMutex 保护，进程内快路径）；
//   - 磁盘：标签 JSON 落在 <cacheDir>/tags/<sha256(abs)>.json，封面落在
//     <cacheDir>/covers/<sha256(abs)>.<ext>，跨进程重启复用；
//   - 两级都以缓存记录的 ModTime 是否等于当前源文件 mtime 判定有效，变化即失效并重新解析。
//
// Lookup 满足 files.TagLookup（func(absPath string) *media.MediaInfo）签名，
// 由装配方（任务 12 main）注入 files.NewHandler；本包不 import files，避免依赖环。
type CachedTagger struct {
	mu       sync.RWMutex
	mem      map[string]cacheEntry
	cacheDir string
}

// NewCachedTagger 创建标签解析器：cacheDir 为缓存根目录（config.CacheDir），
// 标签与封面分别落在其 tags/、covers/ 子目录下。
func NewCachedTagger(cacheDir string) *CachedTagger {
	return &CachedTagger{
		mem:      make(map[string]cacheEntry),
		cacheDir: cacheDir,
	}
}

// Lookup 返回 absPath 音频文件的标签信息（files.TagLookup 约定）：
//   - 扩展名不在支持清单、文件不存在或是目录 → nil（非音频/不可解析，调用方按无媒体处理）；
//   - 音频但解析不出标签（无标签或格式损坏）→ 零值 MediaInfo，结果同样进缓存，
//     避免每次目录浏览都重复读盘解析；
//   - 命中内存或磁盘缓存且 mtime 未变 → 返回缓存副本（拷贝后取址，调用方无法改到缓存本体）。
func (t *CachedTagger) Lookup(absPath string) *MediaInfo {
	// 先按扩展名分流：非音频直接 nil，不产生任何 I/O
	if !audioExts[strings.ToLower(filepath.Ext(absPath))] {
		return nil
	}
	fi, err := os.Stat(absPath)
	if err != nil || fi.IsDir() {
		// 文件不存在/不可访问/是目录：无标签可言，与"非音频"同口径返回 nil
		return nil
	}

	// 两级缓存查询（内存 → 磁盘），mtime 一致才算命中
	if e, ok := t.getCached(absPath, fi.ModTime()); ok {
		info := e.Info
		return &info
	}

	// 缓存未命中：实时解析（dhowden/tag 支持 ID3v1/v2、MP4、FLAC、OGG/Vorbis）
	e := cacheEntry{Version: tagCacheVersion, ModTime: fi.ModTime()}
	if md, err := t.parse(absPath); err == nil {
		// 标签文本统一做编码修复：部分中文音频声明 ISO-8859-1/UTF-8 但实际写入 GBK，
		// 直接使用会在文件页与音乐库中显示乱码（见 tagtext.go）
		e.Info = MediaInfo{
			Title:  repairTagText(md.Title()),
			Artist: repairTagText(md.Artist()),
			Album:  repairTagText(md.Album()),
		}
		// 曲目序号用于专辑内排序；库同时返回总数，专辑排序只需要序号本身。
		// 部分文件写作 "3/12"，dhowden/tag 已解析为 3；无该标签或非法时返回 0。
		if track, _ := md.Track(); track > 0 {
			e.Info.TrackNumber = track
		}
		// 内嵌封面落盘；写入失败仅视为无封面，不阻断标签信息返回
		if pic := md.Picture(); pic != nil && len(pic.Data) > 0 {
			if ext := t.writeCover(absPath, pic); ext != "" {
				e.Info.HasCover = true
				e.CoverExt = ext
			}
		}
	}
	// 时长与标签解析独立：即使标签缺失或解析失败，也尽量从文件头读出时长；
	// 不支持的格式（如 OGG）返回 0，前端按未知时长展示
	e.Info.Duration = readDuration(absPath)
	// 解析失败（ErrNoTagsFound/格式不识别）按"音频无标签"处理：保留零值 Info 一并缓存
	t.store(absPath, e)
	info := e.Info
	return &info
}

// CoverPath 返回 absPath 对应封面缓存文件的绝对路径；无封面或缓存文件缺失时返回 false。
// 本方法只读缓存、不触发解析：调用方（cover 端点）应先调 Lookup 完成解析与封面落盘。
func (t *CachedTagger) CoverPath(absPath string) (string, bool) {
	fi, err := os.Stat(absPath)
	if err != nil {
		return "", false
	}
	e, ok := t.getCached(absPath, fi.ModTime())
	if !ok || e.CoverExt == "" {
		return "", false
	}
	p := filepath.Join(t.cacheDir, "covers", hashKey(absPath)+e.CoverExt)
	if _, err := os.Stat(p); err != nil {
		// 缓存条目声称有封面但文件不在（缓存目录被手工清理等）：按无封面处理
		return "", false
	}
	return p, true
}

// parse 打开文件并交给 dhowden/tag 解析元数据（库要求 io.ReadSeeker）。
func (t *CachedTagger) parse(absPath string) (tag.Metadata, error) {
	f, err := os.Open(absPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return tag.ReadFrom(f)
}

// getCached 依次查内存与磁盘两级缓存；命中要求缓存记录的 ModTime 与当前 mtime 一致
// （用 Equal 比较时刻而非壁钟写法，经 JSON 序列化往返后时区表示可能变化但时刻不变）。
func (t *CachedTagger) getCached(absPath string, modTime time.Time) (cacheEntry, bool) {
	// 内存缓存：RLock 快路径，无 I/O
	t.mu.RLock()
	e, ok := t.mem[absPath]
	t.mu.RUnlock()
	if ok && e.Version == tagCacheVersion && e.ModTime.Equal(modTime) {
		return e, true
	}

	// 磁盘缓存：<cacheDir>/tags/<sha256(abs)>.json
	b, err := os.ReadFile(filepath.Join(t.cacheDir, "tags", hashKey(absPath)+".json"))
	if err != nil {
		return cacheEntry{}, false
	}
	var de cacheEntry
	if json.Unmarshal(b, &de) != nil || de.Version != tagCacheVersion || !de.ModTime.Equal(modTime) {
		// 文件损坏、缓存版本过旧或 mtime 已变：一律视为未命中，交由上层重新解析覆盖
		return cacheEntry{}, false
	}
	// 回填内存缓存，后续访问走 RLock 快路径
	t.mu.Lock()
	t.mem[absPath] = de
	t.mu.Unlock()
	return de, true
}

// store 把解析结果写入内存与磁盘两级缓存；
// 磁盘写入失败仅放弃持久化（下次重启重新解析），不影响本次返回结果。
func (t *CachedTagger) store(absPath string, e cacheEntry) {
	t.mu.Lock()
	t.mem[absPath] = e
	t.mu.Unlock()

	dir := filepath.Join(t.cacheDir, "tags")
	if os.MkdirAll(dir, 0o755) != nil {
		return
	}
	if b, err := json.Marshal(e); err == nil {
		_ = os.WriteFile(filepath.Join(dir, hashKey(absPath)+".json"), b, 0o644)
	}
}

// writeCover 把内嵌封面写入 <cacheDir>/covers/<sha256(abs)>.<ext> 并返回扩展名（含点）；
// 任何失败返回空串（视为无封面）。
func (t *CachedTagger) writeCover(absPath string, pic *tag.Picture) string {
	// 库给出的 Ext 无前导点且只识别 jpeg/png；其余内嵌图按字节魔数兜底
	ext := "." + strings.ToLower(strings.TrimPrefix(pic.Ext, "."))
	if ext == "." {
		ext = picExtFromMagic(pic.Data)
	}
	if ext == "." {
		return ""
	}
	dir := filepath.Join(t.cacheDir, "covers")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return ""
	}
	out := filepath.Join(dir, hashKey(absPath)+ext)
	if err := os.WriteFile(out, pic.Data, 0o644); err != nil {
		return ""
	}
	return ext
}

// picExtFromMagic 按图片字节魔数推断扩展名（dhowden/tag 只映射 jpeg/png 的 MIME，
// GIF 等其余内嵌图由此兜底）；无法识别返回空串。
func picExtFromMagic(data []byte) string {
	switch {
	case len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		return ".jpg" // JPEG：FF D8 FF
	case len(data) >= 4 && string(data[:4]) == "\x89PNG":
		return ".png" // PNG：89 50 4E 47
	case len(data) >= 6 && (string(data[:6]) == "GIF87a" || string(data[:6]) == "GIF89a"):
		return ".gif"
	}
	return ""
}

// hashKey 以绝对路径的 sha256 十六进制串作为缓存文件名键：
// 路径可能包含分隔符/非法文件名字符，哈希后统一为定长安全文件名（简报锁定布局）。
func hashKey(absPath string) string {
	sum := sha256.Sum256([]byte(absPath))
	return hex.EncodeToString(sum[:])
}
