package plugins

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
	"github.com/tetratelabs/wazero/sys"
)

// wasmMemoryLimitPages 是单个插件实例可用的最大内存页数（每页 64 KiB），
// 4096 页 = 256 MiB，防止插件耗尽宿主内存。
const wasmMemoryLimitPages = 4096

// maxLogLineSize 是插件输出单行 JSON 的最大长度（4 MiB），
// 超出视为插件协议错误，避免扫描缓冲区无限增长。
const maxLogLineSize = 4 << 20

// maxStderrBytes 是插件 stderr 保留到日志的最大字节数，防止日志刷屏。
const maxStderrBytes = 64 << 10

// RunError 表示插件执行层面的失败（插件主动返回错误、超时、协议异常等），
// 与核心内部错误区分开，便于 HTTP 层映射为 502 而不是 500。
type RunError struct {
	Message string
}

// Error 实现 error 接口。
func (e *RunError) Error() string { return e.Message }

// runRequest 是每次调用写入插件 stdin 的第一行请求。
type runRequest struct {
	Action  string         `json:"action"`  // 要执行的动作标识
	Config  map[string]any `json:"config"`  // 合并后的插件配置
	Input   map[string]any `json:"input"`   // 动作参数
	DataDir string         `json:"dataDir"` // 插件数据目录在沙箱内的路径（固定 /data）
}

// event 是插件输出到 stdout 的一行 JSON，也是核心回写响应的统一结构。
type event struct {
	Type     string            `json:"type"`
	Level    string            `json:"level"`
	Message  string            `json:"message"`
	OK       bool              `json:"ok"`
	Error    string            `json:"error"`
	Method   string            `json:"method"`
	URL      string            `json:"url"`
	Headers  map[string]string `json:"headers"`
	SaveAs   string            `json:"saveAs"`
	MaxBytes int64             `json:"maxBytes"`
	Path     string            `json:"path"`
	Dest     string            `json:"dest"`
	Data     json.RawMessage   `json:"data"`
}

// httpResult 是核心对 http 事件的响应。
type httpResult struct {
	Type  string `json:"type"`
	OK    bool   `json:"ok"`
	Path  string `json:"path,omitempty"`
	Bytes int64  `json:"bytes,omitempty"`
	Error string `json:"error,omitempty"`
}

// importResult 是核心对 import 事件的响应。
type importResult struct {
	Type  string `json:"type"`
	OK    bool   `json:"ok"`
	Path  string `json:"path,omitempty"`
	Error string `json:"error,omitempty"`
}

// wasmRuntime 封装 wazero 运行时与编译缓存。
type wasmRuntime struct {
	rt     wazero.Runtime
	cache  wazero.CompilationCache
	client *http.Client
}

// newWasmRuntime 创建 WASI 运行时：
// 关闭非确定性能力，限制内存，并启用内存编译缓存（重复调用无需重新编译）。
func newWasmRuntime(ctx context.Context) (*wasmRuntime, error) {
	cache := wazero.NewCompilationCache()
	cfg := wazero.NewRuntimeConfig().
		WithCompilationCache(cache).
		WithMemoryLimitPages(wasmMemoryLimitPages)
	rt := wazero.NewRuntimeWithConfig(ctx, cfg)
	// WASI 预览 1：插件是标准命令模块，使用 _start + stdin/stdout
	if _, err := wasi_snapshot_preview1.Instantiate(ctx, rt); err != nil {
		_ = rt.Close(ctx)
		return nil, fmt.Errorf("初始化 WASI: %w", err)
	}
	return &wasmRuntime{
		rt:    rt,
		cache: cache,
		// 不设整体超时，由每次调用的 context 控制；重定向单独限制跳数
		client: &http.Client{},
	}, nil
}

// compile 读取并编译 WASM 模块，失败时返回带插件路径的错误。
func (w *wasmRuntime) compile(ctx context.Context, pluginID, wasmPath string) (wazero.CompiledModule, error) {
	data, err := os.ReadFile(wasmPath)
	if err != nil {
		return nil, fmt.Errorf("读取插件 %s 的 WASM %s: %w", pluginID, wasmPath, err)
	}
	compiled, err := w.rt.CompileModule(ctx, data)
	if err != nil {
		return nil, fmt.Errorf("编译插件 %s 的 WASM: %w", pluginID, err)
	}
	return compiled, nil
}

