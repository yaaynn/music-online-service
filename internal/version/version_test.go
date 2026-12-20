// 协议版本与 /api/version 接口测试：覆盖编码解析、双向兼容判断与 HTTP 响应。
package version

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestParseCompat(t *testing.T) {
	tests := []struct {
		code    string
		want    Compat
		wantErr bool
	}{
		{code: "1.1.1", want: Compat{Current: 1, Max: 1, Min: 1}},
		{code: "10.10.1", want: Compat{Current: 10, Max: 10, Min: 1}},
		{code: "9.10.1", want: Compat{Current: 9, Max: 10, Min: 1}},
		{code: "1.1", wantErr: true},
		{code: "1.1.1.1", wantErr: true},
		{code: "a.b.c", wantErr: true},
		{code: "2.1.1", wantErr: true}, // current > max
		{code: "1.1.2", wantErr: true}, // min > current
	}
	for _, test := range tests {
		got, err := ParseCompat(test.code)
		if test.wantErr {
			if err == nil {
				t.Errorf("ParseCompat(%q) 期望报错，实际得到 %+v", test.code, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("ParseCompat(%q) 报错: %v", test.code, err)
			continue
		}
		if got != test.want {
			t.Errorf("ParseCompat(%q) = %+v，期望 %+v", test.code, got, test.want)
		}
	}
}

func TestNegotiate(t *testing.T) {
	must := func(code string) Compat {
		c, err := ParseCompat(code)
		if err != nil {
			t.Fatalf("解析测试协议 %q: %v", code, err)
		}
		return c
	}

	tests := []struct {
		name       string
		client     string
		server     string
		compatible bool
		action     string
	}{
		{name: "完全相同", client: "1.1.1", server: "1.1.1", compatible: true},
		{name: "客户端声明支持更高服务端", client: "1.5.1", server: "5.5.1", compatible: true},
		{name: "客户端要求更高服务端且服务端满足", client: "5.5.3", server: "3.5.1", compatible: true},
		{name: "服务端过旧", client: "5.5.5", server: "1.1.1", compatible: false, action: ActionUpgradeServer},
		{name: "服务端过新", client: "1.1.1", server: "2.2.2", compatible: false, action: ActionUpgradeClient},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := Negotiate(must(test.client), must(test.server))
			if got.Compatible != test.compatible || got.Action != test.action {
				t.Fatalf("Negotiate(%s, %s) = compatible:%v action:%q，期望 compatible:%v action:%q",
					test.client, test.server, got.Compatible, got.Action, test.compatible, test.action)
			}
		})
	}
}

func TestHandler(t *testing.T) {
	// GET：无需登录，返回版本信息与禁用缓存的响应头
	recorder := httptest.NewRecorder()
	Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/version", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("GET 状态码 = %d，期望 200", recorder.Code)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q，期望 no-store", got)
	}
	var info InfoResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &info); err != nil {
		t.Fatalf("解析响应: %v", err)
	}
	if info.AppVersion != AppVersion || info.CompatCode != Protocol.String() {
		t.Errorf("响应版本 = %+v，期望 appVersion:%s compat:%s", info, AppVersion, Protocol.String())
	}
	if info.Compat != Protocol {
		t.Errorf("响应协议 = %+v，期望 %+v", info.Compat, Protocol)
	}

	// POST：明确拒绝，避免被当成通用接口
	recorder = httptest.NewRecorder()
	Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/api/version", nil))
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST 状态码 = %d，期望 405", recorder.Code)
	}
}
