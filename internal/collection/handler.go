package collection

import (
	"errors"
	"net/http"
	"path"
	"strconv"
	"strings"
	"unicode/utf8"

	"music-online-service/internal/auth"
	"music-online-service/internal/httpx"
)

// maxNameRunes 是歌单名称允许的最大字符数（按 Unicode 字符计，而非字节）。
const maxNameRunes = 50

// NewHandler 创建歌单与收藏的路由处理器。
// 鉴权由装配方统一处理：main.go 将本处理器挂到受保护子 mux，
// 全局 auth.RequireAuth（/api/ 前缀）已生效；处理器内部仍会兜底校验用户名。
func NewHandler(store *Store) http.Handler {
	h := &handler{store: store}

	mux := http.NewServeMux()
	// 歌单：列表 / 新建 / 详情 / 重命名 / 删除 / 加曲 / 移曲
	mux.HandleFunc("GET /api/playlists", h.listPlaylists)
	mux.HandleFunc("POST /api/playlists", h.createPlaylist)
	mux.HandleFunc("GET /api/playlists/{id}", h.getPlaylist)
	mux.HandleFunc("PATCH /api/playlists/{id}", h.renamePlaylist)
	mux.HandleFunc("DELETE /api/playlists/{id}", h.deletePlaylist)
	mux.HandleFunc("POST /api/playlists/{id}/items", h.addItems)
	mux.HandleFunc("DELETE /api/playlists/{id}/items", h.removeItemsUnderPrefix)
	mux.HandleFunc("DELETE /api/playlists/{id}/items/{itemId}", h.removeItem)
	// 收藏：按类型查询 / 新增（幂等）/ 取消（幂等）
	mux.HandleFunc("GET /api/favorites", h.listFavorites)
	mux.HandleFunc("PUT /api/favorites", h.putFavorite)
	mux.HandleFunc("DELETE /api/favorites", h.deleteFavorite)
	return mux
}

// handler 持有存储层，供各路由方法复用。
type handler struct {
	store *Store
}

// username 从鉴权上下文取当前用户名；缺失时写 401 并返回 false。
// 正常链路由 RequireAuth 保证存在，这里是防御性兜底。
func username(w http.ResponseWriter, r *http.Request) (string, bool) {
	user, ok := auth.UserFrom(r.Context())
	if !ok {
		httpx.WriteErr(w, http.StatusUnauthorized, "未登录")
		return "", false
	}
	return user, true
}

// playlistID 解析路径参数中的歌单 ID；非法（非数字/非正数）时写 404 并返回 false。
// 与"歌单不属于当前用户"使用同一响应，避免泄露歌单是否存在。
func playlistID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		httpx.WriteErr(w, http.StatusNotFound, "歌单不存在")
		return 0, false
	}
	return id, true
}

// normalizeName 去除名称首尾空白并校验长度；不合法时返回中文错误文案。
func normalizeName(raw string) (string, string) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", "歌单名称不能为空"
	}
	if utf8.RuneCountInString(name) > maxNameRunes {
		return "", "歌单名称不能超过 50 个字符"
	}
	return name, ""
}

// writeStoreError 把存储层错误映射为 HTTP 状态码与中文消息；
// action 用于默认 500 文案前缀（歌单操作 / 收藏操作）。
func writeStoreError(w http.ResponseWriter, err error, action string) {
	switch {
	case errors.Is(err, ErrPlaylistNotFound):
		httpx.WriteErr(w, http.StatusNotFound, "歌单不存在")
	case errors.Is(err, ErrNameExists):
		httpx.WriteErr(w, http.StatusConflict, "歌单名称已存在")
	case errors.Is(err, ErrItemNotFound):
		httpx.WriteErr(w, http.StatusNotFound, "歌单中的曲目不存在")
	default:
		// 数据库故障等内部错误不向客户端泄露细节
		httpx.WriteErr(w, http.StatusInternalServerError, action+"失败")
	}
}