// close 释放运行时与编译缓存。
func (w *wasmRuntime) close(ctx context.Context) {
	_ = w.rt.Close(ctx)
	if w.cache != nil {
		_ = w.cache.Close(ctx)
	}
}

// invocation 保存一次插件调用的上下文与协议状态。
type invocation struct {
	// ctx 用于取消插件执行与外部请求
	ctx context.Context
	// m 提供存储根、离线开关等宿主能力
	m *Manager
	// p 是当前插件
	p *pluginEntry
	// dataDir 是插件数据目录的宿主路径
	dataDir string
	// stdin 用于向插件回写能力响应
	stdin io.Writer
	// result 是插件最终返回的数据（result 事件的 data）
	result json.RawMessage
	// failure 是插件主动返回的错误
	failure error
	// finished 表示已收到 result 事件
	finished bool
}

// run 启动一次插件调用：写入请求 → 收集 stdout 事件并按需响应 → 等待进程退出。
func (w *wasmRuntime) run(ctx context.Context, m *Manager, p *pluginEntry, req runRequest) (json.RawMessage, error) {
	// 每个插件拥有独立数据目录，并以 /data 挂载进沙箱；
	// 插件无法访问存储根、其他插件目录或宿主文件系统
	dataDir := filepath.Join(m.opts.DataDir, p.manifest.ID)
	if err := ensureDir(dataDir); err != nil {
		return nil, err
	}
	if err := ensureDir(filepath.Join(dataDir, "downloads")); err != nil {
		return nil, err
	}

	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		return nil, fmt.Errorf("创建插件 stdin: %w", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		stdinR.Close()
		stdinW.Close()
		return nil, fmt.Errorf("创建插件 stdout: %w", err)
	}
	// 任一路径提前返回时关闭所有管道，避免 goroutine 泄漏
	defer stdinR.Close()
	defer stdoutW.Close()

	inv := &invocation{ctx: ctx, m: m, p: p, dataDir: dataDir, stdin: stdinW}

	// 请求体积可能接近 1 MiB（动作参数），超过内核管道缓冲区；
	// 因此异步写入，避免插件尚未启动读取时阻塞在 Write 上
	line, err := json.Marshal(req)
	if err != nil {
		stdinW.Close()
		stdoutR.Close()
		return nil, fmt.Errorf("编码插件请求: %w", err)
	}
	go func() {
		// 插件提前退出时写入会失败，此时无需处理（执行结果以 stdout 为准）
		_, _ = stdinW.Write(append(line, '\n'))
	}()

	// stderr：只保留尾部有限字节，避免插件刷屏耗尽内存
	stderr := &cappedBuffer{limit: maxStderrBytes}
	done := make(chan struct{})
	go func() {
		defer close(done)
		scanner := bufio.NewScanner(stdoutR)
		scanner.Buffer(make([]byte, 64<<10), maxLogLineSize)
		for scanner.Scan() {
			raw := bytes.TrimSpace(scanner.Bytes())
			if len(raw) == 0 {
				continue
			}
			stop := inv.handleLine(raw)
			if stop {
				// 已收到最终结果，继续读空 stdout 直到 EOF，
				// 避免插件在退出前写日志时被管道阻塞
				for scanner.Scan() {
				}
				return
			}
		}
		if err := scanner.Err(); err != nil {
			m.logs.add(p.manifest.ID, LogError, "读取插件输出失败: "+err.Error())
		}
	}()
	// stdoutR 由扫描 goroutine 独占；父流程结束时关闭读端即可
	defer stdoutR.Close()

	// 沙箱配置：数据目录读写挂载到 /data，其余路径一律不可见
	modCfg := wazero.NewModuleConfig().
		WithName("").
		WithArgs(p.manifest.ID).
		WithStdin(stdinR).
		WithStdout(stdoutW).
		WithStderr(stderr).
		WithFSConfig(wazero.NewFSConfig().WithDirMount(dataDir, "/data"))

	_, runErr := w.rt.InstantiateModule(ctx, p.compiled, modCfg)

	// 关闭写端让扫描 goroutine 读到 EOF；等待它处理完剩余输出
	_ = stdoutW.Close()
	<-done
	_ = stdinW.Close()
	_ = stdinR.Close()

	// 插件 stderr 一律写入日志，便于排查插件自身问题
	if msg := strings.TrimSpace(stderr.String()); msg != "" {
		m.logs.add(p.manifest.ID, LogError, "stderr: "+msg)
	}

	if runErr != nil {
		// proc_exit(0) 在 wazero 中表现为退出码 0 的 ExitError，不算失败
		var exitErr *sys.ExitError
		if errors.As(runErr, &exitErr) && exitErr.ExitCode() == 0 {
			runErr = nil
		}
	}
	if runErr != nil {
		if ctx.Err() != nil {
			return nil, &RunError{Message: "插件执行超时或已取消"}
		}
		return nil, &RunError{Message: "插件执行失败: " + runErr.Error()}
	}
	if inv.failure != nil {
		return nil, inv.failure
	}
	if !inv.finished {
		return nil, &RunError{Message: "插件未返回结果"}
	}
	if len(inv.result) == 0 {
		inv.result = json.RawMessage("null")
	}
	return inv.result, nil
}

