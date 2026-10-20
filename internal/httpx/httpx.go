// Package httpx 提供通用的 HTTP 处理助手：
// JSON 响应写出、统一错误响应，以及带大小限制的 JSON 请求体读取。
package httpx

import (
	"encoding/json"
	"net/http"
)

// maxJSONBodySize 是 JSON 请求体的最大字节数（1 MiB），
// 用于防止超大请求体耗尽内存；上传等大请求体端点不应使用 ReadJSON。
const maxJSONBodySize = 1 << 20 // 1 MiB

// WriteJSON 将 v 序列化为紧凑 JSON 后写入响应，
// 并设置指定的状态码与 Content-Type: application/json。
// 序列化失败时退化为 500 错误响应，避免写出残缺数据。
func WriteJSON(w http.ResponseWriter, status int, v any) {
	// 先序列化再写状态码，保证失败时还能返回合法的错误响应
	data, err := json.Marshal(v)
	if err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"internal error"}`))
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

// WriteErr 以 JSON 格式写入统一错误响应，body 形如 {"error":msg}。
func WriteErr(w http.ResponseWriter, status int, msg string) {
	WriteJSON(w, status, map[string]string{"error": msg})
}

// ReadJSON 从请求体读取并解析 JSON 到 dst。
// 请求体大小限制为 1 MiB（超出即报错）；
// 解析失败时返回错误，由 handler 层转换为 400 响应。
func ReadJSON(r *http.Request, dst any) error {
	// 包装请求体以强制执行大小上限
	r.Body = http.MaxBytesReader(nil, r.Body, maxJSONBodySize)
	dec := json.NewDecoder(r.Body)
	return dec.Decode(dst)
}