// listPlaylists 处理 GET /api/playlists：返回当前账号的全部歌单摘要。
func (h *handler) listPlaylists(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}

	list, err := h.store.ListPlaylists(user)
	if err != nil {
		writeStoreError(w, err, "加载歌单")
		return
	}
	// 外层包一层对象，便于将来增加分页等字段
	httpx.WriteJSON(w, http.StatusOK, struct {
		Playlists []Playlist `json:"playlists"`
	}{Playlists: list})
}

// createPlaylist 处理 POST /api/playlists：新建歌单，成功返回 201。
func (h *handler) createPlaylist(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}

	var req struct {
		Name string `json:"name"`
	}
	if err := httpx.ReadJSON(r, &req); err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	name, msg := normalizeName(req.Name)
	if msg != "" {
		httpx.WriteErr(w, http.StatusBadRequest, msg)
		return
	}

	created, err := h.store.CreatePlaylist(user, name)
	if err != nil {
		writeStoreError(w, err, "新建歌单")
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, created)
}

// getPlaylist 处理 GET /api/playlists/{id}：返回歌单摘要与条目。
func (h *handler) getPlaylist(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	id, ok := playlistID(w, r)
	if !ok {
		return
	}

	detail, err := h.store.GetPlaylist(user, id)
	if err != nil {
		writeStoreError(w, err, "加载歌单")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, detail)
}

// renamePlaylist 处理 PATCH /api/playlists/{id}：重命名并返回最新摘要。
func (h *handler) renamePlaylist(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	id, ok := playlistID(w, r)
	if !ok {
		return
	}

	var req struct {
		Name string `json:"name"`
	}
	if err := httpx.ReadJSON(r, &req); err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	name, msg := normalizeName(req.Name)
	if msg != "" {
		httpx.WriteErr(w, http.StatusBadRequest, msg)
		return
	}

	updated, err := h.store.RenamePlaylist(user, id, name)
	if err != nil {
		writeStoreError(w, err, "重命名歌单")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, updated)
}

// deletePlaylist 处理 DELETE /api/playlists/{id}：删除歌单及其条目。
func (h *handler) deletePlaylist(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	id, ok := playlistID(w, r)
	if !ok {
		return
	}

	if err := h.store.DeletePlaylist(user, id); err != nil {
		writeStoreError(w, err, "删除歌单")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"message": "已删除歌单"})
}

// addItems 处理 POST /api/playlists/{id}/items：批量追加曲目，返回最新详情。
func (h *handler) addItems(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	id, ok := playlistID(w, r)
	if !ok {
		return
	}

	var req struct {
		Items []ItemInput `json:"items"`
	}
	if err := httpx.ReadJSON(r, &req); err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	if len(req.Items) == 0 {
		httpx.WriteErr(w, http.StatusBadRequest, "请选择要添加的曲目")
		return
	}
	// 逐条校验并补齐展示兜底：path 是必需键，name 缺失时取路径最后一段
	for i := range req.Items {
		if req.Items[i].Path == "" {
			httpx.WriteErr(w, http.StatusBadRequest, "曲目参数无效")
			return
		}
		if req.Items[i].Name == "" {
			req.Items[i].Name = path.Base(req.Items[i].Path)
		}
	}

	detail, err := h.store.AddItems(user, id, req.Items)
	if err != nil {
		writeStoreError(w, err, "添加曲目")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, detail)
}

// removeItem 处理 DELETE /api/playlists/{id}/items/{itemId}：移除单曲并返回最新详情。
func (h *handler) removeItem(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	id, ok := playlistID(w, r)
	if !ok {
		return
	}

	itemID, err := strconv.ParseInt(r.PathValue("itemId"), 10, 64)
	if err != nil || itemID <= 0 {
		httpx.WriteErr(w, http.StatusNotFound, "歌单中的曲目不存在")
		return
	}

	detail, err := h.store.RemoveItem(user, id, itemID)
	if err != nil {
		writeStoreError(w, err, "移除曲目")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, detail)
}

