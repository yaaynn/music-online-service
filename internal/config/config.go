// Package config 负责加载与管理应用配置：
// 读取 TOML 配置文件，为未指定的字段补齐默认值，
// 并在 JWT 密钥为空时自动生成密钥并持久化到磁盘。
package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/BurntSushi/toml"

	"music-online-service/internal/roots"
)

// secretFileName 是 JWT 密钥文件的文件名，存放在数据库文件所在目录下。
const secretFileName = "jwt_secret"

// Config 是应用配置结构，字段通过 toml 标签与 TOML 键一一对应。
type Config struct {
	Listen          string `toml:"listen"`            // HTTP 监听地址，默认 ":8080"
	StorageDir      string `toml:"storage_dir"`       // 文件存储目录，默认 "./storage"
	CacheDir        string `toml:"cache_dir"`         // 缓存目录，默认 "./cache"
	DBPath          string `toml:"db_path"`           // SQLite 数据库路径，默认 "./data/users.db"
	AccessTTLHours  int    `toml:"access_ttl_hours"`  // 访问令牌有效期（小时），默认 720（30 天）
	RefreshTTLHours int    `toml:"refresh_ttl_hours"` // 刷新令牌有效期（小时），默认 1440（60 天）
	UploadTTLHours  int    `toml:"upload_ttl_hours"`  // 上传会话空闲有效期（小时），默认 24
	JWTSecret       string `toml:"jwt_secret"`        // JWT 签名密钥，为空时自动生成
	// 插件目录：存放插件清单与 WASM 模块，服务只读访问，默认 "./plugins"。
	PluginsDir string `toml:"plugins_dir"`
	// 插件数据目录：每个插件在此拥有独立子目录，用于下载缓存与配置持久化，
	// 默认 "./data/plugins"；与插件目录分离，保证插件代码只读、数据可写。
	PluginDataDir string `toml:"plugin_data_dir"`
	// HTTPS 证书与私钥路径：二者同时配置时服务以 TLS 启动，只配置一个会拒绝加载。
	// 监听端口仍由 listen 决定，不额外开放 HTTP 端口。
	TLSCert string `toml:"tls_cert"` // 证书文件（PEM）路径
	TLSKey  string `toml:"tls_key"`  // 私钥文件（PEM）路径
	// 只读库列表：每项以 [[libraries]] 配置，挂载为文件树的顶层虚拟目录。
	// storage_dir 是唯一可写根，只读库不接受上传与任何变更操作。
	Libraries []roots.Library `toml:"libraries"`
}

// Load 从 path 读取 TOML 配置文件，为空字段补齐默认值。
// 若 jwt_secret 为空，则从数据库同目录的 jwt_secret 文件读取；
// 文件不存在时生成 64 位 hex 随机密钥并以 0600 权限落盘。
func Load(path string) (*Config, error) {
	cfg := &Config{}
	if _, err := toml.DecodeFile(path, cfg); err != nil {
		return nil, fmt.Errorf("解析配置文件 %s: %w", path, err)
	}

	// 逐项补齐默认值（仅当配置未指定，即字段为零值时）
	if cfg.Listen == "" {
		cfg.Listen = ":8080"
	}
	if cfg.StorageDir == "" {
		cfg.StorageDir = "./storage"
	}
	if cfg.CacheDir == "" {
		cfg.CacheDir = "./cache"
	}
	if cfg.DBPath == "" {
		cfg.DBPath = "./data/users.db"
	}
	if cfg.AccessTTLHours == 0 {
		cfg.AccessTTLHours = 720
	}
	if cfg.RefreshTTLHours == 0 {
		cfg.RefreshTTLHours = 1440
	}
	if cfg.UploadTTLHours == 0 {
		cfg.UploadTTLHours = 24
	}
	// 插件目录与插件数据目录：未配置时使用仓库内的默认位置，
	// 两者分离（代码只读、数据可写），Docker 部署时分别挂载
	if cfg.PluginsDir == "" {
		cfg.PluginsDir = "./plugins"
	}
	if cfg.PluginDataDir == "" {
		cfg.PluginDataDir = "./data/plugins"
	}

	// TLS 证书与私钥必须成对出现：只配置一个时拒绝启动，
	// 避免服务静默回退到 HTTP 而让令牌在局域网中明文传输。
	if (cfg.TLSCert == "") != (cfg.TLSKey == "") {
		return nil, errors.New("tls_cert 与 tls_key 必须同时配置")
	}

	// 只读库配置校验：名称合法性/唯一性、路径互不重叠、不与存储根重叠，
	// 且不得与存储根已有顶层条目重名（否则同一虚拟名字会同时指向两处）。
	if err := validateLibraries(cfg.StorageDir, cfg.Libraries); err != nil {
		return nil, err
	}

	// 密钥为空时，读取或生成密钥文件
	if cfg.JWTSecret == "" {
		secret, err := loadOrCreateSecret(filepath.Dir(cfg.DBPath))
		if err != nil {
			return nil, err
		}
		cfg.JWTSecret = secret
	}

	return cfg, nil
}

