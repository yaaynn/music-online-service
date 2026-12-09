package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/tetratelabs/wazero"
)

// 管理器对外返回的哨兵错误，HTTP 层据此映射状态码。
var (
	// ErrNotFound 插件不存在
	ErrNotFound = errors.New("插件不存在")
	// ErrDisabled 插件未启用
	ErrDisabled = errors.New("插件未启用")
	// ErrActionNotFound 动作不存在
	ErrActionNotFound = errors.New("插件动作不存在")
)

// BadRequestError 表示调用方提交的插件配置不合法，HTTP 层据此返回 400。
type BadRequestError struct {
	Message string
}

// Error 实现 error 接口。
func (e *BadRequestError) Error() string { return e.Message }

// Options 是插件管理器的装配参数。
type Options struct {
	// Dir 是插件目录（只读），每个子目录包含 plugin.toml 与 WASM 模块
	Dir string
	// DataDir 是插件数据根目录（可写），每个插件拥有独立子目录
	DataDir string
	// StorageDir 是音乐存储根，插件只能通过 import 能力写入这里的相对路径
	StorageDir string
	// Offline 返回当前是否处于离线模式；离线时拒绝一切插件网络请求
	Offline func() bool
	// OnChange 在插件成功导入文件后调用，用于刷新音乐库缓存
	OnChange func()
}

// Manager 持有全部插件的清单、编译产物、启用状态与日志。
type Manager struct {
	opts  Options
	state *stateStore
	logs  *logStore
	rt    *wasmRuntime
	// mu 保护 plugins 映射；插件编译完成后内容不再变化
	mu      sync.RWMutex
	plugins map[string]*pluginEntry
}

// pluginEntry 是单个插件的运行期数据。
type pluginEntry struct {
	manifest *Manifest
	// dir 是插件目录的绝对路径
	dir string
	// compiled 是 wazero 编译后的模块，可在多次调用间复用
	compiled wazero.CompiledModule
	// mu 保证同一插件的多次调用串行执行，避免数据目录并发写冲突
	mu sync.Mutex
}

// Info 是返回给前端与管理接口的插件信息。
type Info struct {
	ID           string            `json:"id"`
	Name         string            `json:"name"`
	Version      string            `json:"version"`
	Description  string            `json:"description"`
	Author       string            `json:"author"`
	Enabled      bool              `json:"enabled"`
	Permissions  []string          `json:"permissions"`
	AllowedHosts []string          `json:"allowedHosts"`
	HasUI        bool              `json:"hasUI"`
	Actions      []Action          `json:"actions"`
	Config       []ConfigFieldInfo `json:"config"`
}

// ConfigFieldInfo 是配置项声明与当前值的组合，供前端渲染表单。
type ConfigFieldInfo struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Type        string `json:"type"`
	Description string `json:"description"`
	Default     any    `json:"default"`
	Value       any    `json:"value"`
}

