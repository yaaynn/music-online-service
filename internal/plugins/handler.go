package plugins

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"

	"music-online-service/internal/httpx"
)

// actionResponse 是动作执行成功的响应体，data 原样透传插件的 result.data。
type actionResponse struct {
	OK   bool            `json:"ok"`
	Data json.RawMessage `json:"data,omitempty"`
}

// NewHandler 创建插件管理接口处理器（均挂在 /api/plugins 下，鉴权由外层负责）：
//   - GET    /api/plugins                    插件列表
//   - GET    /api/plugins/{id}               插件详情
//   - POST   /api/plugins/{id}/enable        启用
//   - POST   /api/plugins/{id}/disable       停用
//   - PUT    /api/plugins/{id}/config        保存配置 {values:{...}}
//   - GET    /api/plugins/{id}/logs          最近日志
//   - POST   /api/plugins/{id}/actions/{action}  执行动作（body 为动作参数 JSON）
func NewHandler(m *Manager) http.Handler {
	mux := http.NewServeMux()

	// 列表：返回全部已发现插件及当前启用状态/配置值
	mux.HandleFunc("GET /api/plugins", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"plugins": m.List()})
	})

	// 详情
	mux.HandleFunc("GET /api/plugins/{id}", func(w http.ResponseWriter, r *http.Request) {
		info, ok := m.Get(r.PathValue("id"))
		if !ok {
			httpx.WriteErr(w, http.StatusNotFound, "插件不存在")
			return
		}
		httpx.WriteJSON(w, http.StatusOK, info)
	})

	// 启用/停用：返回更新后的插件信息
	mux.HandleFunc("POST /api/plugins/{id}/enable", func(w http.ResponseWriter, r *http.Request) {
		m.setEnabled(w, r.PathValue("id"), true)
	})
	mux.HandleFunc("POST /api/plugins/{id}/disable", func(w http.ResponseWriter, r *http.Request) {
		m.setEnabled(w, r.PathValue("id"), false)
	})

	// 保存配置：请求体 {"values":{key:value}}
	mux.HandleFunc("PUT /api/plugins/{id}/config", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Values map[string]any `json:"values"`
		}
		if err := httpx.ReadJSON(r, &body); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体格式错误")
			return
		}
		if body.Values == nil {
			body.Values = map[string]any{}
		}
		info, err := m.UpdateConfig(r.PathValue("id"), body.Values)
		if err != nil {
			writePluginErr(w, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, info)
	})

	// 日志：返回内存中最近的日志
	mux.HandleFunc("GET /api/plugins/{id}/logs", func(w http.ResponseWriter, r *http.Request) {
		logs, err := m.Logs(r.PathValue("id"))
		if err != nil {
			writePluginErr(w, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"logs": logs})
	})

	// 执行动作：body 可空；非空时必须是 JSON 对象，原样作为 input 下发给插件
	mux.HandleFunc("POST /api/plugins/{id}/actions/{action}", func(w http.ResponseWriter, r *http.Request) {
		input := map[string]any{}
		if r.Body != nil {
			dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
			if err := dec.Decode(&input); err != nil && !errors.Is(err, io.EOF) {
				httpx.WriteErr(w, http.StatusBadRequest, "动作参数必须是 JSON 对象")
				return
			}
		}
		result, err := m.Run(r.Context(), r.PathValue("id"), r.PathValue("action"), input)
		if err != nil {
			writePluginErr(w, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, actionResponse{OK: true, Data: result})
	})

	return mux
}

// setEnabled 是启用/停用端点的公共实现。
func (m *Manager) setEnabled(w http.ResponseWriter, id string, enabled bool) {
	if err := m.SetEnabled(id, enabled); err != nil {
		writePluginErr(w, err)
		return
	}
	info, ok := m.Get(id)
	if !ok {
		httpx.WriteErr(w, http.StatusNotFound, "插件不存在")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, info)
}

// writePluginErr 把插件层错误映射为 HTTP 状态码：
// 不存在 → 404，未启用 → 403，动作不存在 → 404，
// 插件执行失败 → 502，参数校验失败 → 400，其余按 500 处理。
func writePluginErr(w http.ResponseWriter, err error) {
	var runErr *RunError
	var badReq *BadRequestError
	switch {
	case errors.Is(err, ErrNotFound):
		httpx.WriteErr(w, http.StatusNotFound, "插件不存在")
	case errors.Is(err, ErrDisabled):
		httpx.WriteErr(w, http.StatusForbidden, "插件未启用")
	case errors.Is(err, ErrActionNotFound):
		httpx.WriteErr(w, http.StatusNotFound, "插件动作不存在")
	case errors.As(err, &runErr):
		httpx.WriteErr(w, http.StatusBadGateway, runErr.Message)
	case errors.As(err, &badReq):
		httpx.WriteErr(w, http.StatusBadRequest, badReq.Message)
	default:
		httpx.WriteErr(w, http.StatusInternalServerError, "插件操作失败")
	}
}

// UIHandler 返回插件自定义页面的静态资源处理器：
//   - 路径形如 /plugin-ui/{id}/{rest}，未认证即可访问（供 sandbox iframe 加载）；
//   - 只允许访问清单声明的 ui 目录内的普通文件，并解析符号链接防止越界；
//   - 目录路径自动回退入口 HTML，不做目录列表。
func (m *Manager) UIHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 只接受 GET/HEAD
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			httpx.WriteErr(w, http.StatusMethodNotAllowed, "方法不允许")
			return
		}
		rel := strings.TrimPrefix(r.URL.Path, "/plugin-ui/")
		id, rest, _ := strings.Cut(rel, "/")
		m.mu.RLock()
		p, ok := m.plugins[id]
		m.mu.RUnlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		root, index := p.manifest.uiRoot(p.dir)
		if root == "" {
			http.NotFound(w, r)
			return
		}

		// 清洗相对路径：以 "/" 为根做 POSIX Clean，任何 ".." 都会在此被消解而非逃出 root
		clean := strings.TrimPrefix(path.Clean("/"+rest), "/")
		// 访问目录（空路径或以 "/" 结尾）时回退到清单声明的入口 HTML
		if clean == "" || strings.HasSuffix(rest, "/") {
			clean = path.Join(clean, index)
		}
		if clean == "" {
			http.NotFound(w, r)
			return
		}
		full := filepath.Join(root, filepath.FromSlash(clean))
		if !within(root, full) {
			http.NotFound(w, r)
			return
		}
		// 解析符号链接后再次校验，防止插件通过软链接暴露 ui 目录外的文件
		resolved, err := filepath.EvalSymlinks(full)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		resolvedRoot, err := filepath.EvalSymlinks(root)
		if err != nil || !within(resolvedRoot, resolved) {
			http.NotFound(w, r)
			return
		}
		fi, err := os.Stat(resolved)
		if err != nil || !fi.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}

		// 插件页面内容随时可能变化，禁用强缓存；同时禁止浏览器猜测 MIME
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		f, err := os.Open(resolved)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
	})
}
