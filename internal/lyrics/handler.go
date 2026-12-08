// 歌词域 HTTP 接口：
//   - GET    /api/lyrics/search?path=&title=&artist=&source=  搜索候选歌词（本地优先，source 选择在线源）
//   - POST   /api/lyrics/bind                     建立歌曲与歌词的关联
//   - DELETE /api/lyrics/bind?path=               解除关联
//
// 鉴权由装配方在 mux 外套 auth.RequireAuth，本包不做鉴权。
package lyrics

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"music-online-service/internal/httpx"
)

// NewHandler 创建歌词路由处理器（内部按完整 /api 路径注册）。
func NewHandler(svc *Service) http.Handler {
	mux := http.NewServeMux()

	// GET /api/lyrics/search：本地结果始终返回；source 指定在线来源
	//（auto / lrclib / netease / qq / kugou），为空或 local 时只查本地。
	// 歌名与歌手分开传参，避免同名歌曲被混在一起
	mux.HandleFunc("GET /api/lyrics/search", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		songPath := q.Get("path")
		if songPath == "" {
			httpx.WriteErr(w, http.StatusBadRequest, "缺少歌曲路径")
			return
		}
		source := strings.ToLower(strings.TrimSpace(q.Get("source")))
		switch source {
		case "", SourceLocal, SourceAuto, SourceLRCLIB, SourceNetease, SourceQQ, SourceKugou:
		default:
			httpx.WriteErr(w, http.StatusBadRequest, "未知歌词源")
			return
		}
		resp, err := svc.Search(r.Context(), songPath, q.Get("title"), q.Get("artist"), source)
		if err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, err.Error())
			return
		}
		httpx.WriteJSON(w, http.StatusOK, resp)
	})

	// POST /api/lyrics/bind：按搜索结果建立关联
	mux.HandleFunc("POST /api/lyrics/bind", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Song     string `json:"song"`
			ResultID string `json:"resultId"`
		}
		// 请求体限制 64KB：本接口只需要两个短字符串
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体格式错误")
			return
		}
		if req.Song == "" || req.ResultID == "" {
			httpx.WriteErr(w, http.StatusBadRequest, "缺少歌曲路径或结果标识")
			return
		}
		res, err := svc.Bind(r.Context(), req.Song, req.ResultID)
		if err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, err.Error())
			return
		}
		httpx.WriteJSON(w, http.StatusOK, res)
	})

	// DELETE /api/lyrics/bind：解除关联，回到同名 .lrc/内嵌歌词来源
	mux.HandleFunc("DELETE /api/lyrics/bind", func(w http.ResponseWriter, r *http.Request) {
		songPath := r.URL.Query().Get("path")
		if songPath == "" {
			httpx.WriteErr(w, http.StatusBadRequest, "缺少歌曲路径")
			return
		}
		if err := svc.Unbind(songPath); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, err.Error())
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	return mux
}
