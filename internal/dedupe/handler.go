// HTTP 接口：GET /api/tools/dedupe/scan 以 NDJSON 流式返回扫描进度与结果；
// POST /api/tools/dedupe/move 执行移动并返回逐项结果。
// 处理器只负责参数解析、错误映射与变更通知，扫描/移动逻辑在 scan.go、move.go。
package dedupe

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"

	"music-online-service/internal/roots"
)

// Handler 是去重工具的 HTTP 处理器。
type Handler struct {
	layout *roots.Layout
	lookup TagLookup
	// 移动成功后的回调：由服务端接线用于清理歌单/收藏引用并让音乐库缓存失效
	onMoved func(paths []string)
	// 执行串行化：同一时刻只允许一次移动，避免两项操作争抢同名落点
	moveMu sync.Mutex
	mux    *http.ServeMux
}

// NewHandler 构造处理器；lookup 可为 nil（扫描结果不展示音频标签）。
func NewHandler(layout *roots.Layout, lookup TagLookup) *Handler {
	h := &Handler{layout: layout, lookup: lookup, mux: http.NewServeMux()}
	h.mux.HandleFunc("GET /api/tools/dedupe/scan", h.handleScan)
	h.mux.HandleFunc("POST /api/tools/dedupe/move", h.handleMove)
	return h
}

// SetMoveNotifier 注册移动成功回调（传入已移动文件的原始虚拟路径）。
func (h *Handler) SetMoveNotifier(fn func(paths []string)) {
	h.onMoved = fn
}

// ServeHTTP 让 Handler 直接作为子树挂载到 /api/tools/dedupe/。
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mux.ServeHTTP(w, r)
}

// scanEvent 是流式响应的单行结构；Type 取 progress / done / error。
type scanEvent struct {
	Type    string      `json:"type"`
	Phase   string      `json:"phase,omitempty"`
	Total   int         `json:"total,omitempty"`
	Scanned int         `json:"scanned,omitempty"`
	Hashed  int         `json:"hashed,omitempty"`
	Current string      `json:"current,omitempty"`
	Result  *ScanResult `json:"result,omitempty"`
	Message string      `json:"message,omitempty"`
}

// handleScan 解析参数并输出 NDJSON：每行一个事件，客户端可实时展示进度或取消。
func (h *Handler) handleScan(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	minSize, parseErr := parseMinSize(query.Get("minSize"))
	if parseErr != nil {
		writeError(w, http.StatusBadRequest, parseErr.Error())
		return
	}
	opts := Options{
		Path:             strings.TrimSpace(query.Get("path")),
		IncludeLibraries: query.Get("libraries") == "1" || query.Get("libraries") == "true",
		MinSize:          minSize,
	}

	// 流式响应头：禁用缓存，告诉浏览器这是逐行 JSON
	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	encoder := json.NewEncoder(w)
	emit := func(ev scanEvent) {
		_ = encoder.Encode(ev)
		if flusher != nil {
			flusher.Flush()
		}
	}
	// 立即告知前端进入收集阶段，避免请求已发出但界面无反馈
	emit(scanEvent{Type: "progress", Phase: "walking"})

	result, err := Scan(r.Context(), h.layout, h.lookup, opts, func(ev Event) {
		event := scanEvent{Type: "progress", Scanned: ev.Scanned, Hashed: ev.Hashed, Total: ev.Total, Current: ev.Current}
		switch ev.Type {
		case "walking":
			event.Phase = "walking"
		case "hashing":
			event.Phase = "hashing"
		default:
			event.Phase = "hashing"
		}
		emit(event)
	})
	if err != nil {
		emit(scanEvent{Type: "error", Message: friendlyScanError(err)})
		return
	}
	emit(scanEvent{Type: "done", Result: &result})
}

// handleMove 执行移动；结构性问题返回 4xx，逐项失败放在 results 中返回 200。
func (h *Handler) handleMove(w http.ResponseWriter, r *http.Request) {
	// 请求体很小（每项仅路径/哈希/保留路径），限制到 4MB 防止异常负载
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	var req MoveRequest
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求格式错误: "+err.Error())
		return
	}
	if strings.TrimSpace(req.BackupDir) == "" {
		writeError(w, http.StatusBadRequest, "请填写备份目录")
		return
	}
	if len(req.Items) == 0 {
		writeError(w, http.StatusBadRequest, "请先选择要移动的文件")
		return
	}
	// 哈希必须是 64 位十六进制，提前拦截明显非法的请求
	for _, item := range req.Items {
		if len(item.Hash) != 64 {
			writeError(w, http.StatusBadRequest, "哈希格式不正确，请重新扫描")
			return
		}
	}

	h.moveMu.Lock()
	result, err := Move(r.Context(), h.layout, req)
	h.moveMu.Unlock()
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, errBadBackup) {
			status = http.StatusBadRequest
		}
		writeError(w, status, err.Error())
		return
	}

	// 移动成功的文件已离开原路径：清理歌单/收藏中对这些路径的引用并让音乐库缓存失效
	if h.onMoved != nil {
		moved := make([]string, 0, result.OkCount)
		for _, item := range result.Results {
			if item.Ok {
				moved = append(moved, item.Path)
			}
		}
		if len(moved) > 0 {
			h.onMoved(moved)
		}
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(result)
}

// parseMinSize 解析最小文件大小（字节）；空串视为 0，负数与非法值报错。
func parseMinSize(raw string) (int64, error) {
	if raw == "" {
		return 0, nil
	}
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value < 0 {
		return 0, fmt.Errorf("minSize 必须是非负整数（字节）")
	}
	return value, nil
}

// friendlyScanError 把上下文取消与路径错误转成用户可读的中文消息。
func friendlyScanError(err error) string {
	if errors.Is(err, context.Canceled) {
		return "扫描已取消"
	}
	return "扫描失败: " + err.Error()
}

// writeError 输出与项目其他接口一致的中文错误体 {"error": "..."}。
func writeError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}