// handleLine 处理插件输出的一行事件；返回 true 表示已收到最终结果。
func (inv *invocation) handleLine(raw []byte) bool {
	var ev event
	if err := json.Unmarshal(raw, &ev); err != nil {
		// 非 JSON 输出按普通日志处理，容忍插件 printf 调试
		inv.m.logs.add(inv.p.manifest.ID, LogInfo, string(raw))
		return false
	}

	switch ev.Type {
	case "log":
		level := ev.Level
		if level != LogInfo && level != LogWarn && level != LogError {
			level = LogInfo
		}
		inv.m.logs.add(inv.p.manifest.ID, level, ev.Message)
	case "http":
		inv.handleHTTP(ev)
	case "import":
		inv.handleImport(ev)
	case "result":
		inv.finished = true
		if !ev.OK {
			msg := strings.TrimSpace(ev.Error)
			if msg == "" {
				msg = "插件返回失败"
			}
			inv.failure = &RunError{Message: msg}
			return true
		}
		inv.result = ev.Data
		return true
	default:
		inv.m.logs.add(inv.p.manifest.ID, LogWarn, "忽略未知事件类型: "+ev.Type)
	}
	return false
}

// respond 向插件回写一行 JSON 响应。
func (inv *invocation) respond(v any) {
	data, err := json.Marshal(v)
	if err != nil {
		return
	}
	_, _ = inv.stdin.Write(append(data, '\n'))
}

