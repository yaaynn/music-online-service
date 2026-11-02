package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestLoadDefaults 验证：空配置文件加载后，各字段补齐为默认值。
func TestLoadDefaults(t *testing.T) {
	// Load 会按默认 db_path 在当前工作目录（go test 时为包目录）生成 data/jwt_secret，
	// 为避免在源码树中留下密钥文件，注册清理逻辑在测试结束后删除该目录。
	if wd, err := os.Getwd(); err == nil {
		t.Cleanup(func() { _ = os.RemoveAll(filepath.Join(wd, "data")) })
	}

	// 在临时目录中准备一个空的配置文件
	path := filepath.Join(t.TempDir(), "config.toml")
	if err := os.WriteFile(path, []byte(""), 0644); err != nil {
		t.Fatalf("写入空配置文件失败: %v", err)
	}

	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("加载空配置文件不应报错，实际: %v", err)
	}

	// 逐项断言默认值
	if cfg.Listen != ":8080" {
		t.Errorf("Listen 默认值应为 \":8080\"，实际: %q", cfg.Listen)
	}
	if cfg.StorageDir != "./storage" {
		t.Errorf("StorageDir 默认值应为 \"./storage\"，实际: %q", cfg.StorageDir)
	}
	if cfg.CacheDir != "./cache" {
		t.Errorf("CacheDir 默认值应为 \"./cache\"，实际: %q", cfg.CacheDir)
	}
	if cfg.DBPath != "./data/users.db" {
		t.Errorf("DBPath 默认值应为 \"./data/users.db\"，实际: %q", cfg.DBPath)
	}
	if cfg.AccessTTLHours != 720 {
		t.Errorf("AccessTTLHours 默认值应为 720，实际: %d", cfg.AccessTTLHours)
	}
	if cfg.RefreshTTLHours != 1440 {
		t.Errorf("RefreshTTLHours 默认值应为 1440，实际: %d", cfg.RefreshTTLHours)
	}
	if cfg.UploadTTLHours != 24 {
		t.Errorf("UploadTTLHours 默认值应为 24，实际: %d", cfg.UploadTTLHours)
	}
}

// TestLoadGeneratesSecret 验证：jwt_secret 为空时自动生成 64 位 hex 密钥，
// 以 0600 权限写入数据库同目录的 jwt_secret 文件，且再次 Load 读回同一值。
func TestLoadGeneratesSecret(t *testing.T) {
	// 在临时目录中准备配置文件，仅指定 db_path 指向临时目录，jwt_secret 留空
	tmpDir := t.TempDir()
	path := filepath.Join(tmpDir, "config.toml")
	content := "db_path = \"" + filepath.ToSlash(filepath.Join(tmpDir, "users.db")) + "\"\n"
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatalf("写入配置文件失败: %v", err)
	}

	// 第一次 Load：应自动生成密钥并落盘
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("第一次 Load 不应报错，实际: %v", err)
	}
	secret := cfg.JWTSecret

	// 断言：密钥非空且为 64 位 hex 字符
	if len(secret) != 64 {
		t.Fatalf("生成的密钥长度应为 64，实际: %d", len(secret))
	}
	for i, c := range secret {
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')
		if !isHex {
			t.Fatalf("密钥第 %d 个字符 %q 不是小写 hex 字符", i, c)
		}
	}

	// 断言：密钥文件位于数据库所在目录，内容与返回值一致
	secretPath := filepath.Join(filepath.Dir(cfg.DBPath), "jwt_secret")
	data, err := os.ReadFile(secretPath)
	if err != nil {
		t.Fatalf("读取密钥文件 %s 失败: %v", secretPath, err)
	}
	if string(data) != secret {
		t.Errorf("密钥文件内容应与 JWTSecret 一致，文件: %q，返回: %q", string(data), secret)
	}

	// 断言：密钥文件权限为 0600
	info, err := os.Stat(secretPath)
	if err != nil {
		t.Fatalf("获取密钥文件信息失败: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0600 {
		t.Errorf("密钥文件权限应为 0600，实际: %o", perm)
	}

	// 第二次 Load：配置中 jwt_secret 仍为空，应从文件读回同一值
	cfg2, err := Load(path)
	if err != nil {
		t.Fatalf("第二次 Load 不应报错，实际: %v", err)
	}
	if cfg2.JWTSecret != secret {
		t.Errorf("第二次 Load 应读回同一密钥，期望: %q，实际: %q", secret, cfg2.JWTSecret)
	}
}

// TestLoadCustomValues 验证：配置文件中显式指定的值不会被默认值覆盖。
func TestLoadCustomValues(t *testing.T) {
	tmpDir := t.TempDir()
	path := filepath.Join(tmpDir, "config.toml")
	content := strings.Join([]string{
		"listen = \":9090\"",
		"storage_dir = \"" + filepath.ToSlash(filepath.Join(tmpDir, "store")) + "\"",
		"cache_dir = \"" + filepath.ToSlash(filepath.Join(tmpDir, "c")) + "\"",
		"db_path = \"" + filepath.ToSlash(filepath.Join(tmpDir, "db.sqlite")) + "\"",
		"access_ttl_hours = 24",
		"refresh_ttl_hours = 48",
		"upload_ttl_hours = 12",
		"jwt_secret = \"preset-secret\"",
	}, "\n")
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatalf("写入配置文件失败: %v", err)
	}

	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("加载自定义配置不应报错，实际: %v", err)
	}
	if cfg.Listen != ":9090" {
		t.Errorf("Listen 应为 \":9090\"，实际: %q", cfg.Listen)
	}
	if cfg.AccessTTLHours != 24 {
		t.Errorf("AccessTTLHours 应为 24，实际: %d", cfg.AccessTTLHours)
	}
	if cfg.RefreshTTLHours != 48 {
		t.Errorf("RefreshTTLHours 应为 48，实际: %d", cfg.RefreshTTLHours)
	}
	if cfg.UploadTTLHours != 12 {
		t.Errorf("UploadTTLHours 应为 12，实际: %d", cfg.UploadTTLHours)
	}
	if cfg.JWTSecret != "preset-secret" {
		t.Errorf("显式配置的 jwt_secret 应原样保留，实际: %q", cfg.JWTSecret)
	}
	// 显式提供密钥时不应生成密钥文件
	if _, err := os.Stat(filepath.Join(tmpDir, "jwt_secret")); !os.IsNotExist(err) {
		t.Errorf("显式提供 jwt_secret 时不应生成密钥文件，stat err: %v", err)
	}
}
