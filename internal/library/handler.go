package library

import (
	"errors"
	"net/http"
	"sync"
	"time"

	"music-online-service/internal/httpx"
	"music-online-service/internal/roots"
)

// NewHandler 创建音乐库路由处理器，注册：
//   - GET /api/library          返回音乐库扫描与聚合结果（存储根 + 全部只读库）；
//     refresh=1 强制重扫，其余取值（含缺省）命中 60 秒进程内缓存
//
// 返回 *Handler 以便装配方在文件变化时调用 Invalidate 立即失效缓存。
// 鉴权由装配方统一处理：main.go 已把本处理器挂到受保护子 mux，
// 全局 auth.RequireAuth 中间件（/api/ 前缀）已生效，本包不重复鉴权。
func NewHandler(layout *roots.Layout, tagger TagLookup) *Handler {
	return newHandler(layout, tagger)
}

// newHandler 构造处理器实例（测试可直接访问未导出字段）。
func newHandler(layout *roots.Layout, tagger TagLookup) *Handler {
	return &Handler{scan: newScanner(layout, tagger)}
}

// Handler 是 GET /api/library 的实现：
// 用互斥锁把扫描串行化，避免并发请求重复扫盘（缓存击穿）。
type Handler struct {
	scan *scanner

	mu       sync.Mutex // 保护 cached/cachedAt，并串行化扫描
	cached   *Result    // 最近一次成功扫描结果
	cachedAt time.Time  // 该结果对应的扫描起始时刻
}

// Invalidate 清空缓存，使下一次请求重新扫描。
// 文件上传/改名/移动/移入回收站/恢复后由装配方调用，
// 避免最长 60 秒内继续返回陈旧扫描结果（前端因此无需手动刷新）。
func (h *Handler) Invalidate() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.cached = nil
}

// ServeHTTP 处理音乐库请求：
//   - 缓存新鲜且非 refresh=1 → 直接返回缓存结果（scannedAt 保持首次时间）；
//   - 否则执行扫描并刷新缓存；
//   - 文件数超限 → 400；其余扫描失败 → 500。
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// 仅 refresh=1 触发强制重扫，其余取值（含 refresh=0）均走缓存
	refresh := r.URL.Query().Get("refresh") == "1"

	h.mu.Lock()
	defer h.mu.Unlock()

	now := h.scan.clock()
	if !refresh && h.cached != nil && now.Sub(h.cachedAt) < cacheTTL {
		httpx.WriteJSON(w, http.StatusOK, h.cached)
		return
	}

	res, err := h.scan.scan()
	if err != nil {
		if errors.Is(err, errTooManyFiles) {
			// 文件数超限属于可调整的请求范围问题，按参数错误口径返回 400
			httpx.WriteErr(w, http.StatusBadRequest, "音乐库文件过多，请缩小目录范围")
			return
		}
		// 根目录不可读等扫描失败：不泄露内部错误细节
		httpx.WriteErr(w, http.StatusInternalServerError, "扫描音乐库失败")
		return
	}

	h.cached = res
	h.cachedAt = now
	httpx.WriteJSON(w, http.StatusOK, res)
}