// removeItemsUnderPrefix 处理 DELETE /api/playlists/{id}/items?prefix=目录：
// 一次删除该目录及其子目录下的全部条目，返回删除数量与最新详情。
func (h *handler) removeItemsUnderPrefix(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	id, ok := playlistID(w, r)
	if !ok {
		return
	}

	// 目录路径来自音乐库的虚拟路径，空白值没有明确语义，直接拒绝
	prefix := strings.TrimSpace(r.URL.Query().Get("prefix"))
	if prefix == "" {
		httpx.WriteErr(w, http.StatusBadRequest, "目录路径不能为空")
		return
	}

	detail, removed, err := h.store.RemoveItemsUnderPrefix(user, id, prefix)
	if err != nil {
		writeStoreError(w, err, "移除曲目")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, struct {
		Removed  int64   `json:"removed"`  // 实际删除的条目数
		Playlist *Detail `json:"playlist"` // 删除后的歌单详情
	}{Removed: removed, Playlist: detail})
}

// validKind 判断收藏类型是否为三种受支持值之一。
func validKind(kind string) bool {
	return kind == KindTrack || kind == KindAlbum || kind == KindArtist
}

// fillFavoriteDefaults 校验收藏对象的键字段并补齐展示名称：
// 歌曲需要 path，专辑需要 album，歌手需要 artist；name 缺失时取主键字段。
func fillFavoriteDefaults(in *FavoriteInput) bool {
	switch in.Kind {
	case KindTrack:
		if in.Path == "" {
			return false
		}
		if in.Name == "" {
			in.Name = path.Base(in.Path)
		}
	case KindAlbum:
		if in.Album == "" {
			return false
		}
		if in.Name == "" {
			in.Name = in.Album
		}
	case KindArtist:
		if in.Artist == "" {
			return false
		}
		if in.Name == "" {
			in.Name = in.Artist
		}
	default:
		return false
	}
	return true
}

// listFavorites 处理 GET /api/favorites?kind=...：返回指定类型的收藏列表。
func (h *handler) listFavorites(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}
	kind := r.URL.Query().Get("kind")
	if !validKind(kind) {
		httpx.WriteErr(w, http.StatusBadRequest, "收藏类型无效")
		return
	}

	items, err := h.store.ListFavorites(user, kind)
	if err != nil {
		writeStoreError(w, err, "加载收藏")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, struct {
		Items []Favorite `json:"items"`
	}{Items: items})
}

// putFavorite 处理 PUT /api/favorites：新增收藏，重复收藏幂等返回成功。
func (h *handler) putFavorite(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}

	var in FavoriteInput
	if err := httpx.ReadJSON(r, &in); err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	if !validKind(in.Kind) {
		httpx.WriteErr(w, http.StatusBadRequest, "收藏类型无效")
		return
	}
	if !fillFavoriteDefaults(&in) {
		httpx.WriteErr(w, http.StatusBadRequest, "收藏对象参数无效")
		return
	}

	if err := h.store.AddFavorite(user, in); err != nil {
		writeStoreError(w, err, "收藏")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"message": "已收藏"})
}

// deleteFavorite 处理 DELETE /api/favorites?kind=&path=&album=&artist=：
// 取消收藏，对象不存在也返回成功（幂等）。
func (h *handler) deleteFavorite(w http.ResponseWriter, r *http.Request) {
	user, ok := username(w, r)
	if !ok {
		return
	}

	// DELETE 用查询参数传键值，避免部分代理丢弃 DELETE 请求体
	q := r.URL.Query()
	in := FavoriteInput{
		Kind:   q.Get("kind"),
		Path:   q.Get("path"),
		Album:  q.Get("album"),
		Artist: q.Get("artist"),
	}
	if !validKind(in.Kind) {
		httpx.WriteErr(w, http.StatusBadRequest, "收藏类型无效")
		return
	}
	if !fillFavoriteDefaults(&in) {
		httpx.WriteErr(w, http.StatusBadRequest, "收藏对象参数无效")
		return
	}

	if err := h.store.RemoveFavorite(user, in.Kind, in.Path, in.Album, in.Artist); err != nil {
		writeStoreError(w, err, "取消收藏")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"message": "已取消收藏"})
}
