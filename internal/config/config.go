// Package config 负责加载与管理应用配置：
// 读取 TOML 配置文件，为未指定的字段补齐默认值，
// 并在 JWT 密钥为空时自动生成密钥并持久化到磁盘。
package config

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/BurntSushi/toml"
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
