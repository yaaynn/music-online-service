package config

import (
	"fmt"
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
	// 插件目录与插件数据目录分离：代码只读、数据可写
	if cfg.PluginsDir != "./plugins" {
		t.Errorf("PluginsDir 默认值应为 \"./plugins\"，实际: %q", cfg.PluginsDir)
	}
	if cfg.PluginDataDir != "./data/plugins" {
		t.Errorf("PluginDataDir 默认值应为 \"./data/plugins\"，实际: %q", cfg.PluginDataDir)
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

// TestLoadLibraries 验证 [[libraries]] 数组正确解析为只读库列表，
// 且合法的多库配置可以正常加载。
func TestLoadLibraries(t *testing.T) {
	tmpDir := t.TempDir()
	storage := filepath.Join(tmpDir, "storage")
	libA := filepath.Join(tmpDir, "lib-a")
	libB := filepath.Join(tmpDir, "lib-b")
	for _, dir := range []string{storage, libA, libB} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatalf("创建测试目录 %q: %v", dir, err)
		}
	}

	path := filepath.Join(tmpDir, "config.toml")
	content := fmt.Sprintf(`storage_dir = %q
db_path = %q
jwt_secret = "preset-secret"

[[libraries]]
name = "音乐库"
path = %q

[[libraries]]
name = "归档"
path = %q
`, storage, filepath.Join(tmpDir, "users.db"), libA, libB)
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatalf("写入配置文件失败: %v", err)
	}

	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("合法的只读库配置不应报错: %v", err)
	}
	if len(cfg.Libraries) != 2 {
		t.Fatalf("应解析出 2 个只读库，实际 %d: %+v", len(cfg.Libraries), cfg.Libraries)
	}
	if cfg.Libraries[0].Name != "音乐库" || cfg.Libraries[0].Path != libA {
		t.Errorf("第一个只读库解析错误: %+v", cfg.Libraries[0])
	}
	if cfg.Libraries[1].Name != "归档" || cfg.Libraries[1].Path != libB {
		t.Errorf("第二个只读库解析错误: %+v", cfg.Libraries[1])
	}
}

// TestLoadTLSRequiresBothFiles 验证 HTTPS 证书与私钥必须成对配置：
// 只给其中一个时拒绝加载，避免服务静默回退到 HTTP。
func TestLoadTLSRequiresBothFiles(t *testing.T) {
	tmpDir := t.TempDir()
	base := fmt.Sprintf("db_path = %q\njwt_secret = \"preset-secret\"\n",
		filepath.Join(tmpDir, "users.db"))

	cases := []struct {
		name    string
		tls     string
		wantErr bool
	}{
		{name: "只配置证书", tls: fmt.Sprintf("tls_cert = %q\n", filepath.Join(tmpDir, "cert.pem")), wantErr: true},
		{name: "只配置私钥", tls: fmt.Sprintf("tls_key = %q\n", filepath.Join(tmpDir, "key.pem")), wantErr: true},
		{name: "证书与私钥成对配置", tls: fmt.Sprintf("tls_cert = %q\ntls_key = %q\n",
			filepath.Join(tmpDir, "cert.pem"), filepath.Join(tmpDir, "key.pem"))},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(tmpDir, fmt.Sprintf("tls-case-%d.toml", i))
			if err := os.WriteFile(path, []byte(base+tc.tls), 0644); err != nil {
				t.Fatalf("写入配置文件失败: %v", err)
			}

			cfg, err := Load(path)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("配置应被拒绝，实际加载成功")
				}
				return
			}
			if err != nil {
				t.Fatalf("成对配置不应报错，实际: %v", err)
			}
			// 成对配置时字段应原样保留，供启动阶段启用 TLS
			if cfg.TLSCert == "" || cfg.TLSKey == "" {
				t.Errorf("TLS 路径应保留，实际 cert=%q key=%q", cfg.TLSCert, cfg.TLSKey)
			}
		})
	}
}