// NewManager 扫描插件目录、编译 WASM 模块并恢复持久化状态。
// 单个插件清单或编译失败只会跳过该插件，不影响服务启动。
func NewManager(ctx context.Context, opts Options) (*Manager, error) {
	if opts.Dir == "" || opts.DataDir == "" || opts.StorageDir == "" {
		return nil, errors.New("插件目录、数据目录与存储目录均不能为空")
	}
	// 插件目录不存在时创建空目录（首次部署没有安装插件属正常情况）
	if err := ensureDir(opts.Dir); err != nil {
		return nil, err
	}
	if err := ensureDir(opts.DataDir); err != nil {
		return nil, err
	}

	state, err := openState(filepath.Join(opts.DataDir, stateFileName))
	if err != nil {
		return nil, err
	}

	// 编译超时独立于请求 context，避免启动阶段被调用方取消
	compileCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	rt, err := newWasmRuntime(compileCtx)
	if err != nil {
		return nil, err
	}

	m := &Manager{
		opts:    opts,
		state:   state,
		logs:    newLogStore(200),
		rt:      rt,
		plugins: make(map[string]*pluginEntry),
	}

	entries, err := os.ReadDir(opts.Dir)
	if err != nil {
		rt.close(context.Background())
		return nil, fmt.Errorf("读取插件目录 %s: %w", opts.Dir, err)
	}
	for _, entry := range entries {
		// 只处理子目录；符号链接与普通文件一律忽略
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(opts.Dir, entry.Name())
		// 没有清单的目录不是插件（例如共享的 ui 资源目录），静默跳过
		if _, err := os.Stat(filepath.Join(dir, "plugin.toml")); err != nil {
			continue
		}
		manifest, err := loadManifest(dir)
		if err != nil {
			fmt.Fprintf(os.Stderr, "跳过插件目录 %s: %v\n", entry.Name(), err)
			continue
		}
		if _, exists := m.plugins[manifest.ID]; exists {
			fmt.Fprintf(os.Stderr, "跳过插件目录 %s: id %q 重复\n", entry.Name(), manifest.ID)
			continue
		}
		compiled, err := rt.compile(compileCtx, manifest.ID, manifest.entryPath(dir))
		if err != nil {
			fmt.Fprintf(os.Stderr, "跳过插件 %s: %v\n", manifest.ID, err)
			continue
		}
		// 为每个插件准备独立数据目录（沙箱内挂载为 /data）
		if err := ensureDir(filepath.Join(opts.DataDir, manifest.ID)); err != nil {
			fmt.Fprintf(os.Stderr, "跳过插件 %s: %v\n", manifest.ID, err)
			continue
		}
		m.plugins[manifest.ID] = &pluginEntry{
			manifest: manifest,
			dir:      dir,
			compiled: compiled,
		}
	}

	return m, nil
}

// Close 释放 WASM 运行时。
func (m *Manager) Close() {
	if m == nil || m.rt == nil {
		return
	}
	m.rt.close(context.Background())
}

// List 返回按 id 排序的插件信息。
func (m *Manager) List() []Info {
	m.mu.RLock()
	ids := make([]string, 0, len(m.plugins))
	for id := range m.plugins {
		ids = append(ids, id)
	}
	m.mu.RUnlock()
	sort.Strings(ids)

	out := make([]Info, 0, len(ids))
	for _, id := range ids {
		if info, ok := m.Get(id); ok {
			out = append(out, info)
		}
	}
	return out
}

// Get 返回单个插件信息。
func (m *Manager) Get(id string) (Info, bool) {
	m.mu.RLock()
	p, ok := m.plugins[id]
	m.mu.RUnlock()
	if !ok {
		return Info{}, false
	}
	values := m.state.configValues(id, p.manifest.defaultConfig())
	config := make([]ConfigFieldInfo, 0, len(p.manifest.Config))
	for _, f := range p.manifest.Config {
		config = append(config, ConfigFieldInfo{
			Key:         f.Key,
			Label:       f.Label,
			Type:        f.Type,
			Description: f.Description,
			Default:     f.Default,
			Value:       values[f.Key],
		})
	}
	return Info{
		ID:           p.manifest.ID,
		Name:         p.manifest.Name,
		Version:      p.manifest.Version,
		Description:  p.manifest.Description,
		Author:       p.manifest.Author,
		Enabled:      m.state.enabled(id, p.manifest.DefaultEnabled),
		Permissions:  append([]string(nil), p.manifest.Permissions...),
		AllowedHosts: append([]string(nil), p.manifest.AllowedHosts...),
		HasUI:        p.manifest.UI != "",
		Actions:      append([]Action(nil), p.manifest.Actions...),
		Config:       config,
	}, true
}

// SetEnabled 保存插件启用状态。
func (m *Manager) SetEnabled(id string, enabled bool) error {
	m.mu.RLock()
	_, ok := m.plugins[id]
	m.mu.RUnlock()
	if !ok {
		return ErrNotFound
	}
	return m.state.setEnabled(id, enabled)
}