// handleHTTP 代理插件发起的下载请求：
// 校验权限、离线开关、协议与主机白名单后下载到插件数据目录，
// 并把相对路径回写给插件（插件后续用 import 事件导入存储）。
func (inv *invocation) handleHTTP(ev event) {
	fail := func(msg string) {
		inv.m.logs.add(inv.p.manifest.ID, LogWarn, "下载被拒绝: "+msg)
		inv.respond(httpResult{Type: "http-result", OK: false, Error: msg})
	}

	if !inv.p.manifest.hasPermission(PermissionHTTP) {
		fail("插件未声明 http 权限")
		return
	}
	if inv.m.opts.Offline != nil && inv.m.opts.Offline() {
		fail("离线模式下禁止插件访问网络")
		return
	}

	method := strings.ToUpper(strings.TrimSpace(ev.Method))
	if method == "" {
		method = http.MethodGet
	}
	if method != http.MethodGet && method != http.MethodHead {
		fail("仅支持 GET/HEAD 下载")
		return
	}

	u, err := url.Parse(strings.TrimSpace(ev.URL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		fail("下载地址非法")
		return
	}
	if !hostAllowed(inv.p.manifest.AllowedHosts, u.Hostname()) {
		fail("主机不在 allowed_hosts 白名单内: " + u.Hostname())
		return
	}

	// 下载上限取清单上限与本次请求上限的较小值
	limit := int64(inv.p.manifest.MaxDownloadMB) << 20
	if ev.MaxBytes > 0 && ev.MaxBytes < limit {
		limit = ev.MaxBytes
	}

	req, err := http.NewRequestWithContext(inv.ctx, method, u.String(), nil)
	if err != nil {
		fail("构造下载请求失败: " + err.Error())
		return
	}
	for k, v := range ev.Headers {
		// 跳过 Host 与逐跳头，避免插件篡改连接语义
		if strings.EqualFold(k, "Host") || strings.EqualFold(k, "Connection") {
			continue
		}
		req.Header.Set(k, v)
	}
	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", "music-online-service-plugin/1.0")
	}

	client := *inv.m.rt.client
	// 重定向同样受主机白名单约束，并限制跳数
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("重定向次数过多")
		}
		if next.URL.Scheme != "http" && next.URL.Scheme != "https" {
			return errors.New("重定向协议非法")
		}
		if !hostAllowed(inv.p.manifest.AllowedHosts, next.URL.Hostname()) {
			return errors.New("重定向目标不在 allowed_hosts 白名单内")
		}
		return nil
	}

	resp, err := client.Do(req)
	if err != nil {
		fail("下载失败: " + err.Error())
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		fail(fmt.Sprintf("下载失败: HTTP %d", resp.StatusCode))
		return
	}
	if resp.ContentLength > limit {
		fail(fmt.Sprintf("文件超过下载上限（%d 字节）", limit))
		return
	}

	name := sanitizeFileName(ev.SaveAs)
	if name == "" {
		name = fileNameFromURL(u)
	}
	dir := filepath.Join(inv.dataDir, "downloads")
	if err := ensureDir(dir); err != nil {
		fail("创建下载目录失败: " + err.Error())
		return
	}
	tmp, err := os.CreateTemp(dir, ".part-*")
	if err != nil {
		fail("创建临时文件失败: " + err.Error())
		return
	}
	tmpName := tmp.Name()
	// 失败路径统一清理临时文件
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}()

	n, copyErr := io.Copy(tmp, io.LimitReader(resp.Body, limit+1))
	if copyErr != nil {
		fail("写入下载文件失败: " + copyErr.Error())
		return
	}
	if n > limit {
		fail(fmt.Sprintf("文件超过下载上限（%d 字节）", limit))
		return
	}
	if err := tmp.Close(); err != nil {
		fail("关闭下载文件失败: " + err.Error())
		return
	}

	target := filepath.Join(dir, name)
	if err := os.Rename(tmpName, target); err != nil {
		fail("保存下载文件失败: " + err.Error())
		return
	}
	// 重命名成功后临时文件已不存在，defer 中的 Remove 会静默失败
	rel := filepath.ToSlash(filepath.Join("downloads", name))
	inv.m.logs.add(inv.p.manifest.ID, LogInfo, fmt.Sprintf("已下载 %s（%d 字节）", rel, n))
	inv.respond(httpResult{Type: "http-result", OK: true, Path: rel, Bytes: n})
}

