// Package plugins 实现 WASM 插件框架：
//   - 插件以目录形式放在 plugins_dir，每个目录包含 plugin.toml 清单与 WASM 模块；
//   - 插件在 wazero 提供的 WASI 沙箱中运行，只能访问自己的数据目录；
//   - 插件通过 stdin/stdout 的 JSON 行协议向核心请求「下载代理」与「导入文件」，
//     核心校验权限与路径后代为执行，插件本身不能直接触碰存储目录或网络。
package plugins

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/BurntSushi/toml"
)

// 插件标识与动作标识的命名规则：小写字母/数字开头，允许小写字母、数字、下划线、短横线
var (
	idPattern        = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	actionPattern    = idPattern
	configKeyPattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,63}$`)
)

// 权限常量：插件必须在清单中显式声明才能使用对应能力
const (
	// PermissionHTTP 允许插件请求核心代理下载外部资源（受 allowed_hosts 限制）
	PermissionHTTP = "http"
	// PermissionImport 允许插件把数据目录中的文件导入存储根（音乐库）
	PermissionImport = "import"
)

// 配置字段类型
const (
	FieldString = "string"
	FieldBool   = "bool"
	FieldNumber = "number"
)

// 默认限制值
const (
	defaultEntryName      = "plugin.wasm"
	defaultTimeoutSeconds = 30
	maxTimeoutSeconds     = 300
	defaultMaxDownloadMB  = 256
	maxMaxDownloadMB      = 4096
)

// Manifest 是 plugin.toml 的结构化表示。
type Manifest struct {
	// ID 是插件唯一标识，也是数据目录名与 API 路径段，创建后必须保持稳定
	ID          string `toml:"id"`
	Name        string `toml:"name"`
	Version     string `toml:"version"`
	Description string `toml:"description"`
	Author      string `toml:"author"`
	// Entry 是 WASM 模块相对插件目录的路径，默认 plugin.wasm
	Entry string `toml:"entry"`
	// UI 是插件自定义页面的 HTML 路径（相对插件目录），为空表示没有自定义页面
	UI string `toml:"ui"`
	// Permissions 声明插件需要的能力，可选 http / import
	Permissions []string `toml:"permissions"`
	// AllowedHosts 是 http 权限允许访问的主机名列表，支持 "*" 与 "*.example.com"
	AllowedHosts []string `toml:"allowed_hosts"`
	// TimeoutSeconds 是单次动作调用的超时时间，默认 30 秒，上限 300 秒
	TimeoutSeconds int `toml:"timeout_seconds"`
	// MaxDownloadMB 是单次下载代理允许的最大字节数（MB），默认 256，上限 4096
	MaxDownloadMB int `toml:"max_download_mb"`
	// DefaultEnabled 表示首次发现该插件时是否默认启用，默认 false
	DefaultEnabled bool `toml:"default_enabled"`
	// Actions 是插件对外暴露的动作列表
	Actions []Action `toml:"actions"`
	// Config 是插件配置项声明，界面据此渲染表单，配置值随调用请求下发
	Config []ConfigField `toml:"config"`
}

// Action 描述插件的一个可执行动作。
type Action struct {
	// ID 动作标识，插件通过请求中的 action 字段识别
	ID          string `toml:"id" json:"id"`
	Name        string `toml:"name" json:"name"`
	Description string `toml:"description" json:"description"`
}

// ConfigField 描述一个可由用户配置的字段。
type ConfigField struct {
	Key         string `toml:"key" json:"key"`
	Label       string `toml:"label" json:"label"`
	Type        string `toml:"type" json:"type"` // string / bool / number
	Default     any    `toml:"default" json:"default"`
	Description string `toml:"description" json:"description"`
}

// loadManifest 读取并校验 dir/plugin.toml，返回规范化后的清单。
func loadManifest(dir string) (*Manifest, error) {
	path := filepath.Join(dir, "plugin.toml")
	m := &Manifest{}
	if _, err := toml.DecodeFile(path, m); err != nil {
		return nil, fmt.Errorf("解析 %s: %w", path, err)
	}
	if err := m.normalize(); err != nil {
		return nil, err
	}
	return m, nil
}

// normalize 校验清单字段并补齐默认值。
func (m *Manifest) normalize() error {
	m.ID = strings.TrimSpace(m.ID)
	if !idPattern.MatchString(m.ID) {
		return fmt.Errorf("插件 id %q 非法：只能使用小写字母、数字、下划线与短横线", m.ID)
	}
	m.Name = strings.TrimSpace(m.Name)
	if m.Name == "" {
		return fmt.Errorf("插件 %s 缺少 name", m.ID)
	}
	if m.Version == "" {
		m.Version = "0.0.0"
	}

	// WASM 入口：限定为插件目录内的相对路径，且必须是 .wasm 文件
	if m.Entry == "" {
		m.Entry = defaultEntryName
	}
	if err := validateRelativeFile(m.Entry, ".wasm"); err != nil {
		return fmt.Errorf("插件 %s 的 entry 非法: %w", m.ID, err)
	}

	// 自定义页面：必须有 HTML 入口且位于 ui 子目录内，避免误把插件代码暴露为静态资源
	if m.UI != "" {
		if err := validateRelativeFile(m.UI, ".html"); err != nil {
			return fmt.Errorf("插件 %s 的 ui 非法: %w", m.ID, err)
		}
		clean := filepath.ToSlash(filepath.Clean(m.UI))
		if !strings.HasPrefix(clean, "ui/") {
			return fmt.Errorf("插件 %s 的 ui 必须位于 ui/ 目录内", m.ID)
		}
		m.UI = clean
	}

	// 权限白名单：未知权限直接拒绝，避免清单拼写错误导致插件静默失效或越权
	seenPerm := make(map[string]bool, len(m.Permissions))
	for i, p := range m.Permissions {
		p = strings.TrimSpace(p)
		if p != PermissionHTTP && p != PermissionImport {
			return fmt.Errorf("插件 %s 的权限 %q 不受支持", m.ID, p)
		}
		if seenPerm[p] {
			return fmt.Errorf("插件 %s 的权限 %q 重复", m.ID, p)
		}
		seenPerm[p] = true
		m.Permissions[i] = p
	}
	// 声明 http 权限时必须给出主机白名单（可写 "*"），否则请求一律拒绝
	if seenPerm[PermissionHTTP] && len(m.AllowedHosts) == 0 {
		return fmt.Errorf("插件 %s 声明了 http 权限，但未配置 allowed_hosts", m.ID)
	}
	for i, host := range m.AllowedHosts {
		host = strings.ToLower(strings.TrimSpace(host))
		if host == "" {
			return fmt.Errorf("插件 %s 的 allowed_hosts 含空项", m.ID)
		}
		m.AllowedHosts[i] = host
	}

	// 超时与下载上限：越界时夹到允许区间，保证插件不能通过清单放宽核心限制
	if m.TimeoutSeconds == 0 {
		m.TimeoutSeconds = defaultTimeoutSeconds
	}
	if m.TimeoutSeconds < 1 || m.TimeoutSeconds > maxTimeoutSeconds {
		return fmt.Errorf("插件 %s 的 timeout_seconds 必须在 1-%d 之间", m.ID, maxTimeoutSeconds)
	}
	if m.MaxDownloadMB == 0 {
		m.MaxDownloadMB = defaultMaxDownloadMB
	}
	if m.MaxDownloadMB < 1 || m.MaxDownloadMB > maxMaxDownloadMB {
		return fmt.Errorf("插件 %s 的 max_download_mb 必须在 1-%d 之间", m.ID, maxMaxDownloadMB)
	}

	// 动作：至少一个，标识合法且不重复
	if len(m.Actions) == 0 {
		return fmt.Errorf("插件 %s 至少需要声明一个 action", m.ID)
	}
	seenAction := make(map[string]bool, len(m.Actions))
	for i := range m.Actions {
		a := &m.Actions[i]
		a.ID = strings.TrimSpace(a.ID)
		if !actionPattern.MatchString(a.ID) {
			return fmt.Errorf("插件 %s 的 action id %q 非法", m.ID, a.ID)
		}
		if seenAction[a.ID] {
			return fmt.Errorf("插件 %s 的 action id %q 重复", m.ID, a.ID)
		}
		seenAction[a.ID] = true
		if a.Name == "" {
			a.Name = a.ID
		}
	}

	// 配置项：键唯一、类型受支持、默认值与类型一致
	seenKey := make(map[string]bool, len(m.Config))
	for i := range m.Config {
		f := &m.Config[i]
		f.Key = strings.TrimSpace(f.Key)
		if !configKeyPattern.MatchString(f.Key) {
			return fmt.Errorf("插件 %s 的配置键 %q 非法", m.ID, f.Key)
		}
		if seenKey[f.Key] {
			return fmt.Errorf("插件 %s 的配置键 %q 重复", m.ID, f.Key)
		}
		seenKey[f.Key] = true
		if f.Label == "" {
			f.Label = f.Key
		}
		switch f.Type {
		case FieldString:
			if f.Default == nil {
				f.Default = ""
			}
			if _, ok := f.Default.(string); !ok {
				return fmt.Errorf("插件 %s 的配置 %s 默认值必须是字符串", m.ID, f.Key)
			}
		case FieldBool:
			if f.Default == nil {
				f.Default = false
			}
			if _, ok := f.Default.(bool); !ok {
				return fmt.Errorf("插件 %s 的配置 %s 默认值必须是布尔值", m.ID, f.Key)
			}
		case FieldNumber:
			if f.Default == nil {
				f.Default = int64(0)
			}
			if !isNumber(f.Default) {
				return fmt.Errorf("插件 %s 的配置 %s 默认值必须是数字", m.ID, f.Key)
			}
		default:
			return fmt.Errorf("插件 %s 的配置 %s 类型 %q 不受支持", m.ID, f.Key, f.Type)
		}
	}

	return nil
}

// validateRelativeFile 校验路径是插件目录内的相对文件路径：
// 非绝对路径、不含 ".."、扩展名匹配（大小写不敏感）。
func validateRelativeFile(p, ext string) error {
	if p == "" {
		return fmt.Errorf("路径不能为空")
	}
	if filepath.IsAbs(p) || strings.Contains(p, `\`) {
		return fmt.Errorf("必须使用相对路径")
	}
	clean := filepath.Clean(p)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return fmt.Errorf("不能包含上级目录")
	}
	if !strings.EqualFold(filepath.Ext(clean), ext) {
		return fmt.Errorf("扩展名必须是 %s", ext)
	}
	return nil
}

// permissionSet 返回权限集合，便于调用方做 O(1) 判断。
func (m *Manifest) permissionSet() map[string]bool {
	set := make(map[string]bool, len(m.Permissions))
	for _, p := range m.Permissions {
		set[p] = true
	}
	return set
}

// hasPermission 判断插件是否声明了指定权限。
func (m *Manifest) hasPermission(p string) bool {
	for _, v := range m.Permissions {
		if v == p {
			return true
		}
	}
	return false
}

// hasAction 判断动作标识是否存在。
func (m *Manifest) hasAction(id string) bool {
	for _, a := range m.Actions {
		if a.ID == id {
			return true
		}
	}
	return false
}

// defaultConfig 返回按清单声明生成的默认配置值。
func (m *Manifest) defaultConfig() map[string]any {
	values := make(map[string]any, len(m.Config))
	for _, f := range m.Config {
		values[f.Key] = f.Default
	}
	return values
}

// entryPath 返回 WASM 入口的绝对路径。
func (m *Manifest) entryPath(dir string) string {
	return filepath.Join(dir, filepath.FromSlash(m.Entry))
}

// uiRoot 返回自定义页面的静态根目录（ui 目录）与入口文件名。
// 未配置 ui 时返回空字符串。
func (m *Manifest) uiRoot(dir string) (root, index string) {
	if m.UI == "" {
		return "", ""
	}
	uiPath := filepath.Join(dir, filepath.FromSlash(m.UI))
	return filepath.Dir(uiPath), filepath.Base(uiPath)
}

// isNumber 判断值是否为数字类型（TOML 解码为 int64/float64，JSON 解码为 float64）。
func isNumber(v any) bool {
	switch v.(type) {
	case int, int64, float64:
		return true
	default:
		return false
	}
}

// ensureDir 创建目录（幂等），并确认路径确实是目录。
func ensureDir(path string) error {
	if err := os.MkdirAll(path, 0o755); err != nil {
		return fmt.Errorf("创建目录 %s: %w", path, err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		return fmt.Errorf("%s 不是目录", path)
	}
	return nil
}