// loadOrCreateSecret 返回 dir/jwt_secret 文件中的密钥。
// 文件不存在（或内容为空白）时，生成 32 字节随机数的 64 位 hex 编码，
// 先创建目录再以 0600 权限写入文件，保证密钥仅所有者可读。
func loadOrCreateSecret(dir string) (string, error) {
	secretPath := filepath.Join(dir, secretFileName)

	// 尝试读取已有密钥文件；文件不存在属预期情况，其余读取错误直接返回
	data, err := os.ReadFile(secretPath)
	if err == nil {
		// 去除首尾空白（容忍手动编辑文件时带入的换行等）
		if secret := strings.TrimSpace(string(data)); secret != "" {
			return secret, nil
		}
		// 文件存在但内容为空：视为无有效密钥，继续走生成流程
	} else if !os.IsNotExist(err) {
		return "", fmt.Errorf("读取密钥文件 %s: %w", secretPath, err)
	}

	// 生成 32 字节密码学安全随机数，编码为 64 位小写 hex 字符串
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("生成 JWT 密钥: %w", err)
	}
	secret := hex.EncodeToString(buf)

	// 确保密钥所在目录存在（默认 db_path 的 data 目录可能尚未创建）
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", fmt.Errorf("创建密钥目录 %s: %w", dir, err)
	}
	// 以 0600 权限写入，防止其他用户读取密钥
	if err := os.WriteFile(secretPath, []byte(secret), 0600); err != nil {
		return "", fmt.Errorf("写入密钥文件 %s: %w", secretPath, err)
	}

	return secret, nil
}

// validateLibraries 校验只读库配置，规则（与计划一致）：
//   - 名称是单个路径段：非空、不含分隔符、不是 "."/".."，且不与 ".trash" 冲突；
//   - 名称在忽略大小写时唯一，且不与存储根已有顶层条目重名（同一虚拟名会指向两处）；
//   - 路径非空，且彼此、与存储根均不得重叠（相等或祖先/后代关系）。
//
// 存储根尚不存在时视为没有顶层条目（服务启动时会先创建存储根）；
// 其余读取存储根失败（权限等）直接报错，避免在未知布局上启动。
func validateLibraries(storageDir string, libs []roots.Library) error {
	// 未配置只读库时无需任何校验，也不触碰磁盘
	if len(libs) == 0 {
		return nil
	}

	absStorage, err := filepath.Abs(storageDir)
	if err != nil {
		return fmt.Errorf("解析存储目录 %q: %w", storageDir, err)
	}

	// 收集存储根已有顶层条目名（不存在视为空目录）；用于挂载名冲突检测
	var topLevel []string
	if entries, err := os.ReadDir(absStorage); err == nil {
		topLevel = make([]string, 0, len(entries))
		for _, e := range entries {
			topLevel = append(topLevel, e.Name())
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("读取存储目录 %q: %w", absStorage, err)
	}

	seenNames := make(map[string]bool, len(libs)) // 已占用的挂载名（小写）
	seenPaths := make([]string, 0, len(libs))     // 已校验的库绝对路径
	for i, lib := range libs {
		if err := validateLibraryName(lib.Name); err != nil {
			return fmt.Errorf("libraries[%d] %v", i, err)
		}

		// 名称忽略大小写唯一：macOS 大小写不敏感文件系统下 "Music"/"music" 是同一虚拟名
		key := strings.ToLower(lib.Name)
		if seenNames[key] {
			return fmt.Errorf("libraries[%d] 名称 %q 与前面的只读库重复", i, lib.Name)
		}
		seenNames[key] = true

		// 与存储根已有顶层条目重名：浏览时同一名字无法同时指向存储与只读库
		for _, name := range topLevel {
			if strings.EqualFold(name, lib.Name) {
				return fmt.Errorf("libraries[%d] 名称 %q 与存储目录中的同名条目冲突", i, lib.Name)
			}
		}

		// 物理路径必填
		if strings.TrimSpace(lib.Path) == "" {
			return fmt.Errorf("libraries[%d] %q 的 path 不能为空", i, lib.Name)
		}
		absPath, err := filepath.Abs(lib.Path)
		if err != nil {
			return fmt.Errorf("libraries[%d] 解析路径 %q: %w", i, lib.Path, err)
		}

		// 与存储根重叠：同一物理目录出现两次会破坏「可写/只读」边界
		if pathsOverlap(absStorage, absPath) {
			return fmt.Errorf("libraries[%d] 路径 %q 与存储目录 %q 重叠", i, lib.Path, storageDir)
		}

		// 与前面已校验的库路径重叠：嵌套挂载会让同一文件出现在两个虚拟路径下
		for j, prev := range seenPaths {
			if pathsOverlap(prev, absPath) {
				return fmt.Errorf("libraries[%d] 路径 %q 与 libraries[%d] 的路径重叠", i, lib.Path, j)
			}
		}
		seenPaths = append(seenPaths, absPath)
	}

	return nil
}

// validateLibraryName 校验只读库挂载名是单个合法路径段。
func validateLibraryName(name string) error {
	switch {
	case strings.TrimSpace(name) == "":
		return fmt.Errorf("名称不能为空")
	case name == "." || name == "..":
		return fmt.Errorf("名称 %q 不能是目录引用名", name)
	case strings.ContainsAny(name, `/\`):
		return fmt.Errorf("名称 %q 不能包含路径分隔符", name)
	case strings.EqualFold(name, ".trash"):
		return fmt.Errorf("名称 %q 与回收站保留目录名冲突", name)
	default:
		return nil
	}
}

// pathsOverlap 判断两个绝对路径是否相等或存在祖先/后代关系。
// 用 path+分隔符做前缀比较，避免 "/a" 与 "/ab" 这类仅字符串前缀相似被误判。
func pathsOverlap(a, b string) bool {
	if a == b {
		return true
	}
	sep := string(filepath.Separator)
	return strings.HasPrefix(a, b+sep) || strings.HasPrefix(b, a+sep)
}