// handleImport 把插件数据目录中的文件导入存储根：
// 校验路径不越界、目标不存在后复制并删除源文件，同时通知音乐库刷新。
func (inv *invocation) handleImport(ev event) {
	fail := func(msg string) {
		inv.m.logs.add(inv.p.manifest.ID, LogWarn, "导入被拒绝: "+msg)
		inv.respond(importResult{Type: "import-result", OK: false, Error: msg})
	}

	if !inv.p.manifest.hasPermission(PermissionImport) {
		fail("插件未声明 import 权限")
		return
	}

	// 源文件：允许 "downloads/x.mp3" 或 "/data/downloads/x.mp3"，统一映射到插件数据目录
	rel := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(ev.Path)), "/data/")
	rel = strings.TrimPrefix(rel, "/")
	if rel == "" || strings.HasPrefix(rel, "../") || strings.Contains(rel, "/../") {
		fail("源文件路径非法")
		return
	}
	src := filepath.Join(inv.dataDir, filepath.FromSlash(rel))
	if !within(inv.dataDir, src) {
		fail("源文件路径越界")
		return
	}
	fi, err := os.Stat(src)
	if err != nil || !fi.Mode().IsRegular() {
		fail("源文件不存在")
		return
	}

	// 目标：存储根内的相对路径，禁止绝对路径、上级目录与回收站
	dest := filepath.ToSlash(strings.TrimSpace(ev.Dest))
	if dest == "" || strings.HasPrefix(dest, "/") || strings.HasPrefix(dest, "../") {
		fail("目标路径非法")
		return
	}
	cleanDest := path.Clean(dest)
	if cleanDest == "." || cleanDest == ".." || strings.HasPrefix(cleanDest, "../") {
		fail("目标路径非法")
		return
	}
	if strings.EqualFold(cleanDest, ".trash") || strings.HasPrefix(strings.ToLower(cleanDest), ".trash/") {
		fail("目标路径不能位于回收站")
		return
	}
	dst := filepath.Join(inv.m.opts.StorageDir, filepath.FromSlash(cleanDest))
	if !within(inv.m.opts.StorageDir, dst) {
		fail("目标路径越界")
		return
	}
	if _, err := os.Stat(dst); err == nil {
		fail("目标文件已存在")
		return
	} else if !os.IsNotExist(err) {
		fail("检查目标文件失败")
		return
	}
	if err := ensureDir(filepath.Dir(dst)); err != nil {
		fail("创建目标目录失败: " + err.Error())
		return
	}

	// 先复制到目标目录内的临时文件，再原子重命名，避免半截文件进入音乐库
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".import-*")
	if err != nil {
		fail("创建导入临时文件失败: " + err.Error())
		return
	}
	tmpName := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}()
	in, err := os.Open(src)
	if err != nil {
		fail("打开源文件失败: " + err.Error())
		return
	}
	_, copyErr := io.Copy(tmp, in)
	_ = in.Close()
	if copyErr != nil {
		fail("复制文件失败: " + copyErr.Error())
		return
	}
	if err := tmp.Close(); err != nil {
		fail("关闭导入文件失败: " + err.Error())
		return
	}
	if err := os.Rename(tmpName, dst); err != nil {
		fail("落位导入文件失败: " + err.Error())
		return
	}
	// 导入成功：源文件是插件缓存，删除失败不影响结果
	_ = os.Remove(src)
	inv.m.logs.add(inv.p.manifest.ID, LogInfo, "已导入 "+cleanDest)

	// 通知宿主刷新音乐库缓存（失败不影响导入）
	if inv.m.opts.OnChange != nil {
		inv.m.opts.OnChange()
	}
	inv.respond(importResult{Type: "import-result", OK: true, Path: cleanDest})
}

// hostAllowed 判断主机是否在白名单内，支持 "*" 与 "*.example.com"。
func hostAllowed(allowed []string, host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	for _, rule := range allowed {
		rule = strings.ToLower(strings.TrimSpace(rule))
		switch {
		case rule == "*":
			return true
		case rule == host:
			return true
		case strings.HasPrefix(rule, "*."):
			suffix := rule[1:] // ".example.com"
			if strings.HasSuffix(host, suffix) && len(host) > len(suffix) {
				return true
			}
		}
	}
	return false
}

// sanitizeFileName 把插件指定的保存名归一为单个安全文件名；
// 含路径分隔符时只取最后一段，并剔除控制字符。
func sanitizeFileName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	name = filepath.Base(filepath.FromSlash(name))
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, name)
	name = strings.Trim(name, ". ")
	if name == "" || name == "." || name == ".." {
		return ""
	}
	// 多数文件系统单段文件名上限 255 字节；按字符截断，避免切断多字节 UTF-8
	if runes := []rune(name); len(runes) > 180 {
		name = string(runes[:180])
	}
	return name
}

// fileNameFromURL 从 URL 路径推导保存名，缺失时回退 download。
func fileNameFromURL(u *url.URL) string {
	if base := path.Base(u.Path); base != "" && base != "." && base != "/" {
		if decoded, err := url.PathUnescape(base); err == nil {
			if name := sanitizeFileName(decoded); name != "" {
				return name
			}
		}
	}
	return "download"
}

// within 判断 target 是否位于 base 目录内（base 需为已清理的绝对路径）。
func within(base, target string) bool {
	base = filepath.Clean(base)
	target = filepath.Clean(target)
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// cappedBuffer 是只保留前 limit 字节的 io.Writer，用于限制 stderr 体积。
type cappedBuffer struct {
	buf   bytes.Buffer
	limit int
}

// Write 实现 io.Writer：超限部分直接丢弃但仍报告全部写入，避免插件因短写报错。
func (b *cappedBuffer) Write(p []byte) (int, error) {
	if remain := b.limit - b.buf.Len(); remain > 0 {
		if len(p) > remain {
			b.buf.Write(p[:remain])
		} else {
			b.buf.Write(p)
		}
	}
	return len(p), nil
}

// String 返回已缓存的文本。
func (b *cappedBuffer) String() string { return b.buf.String() }