// TestLoadRejectsInvalidLibraries 验证只读库配置的校验规则：
// 名称非法/重复/与存储顶层条目重名、路径为空/与存储根或彼此重叠时拒绝加载；
// 物理路径暂不存在不视为配置错误（启动时跳过即可）。
func TestLoadRejectsInvalidLibraries(t *testing.T) {
	tmpDir := t.TempDir()
	storage := filepath.Join(tmpDir, "storage")
	// 存储根已存在同名条目：用于验证挂载名冲突
	if err := os.MkdirAll(filepath.Join(storage, "Music"), 0755); err != nil {
		t.Fatalf("创建存储目录: %v", err)
	}
	libA := filepath.Join(tmpDir, "lib-a")
	libB := filepath.Join(tmpDir, "lib-b")
	nested := filepath.Join(libA, "nested")
	for _, dir := range []string{libA, libB, nested} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatalf("创建测试目录 %q: %v", dir, err)
		}
	}

	// 公共配置头：固定存储根、数据库与密钥，避免生成密钥文件
	base := fmt.Sprintf("storage_dir = %q\ndb_path = %q\njwt_secret = \"preset-secret\"\n",
		storage, filepath.Join(tmpDir, "users.db"))

	cases := []struct {
		name    string
		libs    string // 追加在公共配置头之后的 [[libraries]] 片段
		wantErr bool
	}{
		{
			name: "两个合法库",
			libs: fmt.Sprintf("[[libraries]]\nname = \"音乐库\"\npath = %q\n[[libraries]]\nname = \"归档\"\npath = %q\n", libA, libB),
		},
		{
			name:    "名称为空",
			libs:    fmt.Sprintf("[[libraries]]\nname = \"\"\npath = %q\n", libA),
			wantErr: true,
		},
		{
			name:    "名称含路径分隔符",
			libs:    fmt.Sprintf("[[libraries]]\nname = \"a/b\"\npath = %q\n", libA),
			wantErr: true,
		},
		{
			name:    "名称为点",
			libs:    fmt.Sprintf("[[libraries]]\nname = \".\"\npath = %q\n", libA),
			wantErr: true,
		},
		{
			name:    "名称命中回收站保留名",
			libs:    fmt.Sprintf("[[libraries]]\nname = \".trash\"\npath = %q\n", libA),
			wantErr: true,
		},
		{
			name:    "名称忽略大小写重复",
			libs:    fmt.Sprintf("[[libraries]]\nname = \"Music\"\npath = %q\n[[libraries]]\nname = \"music\"\npath = %q\n", libA, libB),
			wantErr: true,
		},
		{
			name:    "路径为空",
			libs:    "[[libraries]]\nname = \"音乐库\"\npath = \"\"\n",
			wantErr: true,
		},
		{
			name:    "路径与存储根相同",
			libs:    fmt.Sprintf("[[libraries]]\nname = \"音乐库\"\npath = %q\n", storage),
			wantErr: true,
		},
		{
			name:    "路径位于存储根内",
			libs:    fmt.Sprintf("[[libraries]]\nname = \"音乐库\"\npath = %q\n", filepath.Join(storage, "sub")),
			wantErr: true,
		},
		{
			name:    "路径是存储根的祖先",
			libs:    fmt.Sprintf("[[libraries]]\nname = \"音乐库\"\npath = %q\n", tmpDir),
			wantErr: true,
		},
		{
			name:    "库路径彼此嵌套",
			libs:    fmt.Sprintf("[[libraries]]\nname = \"音乐库\"\npath = %q\n[[libraries]]\nname = \"归档\"\npath = %q\n", libA, nested),
			wantErr: true,
		},
		{
			name:    "名称与存储顶层条目冲突",
			libs:    fmt.Sprintf("[[libraries]]\nname = \"Music\"\npath = %q\n", libA),
			wantErr: true,
		},
		{
			name: "物理路径暂不存在允许加载",
			libs: fmt.Sprintf("[[libraries]]\nname = \"归档\"\npath = %q\n", filepath.Join(tmpDir, "not-created")),
		},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// 每个用例独立配置文件，避免用例间相互影响
			path := filepath.Join(tmpDir, fmt.Sprintf("case-%d.toml", i))
			if err := os.WriteFile(path, []byte(base+tc.libs), 0644); err != nil {
				t.Fatalf("写入配置文件失败: %v", err)
			}

			_, err := Load(path)
			if tc.wantErr && err == nil {
				t.Fatalf("配置应被拒绝，实际加载成功")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("配置应被接受，实际报错: %v", err)
			}
		})
	}
}
