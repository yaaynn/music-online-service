// Package settings 负责运行时设置的读写与持久化。
// 与启动配置（config）不同，这里的开关可以在界面中随时修改并立即生效，
// 默认保存在数据库同目录的 settings.json 中，重启后保留。
package settings

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// Settings 是可在界面中修改的运行时设置。
type Settings struct {
	// OfflineMode 开启后后端不发起任何外网请求，只与本机存储通讯
	OfflineMode bool `json:"offlineMode"`
	// AutoLoadLyrics 开启后，播放到没有歌词的歌曲时自动搜索并绑定第一条结果
	AutoLoadLyrics bool `json:"autoLoadLyrics"`
}

// 默认值：自动加载歌词开启，离线模式关闭
func defaultSettings() Settings {
	return Settings{AutoLoadLyrics: true}
}

// Store 是并发安全的设置存储，读写会同步到 JSON 文件。
type Store struct {
	// path 是 settings.json 的绝对或相对路径
	path string
	mu   sync.RWMutex
	// value 是内存中的最新设置
	value Settings
}

// Open 读取设置文件；文件不存在时写入默认值。
// 文件存在但内容损坏时直接报错，避免静默覆盖用户的设置。
func Open(path string) (*Store, error) {
	store := &Store{path: path, value: defaultSettings()}
	data, err := os.ReadFile(path)
	if err != nil {
		if !os.IsNotExist(err) {
			return nil, fmt.Errorf("读取设置文件 %s: %w", path, err)
		}
		// 首次启动：创建默认设置文件，便于用户直接查看与编辑
		if err := store.persist(store.value); err != nil {
			return nil, err
		}
		return store, nil
	}
	if err := json.Unmarshal(data, &store.value); err != nil {
		return nil, fmt.Errorf("解析设置文件 %s: %w", path, err)
	}
	return store, nil
}

// Get 返回当前设置的副本。
func (s *Store) Get() Settings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.value
}

// Update 覆盖保存设置；写盘成功后才更新内存，保证读写一致。
func (s *Store) Update(next Settings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.persist(next); err != nil {
		return err
	}
	s.value = next
	return nil
}

// OfflineMode 返回是否处于离线模式；调用方每次读取最新值，开关立即生效。
func (s *Store) OfflineMode() bool {
	if s == nil {
		return false
	}
	return s.Get().OfflineMode
}

// AutoLoadLyrics 返回是否开启自动加载歌词。
func (s *Store) AutoLoadLyrics() bool {
	if s == nil {
		return false
	}
	return s.Get().AutoLoadLyrics
}

// persist 以「临时文件 + 重命名」原子写入设置，避免进程中断留下半截 JSON。
// 调用方需自行持有写锁（Open 初始化阶段除外）。
func (s *Store) persist(value Settings) error {
	if dir := filepath.Dir(s.path); dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("创建设置目录 %s: %w", dir, err)
		}
	}
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return fmt.Errorf("编码设置: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return fmt.Errorf("写入设置文件 %s: %w", tmp, err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return fmt.Errorf("替换设置文件 %s: %w", s.path, err)
	}
	return nil
}
