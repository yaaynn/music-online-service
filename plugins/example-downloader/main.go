//go:build wasip1

// 示例下载插件（WASI 命令模块）：
//   - 从 stdin 读取一行启动请求（action/config/input）；
//   - 通过 stdout 输出 JSON 行事件，向核心申请下载代理与文件导入；
//   - 每次能力请求后从 stdin 读取一行响应，最后输出 result 事件并退出。
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path"
	"strings"
)

// request 是核心写入 stdin 的启动请求。
type request struct {
	Action string         `json:"action"`
	Config map[string]any `json:"config"`
	Input  map[string]any `json:"input"`
	DataDir string        `json:"dataDir"`
}

// event 是插件输出的事件（只使用其中部分字段）。
type event struct {
	Type    string         `json:"type"`
	Level   string         `json:"level,omitempty"`
	Message string         `json:"message,omitempty"`
	OK      bool           `json:"ok,omitempty"`
	Error   string         `json:"error,omitempty"`
	Method  string         `json:"method,omitempty"`
	URL     string         `json:"url,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	SaveAs  string         `json:"saveAs,omitempty"`
	Path    string         `json:"path,omitempty"`
	Dest    string         `json:"dest,omitempty"`
	Data    any            `json:"data,omitempty"`
}

// reply 是核心对 http/import 事件的响应。
type reply struct {
	Type  string `json:"type"`
	OK    bool   `json:"ok"`
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
	Error string `json:"error"`
}

func main() {
	scanner := bufio.NewScanner(os.Stdin)
	// 请求与响应都是短行；放宽到 1 MiB 以容纳较大的配置
	scanner.Buffer(make([]byte, 64<<10), 1<<20)
	if !scanner.Scan() {
		fail("未收到启动请求")
		return
	}
	var req request
	if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
		fail("请求格式错误: " + err.Error())
		return
	}

	if req.Action != "download" {
		fail("不支持的动作: " + req.Action)
		return
	}

	rawURL, _ := req.Input["url"].(string)
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		fail("请填写音频 URL")
		return
	}
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		fail("URL 格式不正确，仅支持 http/https")
		return
	}

	// 文件名：优先使用用户输入，其次从 URL 路径推导
	name, _ := req.Input["filename"].(string)
	name = sanitizeName(name)
	if name == "" {
		name = sanitizeName(path.Base(u.Path))
	}
	if name == "" {
		name = "download"
	}

	// 保存目录：动作参数优先，其次插件配置，最后回退 Downloads
	dir, _ := req.Input["dir"].(string)
	dir = sanitizeDir(dir)
	if dir == "" {
		if v, ok := req.Config["defaultDir"].(string); ok {
			dir = sanitizeDir(v)
		}
	}
	if dir == "" {
		dir = "Downloads"
	}

	emit(event{Type: "log", Level: "info", Message: "开始下载 " + rawURL})

	// 第一步：请求核心代理下载到插件数据目录
	emit(event{
		Type:   "http",
		Method: "GET",
		URL:    rawURL,
		SaveAs: name,
		Headers: map[string]string{
			"User-Agent": "Mozilla/5.0 (compatible; music-online-service-plugin/1.0)",
			"Accept":     "*/*",
		},
	})
	httpReply, ok := readReply(scanner)
	if !ok {
		return
	}
	if !httpReply.OK {
		fail("下载失败: " + httpReply.Error)
		return
	}
	emit(event{Type: "log", Level: "info", Message: fmt.Sprintf("下载完成，共 %d 字节", httpReply.Bytes)})

	// 第二步：请求核心把下载文件导入音乐库
	dest := path.Join(dir, name)
	emit(event{Type: "import", Path: httpReply.Path, Dest: dest})
	importReply, ok := readReply(scanner)
	if !ok {
		return
	}
	if !importReply.OK {
		fail("导入音乐库失败: " + importReply.Error)
		return
	}

	emit(event{
		Type: "result",
		OK:   true,
		Data: map[string]any{"path": importReply.Path, "bytes": httpReply.Bytes},
	})
}

// emit 输出一行 JSON 事件。
func emit(ev event) {
	data, err := json.Marshal(ev)
	if err != nil {
		return
	}
	_, _ = os.Stdout.Write(append(data, '\n'))
}

// readReply 读取核心回写的一行响应；解析失败时输出失败结果并返回 false。
func readReply(scanner *bufio.Scanner) (reply, bool) {
	if !scanner.Scan() {
		fail("核心未返回响应")
		return reply{}, false
	}
	var r reply
	if err := json.Unmarshal(scanner.Bytes(), &r); err != nil {
		fail("核心响应格式错误: " + err.Error())
		return reply{}, false
	}
	return r, true
}

// fail 输出失败结果（核心会把它转换为 502 错误消息）。
func fail(msg string) {
	emit(event{Type: "result", OK: false, Error: msg})
}

// sanitizeName 去掉路径与危险字符，只保留单段文件名。
func sanitizeName(name string) string {
	name = strings.TrimSpace(strings.ReplaceAll(name, `\`, "/"))
	name = path.Base(name)
	name = strings.Trim(name, ". ")
	if name == "." || name == ".." {
		return ""
	}
	return name
}

// sanitizeDir 归一化相对目录：去掉前导斜杠与 ".."，避免越出存储根。
func sanitizeDir(dir string) string {
	dir = strings.TrimSpace(strings.ReplaceAll(dir, `\`, "/"))
	dir = strings.TrimPrefix(dir, "/")
	if dir == "" {
		return ""
	}
	clean := path.Clean(dir)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return ""
	}
	return clean
}
