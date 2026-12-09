package plugins

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// stateFileName 是插件启用状态与配置的持久化文件名，
// 存放在 plugin_data_dir 根目录（不进入任何插件的沙箱目录）。
const stateFileName = "state.json"

// State 是全部插件的持久化状态。
type State struct {
	// Enabled 记录每个插件是否启用；未出现的插件使用清单的 default_enabled
	Enabled map[string]bool `json:"enabled"`
	// Config 记录每个插件用户保存的配置值；未出现的键使用清单默认值
	Config map[string]map[string]any `json:"config"`
}

// stateStore 是并发安全的状态存储，修改后原子写盘。
type stateStore struct {
	// path 是 state.json 的路径
	path string
	mu   sync.RWMutex
	// data 是内存中的最新状态
	data State
}

// openState 读取状态文件；文件不存在时创建空状态。
// 文件损坏时返回错误，避免静默覆盖用户配置。
func openState(path string) (*stateStore, error) {
	s := &stateStore{path: path, data: State{
		Enabled: make(map[string]bool),
		Config:  make(map[string]map[string]any),
	}}
	data, err := os.ReadFile(path)
	if err != nil {
		if !os.IsNotExist(err) {
			return nil, fmt.Errorf("读取插件状态 %s: %w", path, err)
		}
		// 首次启动：写入空状态，便于用户直接查看与备份
		if err := s.persistLocked(); err != nil {
			return nil, err
		}
		return s, nil
	}
	if err := json.Unmarshal(data, &s.data); err != nil {
		return nil, fmt.Errorf("解析插件状态 %s: %w", path, err)
	}
	// 容忍手工编辑后字段缺失
	if s.data.Enabled == nil {
		s.data.Enabled = make(map[string]bool)
	}
	if s.data.Config == nil {
		s.data.Config = make(map[string]map[string]any)
	}
	return s, nil
}

// enabled 返回插件是否启用：状态文件优先，未记录时用清单默认值。
func (s *stateStore) enabled(id string, fallback bool) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if v, ok := s.data.Enabled[id]; ok {
		return v
	}
	return fallback
}

// setEnabled 保存插件启用状态。
func (s *stateStore) setEnabled(id string, enabled bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data.Enabled[id] = enabled
	return s.persistLocked()
}

// configValues 返回合并后的配置：清单默认值 + 用户保存值。
func (s *stateStore) configValues(id string, defaults map[string]any) map[string]any {
	s.mu.RLock()
	defer s.mu.RUnlock()
	// 先复制默认值，避免调用方修改清单默认配置
	merged := make(map[string]any, len(defaults))
	for k, v := range defaults {
		merged[k] = v
	}
	for k, v := range s.data.Config[id] {
		merged[k] = v
	}
	return merged
}

// setConfig 保存插件配置（调用方已完成键与类型校验）。
func (s *stateStore) setConfig(id string, values map[string]any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data.Config[id] = values
	return s.persistLocked()
}

// persistLocked 以「临时文件 + 重命名」原子写入状态文件。
func (s *stateStore) persistLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("创建插件状态目录: %w", err)
	}
	data, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return fmt.Errorf("编码插件状态: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return fmt.Errorf("写入插件状态 %s: %w", tmp, err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return fmt.Errorf("替换插件状态 %s: %w", s.path, err)
	}
	return nil
}

// 日志级别
const (
	LogInfo  = "info"
	LogWarn  = "warn"
	LogError = "error"
)

// LogEntry 是插件运行期间产生的一条日志，仅保存在内存中（最近若干条）。
type LogEntry struct {
	Time    time.Time `json:"time"`
	Level   string    `json:"level"`
	Message string    `json:"message"`
}

// logStore 是每个插件独立的环形日志缓冲区。
type logStore struct {
	mu      sync.RWMutex
	entries map[string][]LogEntry
	// limit 是每个插件保留的最大条数
	limit int
}

// newLogStore 创建日志缓冲区，最多保留 limit 条/插件。
func newLogStore(limit int) *logStore {
	return &logStore{entries: make(map[string][]LogEntry), limit: limit}
}

// add 追加一条日志；超出上限时丢弃最早的一条。
func (l *logStore) add(id, level, message string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	entries := append(l.entries[id], LogEntry{Time: time.Now(), Level: level, Message: message})
	if len(entries) > l.limit {
		entries = entries[len(entries)-l.limit:]
	}
	l.entries[id] = entries
}

// list 返回指定插件日志的副本（按时间正序）。
func (l *logStore) list(id string) []LogEntry {
	l.mu.RLock()
	defer l.mu.RUnlock()
	src := l.entries[id]
	out := make([]LogEntry, len(src))
	copy(out, src)
	return out
}

// clear 清空指定插件日志。
func (l *logStore) clear(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.entries, id)
}