// UpdateConfig 校验并保存插件配置，返回更新后的插件信息。
// values 只需包含要修改的键，未提供的键保留默认值。
func (m *Manager) UpdateConfig(id string, values map[string]any) (Info, error) {
	m.mu.RLock()
	p, ok := m.plugins[id]
	m.mu.RUnlock()
	if !ok {
		return Info{}, ErrNotFound
	}

	fields := make(map[string]ConfigField, len(p.manifest.Config))
	for _, f := range p.manifest.Config {
		fields[f.Key] = f
	}
	// 未知键直接拒绝，避免前端字段拼写错误被静默忽略
	for key, value := range values {
		field, ok := fields[key]
		if !ok {
			return Info{}, &BadRequestError{Message: "未知配置项: " + key}
		}
		normalized, err := normalizeConfigValue(field, value)
		if err != nil {
			return Info{}, err
		}
		values[key] = normalized
	}

	// 保存「默认值 + 本次提交值」的完整集合，便于用户查看与备份
	merged := p.manifest.defaultConfig()
	for key, value := range values {
		merged[key] = value
	}
	if err := m.state.setConfig(id, merged); err != nil {
		return Info{}, err
	}
	info, _ := m.Get(id)
	return info, nil
}

// Logs 返回插件最近的运行日志。
func (m *Manager) Logs(id string) ([]LogEntry, error) {
	m.mu.RLock()
	_, ok := m.plugins[id]
	m.mu.RUnlock()
	if !ok {
		return nil, ErrNotFound
	}
	return m.logs.list(id), nil
}

// Run 在沙箱中执行插件动作，返回插件 result 事件里的 data。
// 调用方应把返回的 RunError 视为插件侧失败（502），其余错误视为内部错误。
func (m *Manager) Run(ctx context.Context, id, action string, input map[string]any) (json.RawMessage, error) {
	m.mu.RLock()
	p, ok := m.plugins[id]
	m.mu.RUnlock()
	if !ok {
		return nil, ErrNotFound
	}
	if !m.state.enabled(id, p.manifest.DefaultEnabled) {
		return nil, ErrDisabled
	}
	if !p.manifest.hasAction(action) {
		return nil, ErrActionNotFound
	}
	if input == nil {
		input = make(map[string]any)
	}

	// 同一插件串行执行：数据目录与日志都假设单实例访问
	p.mu.Lock()
	defer p.mu.Unlock()

	callCtx, cancel := context.WithTimeout(ctx, time.Duration(p.manifest.TimeoutSeconds)*time.Second)
	defer cancel()

	req := runRequest{
		Action:  action,
		Config:  m.state.configValues(id, p.manifest.defaultConfig()),
		Input:   input,
		DataDir: "/data",
	}
	m.logs.add(id, LogInfo, "开始执行动作 "+action)
	result, err := m.rt.run(callCtx, m, p, req)
	if err != nil {
		m.logs.add(id, LogError, "动作 "+action+" 失败: "+err.Error())
		return nil, err
	}
	m.logs.add(id, LogInfo, "动作 "+action+" 完成")
	return result, nil
}

// normalizeConfigValue 按声明类型校验配置值，并把 JSON 浮点数归一为整数。
func normalizeConfigValue(field ConfigField, value any) (any, error) {
	switch field.Type {
	case FieldString:
		if v, ok := value.(string); ok {
			return v, nil
		}
		return nil, &BadRequestError{Message: "配置项 " + field.Key + " 必须是字符串"}
	case FieldBool:
		if v, ok := value.(bool); ok {
			return v, nil
		}
		return nil, &BadRequestError{Message: "配置项 " + field.Key + " 必须是布尔值"}
	case FieldNumber:
		switch v := value.(type) {
		case float64:
			// JSON 解码后整数也是 float64，整数值转回 int64 保持配置整洁
			if v == math.Trunc(v) && !math.IsInf(v, 0) && !math.IsNaN(v) {
				return int64(v), nil
			}
			return v, nil
		case int64:
			return v, nil
		case int:
			return int64(v), nil
		}
		return nil, &BadRequestError{Message: "配置项 " + field.Key + " 必须是数字"}
	default:
		return nil, &BadRequestError{Message: "配置项 " + field.Key + " 类型不受支持"}
	}
}
