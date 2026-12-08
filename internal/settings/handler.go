// 运行时设置的 HTTP 接口：
//   - GET /api/settings  读取当前设置
//   - PUT /api/settings  覆盖保存设置
//
// 鉴权由装配方在 mux 外套 auth.RequireAuth，本包不做鉴权。
package settings

import (
	"encoding/json"
	"io"
	"net/http"

	"music-online-service/internal/httpx"
)

// NewHandler 创建设置接口处理器。
func NewHandler(store *Store) http.Handler {
	mux := http.NewServeMux()

	// GET /api/settings：返回最新设置
	mux.HandleFunc("GET /api/settings", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, store.Get())
	})

	// PUT /api/settings：整体覆盖两个开关；请求体限制 16KB
	mux.HandleFunc("PUT /api/settings", func(w http.ResponseWriter, r *http.Request) {
		var next Settings
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&next); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体格式错误")
			return
		}
		if err := store.Update(next); err != nil {
			httpx.WriteErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		httpx.WriteJSON(w, http.StatusOK, store.Get())
	})

	return mux
}
