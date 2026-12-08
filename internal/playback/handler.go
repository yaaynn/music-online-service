// handler.go 提供播放状态的 HTTP 接口：
//   - GET  /api/player           读取当前用户的播放快照；
//   - PUT  /api/player           覆盖写入完整快照（revision 由服务端递增）；
//   - PUT  /api/player/position  仅更新进度，同曲才生效，避免旧设备覆盖新队列。
//
// 鉴权由装配方统一处理（main.go 的 /api/ 前缀已挂 auth.RequireAuth），
// 处理器内部仍会兜底校验用户名，与 collection 的写法保持一致。
package playback

import (
	"math"
	"net/http"

	"music-online-service/internal/auth"
	"music-online-service/internal/httpx"
)

// 单首曲目路径/名称的长度上限（按字节），防止异常请求写入超大字段。
const (
	maxTrackPathBytes = 4096
	maxTrackNameBytes = 512
)

// NewHandler 创建播放状态的路由处理器。
func NewHandler(store *Store) http.Handler {
	h := &handler{store: store}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/player", h.get)
	mux.HandleFunc("PUT /api/player", h.put)
	mux.HandleFunc("PUT /api/player/position", h.putPosition)
	return mux
}

// handler 持有存储层，供各路由方法复用。
type handler struct {
	store *Store
}

// username 从鉴权上下文取当前用户名；缺失时写 401 并返回 false。
func username(w http.ResponseWriter, r *http.Request) (string, bool) {
	user, ok := auth.UserFrom(r.Context())
	if !ok {
		httpx.WriteErr(w, http.StatusUnauthorized, "未登录")
		return "", false
	}
	return user, true
}

// get 读取当前用户的播放快照；从未保存过时返回空快照与 revision 0。
func (h *handler) get(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	snap, err := h.store.Get(user)
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, "读取播放状态失败")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, snap)
}

// put 覆盖写入完整快照，返回服务端递增后的 revision。
func (h *handler) put(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	var in PutInput
	if err := httpx.ReadJSON(r, &in); err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, "请求参数错误")
		return
	}
	// JSON null 归一为空队列，避免下游序列化出 null
	if in.Queue == nil {
		in.Queue = []Track{}
	}
	if msg := validatePut(in); msg != "" {
		httpx.WriteErr(w, http.StatusBadRequest, msg)
		return
	}
	revision, err := h.store.Put(user, in)
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, "保存播放状态失败")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int64{"revision": revision})
}

// positionInput 是进度上报的入参：index 与 path 用于定位"仍是同一首"。
type positionInput struct {
	Index    int     `json:"index"`
	Path     string  `json:"path"`
	Position float64 `json:"position"`
}

// putPosition 只更新进度；服务端当前曲已变化时返回 updated=false，不报错。
func (h *handler) putPosition(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	var in positionInput
	if err := httpx.ReadJSON(r, &in); err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, "请求参数错误")
		return
	}
	if in.Index < 0 || in.Path == "" || !validPosition(in.Position) {
		httpx.WriteErr(w, http.StatusBadRequest, "播放进度参数不合法")
		return
	}
	updated, err := h.store.PutPosition(user, in.Index, in.Path, in.Position)
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, "更新播放进度失败")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"updated": updated})
}

// validatePut 校验完整快照；合法返回空串，不合法返回中文原因。
func validatePut(in PutInput) string {
	// 模式必须是前端定义的四种之一
	switch in.Mode {
	case ModeOrdered, ModeLoop, ModeSingle, ModeShuffle:
	default:
		return "播放模式不合法"
	}
	// 队列长度上限，防止异常请求写入超大 JSON
	if len(in.Queue) > MaxQueueSize {
		return "播放队列过长"
	}
	// 下标合法范围 [-1, len-1]；空队列只允许 -1
	if in.Index < -1 || in.Index >= len(in.Queue) {
		return "播放队列下标不合法"
	}
	// 进度必须是非负有限数
	if !validPosition(in.Position) {
		return "播放进度不合法"
	}
	// 逐项校验曲目：path 必填，path/name 长度受限
	for _, track := range in.Queue {
		if track.Path == "" {
			return "播放队列中存在无路径的曲目"
		}
		if len(track.Path) > maxTrackPathBytes {
			return "曲目路径过长"
		}
		if len(track.Name) > maxTrackNameBytes {
			return "曲目名称过长"
		}
	}
	return ""
}

// validPosition 判断进度是否为非负有限数（排除 NaN/Inf/负数）。
func validPosition(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0
}
