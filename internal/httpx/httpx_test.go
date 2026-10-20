package httpx

import (
	"net/http/httptest"
	"strings"
	"testing"
)

// TestWriteJSON 验证：WriteJSON 输出指定的状态码、Content-Type 与 JSON body。
func TestWriteJSON(t *testing.T) {
	// 构造一个假 ResponseWriter 用于捕获响应
	rec := httptest.NewRecorder()

	WriteJSON(rec, 200, map[string]int{"a": 1})

	// 断言状态码为 200
	if rec.Code != 200 {
		t.Errorf("状态码应为 200，实际: %d", rec.Code)
	}
	// 断言 Content-Type 为 application/json
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type 应为 \"application/json\"，实际: %q", ct)
	}
	// 断言 body 为紧凑 JSON，且不带多余字符
	if body := rec.Body.String(); body != `{"a":1}` {
		t.Errorf("body 应为 {\"a\":1}，实际: %q", body)
	}
}

// TestReadJSONBadBody 验证：请求体为非法 JSON 时 ReadJSON 返回错误，
// 由 handler 层将该错误转换为 400 响应。
func TestReadJSONBadBody(t *testing.T) {
	// 构造携带非法 JSON 的请求
	req := httptest.NewRequest("POST", "/", strings.NewReader("{not-json"))

	var dst map[string]any
	if err := ReadJSON(req, &dst); err == nil {
		t.Error("非法 JSON 应返回错误，实际返回 nil")
	}
}
