// 歌词关联库：把「歌曲虚拟路径 → 歌词文件」的映射持久化到 JSON 索引，
// 歌词文件本体统一存放在同一目录下，避免依赖音频文件的标题等元数据。
// 索引以歌曲路径为键（不使用元数据哈希）：没有标签的文件同样可以建立关联；
// 文件重命名/移动/删除由 files.Mutator 的 PathSyncer 回调同步更新。
package lyrics

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// indexVersion 是索引文件的版本号，后续结构变更时用于迁移。
const indexVersion = 1

// Entry 是一首歌曲的歌词关联记录。
type Entry struct {
	Lyrics      string    `json:"lyrics"`                // 原文歌词文件名（位于歌词目录内）
	Translation string    `json:"translation,omitempty"` // 翻译歌词文件名；无翻译时为空
	Source      string    `json:"source"`                // 来源：local / stored / lrclib
	Title       string    `json:"title,omitempty"`       // 搜索展示用快照（可为空）
	Artist      string    `json:"artist,omitempty"`      // 搜索展示用快照（可为空）
	Album       string    `json:"album,omitempty"`       // 搜索展示用快照（可为空）
	Duration    float64   `json:"duration,omitempty"`    // 时长（秒）；0 表示未知
	UpdatedAt   time.Time `json:"updatedAt"`             // 最近一次绑定的时间
}

// indexFile 是 index.json 的磁盘结构。
type indexFile struct {
	Version int              `json:"version"`
	Songs   map[string]Entry `json:"songs"`
}

// Store 是歌词关联库：内存索引 + 原子写盘，进程内串行访问。
type Store struct {
	mu      sync.Mutex
	dir     string             // 歌词目录（index.json 与歌词文件同目录）
	index   string             // index.json 的绝对路径
	entries map[string]Entry   // 歌曲虚拟路径 → 关联记录
}

// OpenStore 打开（或初始化）歌词目录：
//   - 目录不存在时自动创建；
//   - index.json 不存在视为空索引；
//   - index.json 损坏时改名为 index.json.bak 后以空索引启动，避免覆盖用户数据。
func OpenStore(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("创建歌词目录 %s: %w", dir, err)
	}
	s := &Store{
		dir:     dir,
		index:   filepath.Join(dir, "index.json"),
		entries: make(map[string]Entry),
	}
	data, err := os.ReadFile(s.index)
	switch {
	case err == nil:
		var idx indexFile
		if jsonErr := json.Unmarshal(data, &idx); jsonErr != nil {
			// 损坏的索引不静默丢弃：备份后从空索引继续
			backup := s.index + ".bak"
			_ = os.Rename(s.index, backup)
			fmt.Fprintf(os.Stderr, "歌词索引损坏，已备份为 %s: %v\n", backup, jsonErr)
			break
		}
		if idx.Songs != nil {
			s.entries = idx.Songs
		}
	case os.IsNotExist(err):
		// 首次启动：空索引即可
	default:
		return nil, fmt.Errorf("读取歌词索引 %s: %w", s.index, err)
	}
	return s, nil
}

// Dir 返回歌词目录（歌词文件与索引所在目录）。
func (s *Store) Dir() string {
	return s.dir
}

// Get 查询某首歌的关联记录；返回副本，调用方修改不会影响索引。
func (s *Store) Get(song string) (Entry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.entries[song]
	return e, ok
}

// Bind 覆盖写入一首歌的关联记录并立即落盘。
func (s *Store) Bind(song string, e Entry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.entries[song] = e
	if err := s.saveLocked(); err != nil {
		// 落盘失败时回滚内存，避免内存与磁盘长期不一致
		delete(s.entries, song)
		return err
	}
	return nil
}

// Unbind 解除一首歌的关联；索引落盘失败时恢复原记录。
func (s *Store) Unbind(song string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, ok := s.entries[song]
	if !ok {
		return false, nil
	}
	delete(s.entries, song)
	if err := s.saveLocked(); err != nil {
		s.entries[song] = prev
		return false, err
	}
	return true, nil
}

// Relocate 在文件重命名/移动后迁移索引键：
// 目录级联时把 oldPath 本身及其所有子路径一起迁到新路径下。
func (s *Store) Relocate(oldPath, newPath string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for key, entry := range s.entries {
		switch {
		case key == oldPath:
			delete(s.entries, key)
			s.entries[newPath] = entry
			changed = true
		case strings.HasPrefix(key, oldPath+"/"):
			delete(s.entries, key)
			s.entries[newPath+key[len(oldPath):]] = entry
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return s.saveLocked()
}

// Remove 在文件被删除/移入回收站后清理索引：
// 同时匹配路径本身与其子路径（目录级联）。
func (s *Store) Remove(paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for key := range s.entries {
		for _, p := range paths {
			if key == p || strings.HasPrefix(key, p+"/") {
				delete(s.entries, key)
				changed = true
				break
			}
		}
	}
	if !changed {
		return nil
	}
	return s.saveLocked()
}

// List 返回全部关联记录的快照，按歌曲路径升序，便于稳定展示与搜索。
func (s *Store) List() map[string]Entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]Entry, len(s.entries))
	for k, v := range s.entries {
		out[k] = v
	}
	return out
}

// Keys 返回索引中全部歌曲路径的有序切片（用于搜索结果排序）。
func (s *Store) Keys() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	keys := make([]string, 0, len(s.entries))
	for k := range s.entries {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// WriteLyrics 把歌词文本写入歌词目录并返回文件名；
// 文件名由调用方保证唯一（如 lrclib-<id>.lrc），重复写入即为覆盖。
func (s *Store) WriteLyrics(name string, data []byte) error {
	path := filepath.Join(s.dir, name)
	if err := os.WriteFile(path, data, 0o644); err != nil {
		return fmt.Errorf("写入歌词文件 %s: %w", name, err)
	}
	return nil
}

// ReadLyrics 读取歌词目录内的歌词文件内容。
func (s *Store) ReadLyrics(name string) ([]byte, error) {
	if name == "" {
		return nil, os.ErrNotExist
	}
	return os.ReadFile(filepath.Join(s.dir, name))
}

// HasLyrics 判断歌词目录内是否存在指定文件。
func (s *Store) HasLyrics(name string) bool {
	if name == "" {
		return false
	}
	fi, err := os.Stat(filepath.Join(s.dir, name))
	return err == nil && fi.Mode().IsRegular()
}

// LyricsFiles 列出歌词目录内的全部 .lrc 文件（不含翻译文件与索引），按名称升序。
func (s *Store) LyricsFiles() []string {
	items, err := os.ReadDir(s.dir)
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(items))
	for _, item := range items {
		if item.IsDir() {
			continue
		}
		name := item.Name()
		if !strings.HasSuffix(strings.ToLower(name), ".lrc") || strings.HasSuffix(strings.ToLower(name), ".trans.lrc") {
			continue
		}
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// saveLocked 原子写索引：先写同目录临时文件，再 rename 覆盖，
// 避免进程中断留下半截 JSON。调用方必须已持有 s.mu。
func (s *Store) saveLocked() error {
	idx := indexFile{Version: indexVersion, Songs: s.entries}
	data, err := json.MarshalIndent(idx, "", "  ")
	if err != nil {
		return fmt.Errorf("编码歌词索引: %w", err)
	}
	tmp, err := os.CreateTemp(s.dir, ".index-*.json")
	if err != nil {
		return fmt.Errorf("创建歌词索引临时文件: %w", err)
	}
	tmpName := tmp.Name()
	// 写失败时清理临时文件，避免目录里堆积垃圾
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return fmt.Errorf("写歌词索引: %w", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("关闭歌词索引临时文件: %w", err)
	}
	if err := os.Rename(tmpName, s.index); err != nil {
		os.Remove(tmpName)
		return fmt.Errorf("替换歌词索引: %w", err)
	}
	return nil
}
