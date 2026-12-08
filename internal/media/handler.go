package media

import (
	"context"
	"net/http"
	"os"
	"path/filepath"

	"music-online-service/internal/httpx"
	"music-online-service/internal/roots"
)

// BoundLyrics 是外部歌词关联库注入的「优先歌词来源」：
// 命中已关联歌词时返回结果与 true；未关联时返回 false，
// 由内置来源（同名 .lrc → 内嵌歌词）继续兜底。
type BoundLyrics interface {
	AssociatedLyrics(absPath, virtualPath string) (LyricsResult, bool)
}

// AutoLyrics 是可选的「自动加载歌词」能力：
// 在已关联、同名 .lrc、内嵌歌词全部为空后调用，成功时直接返回新歌词。
type AutoLyrics interface {
	AutoBindLyrics(ctx context.Context, absPath, virtualPath string) (LyricsResult, bool)
}

// Handler 是媒体域路由处理器；bound 允许装配方注入歌词关联库。
type Handler struct {
	mux   *http.ServeMux
	bound BoundLyrics
}

// SetBoundLyrics 注入已关联歌词的读取器，需在开始提供服务前调用一次。
func (h *Handler) SetBoundLyrics(b BoundLyrics) {
	h.bound = b
}

// ServeHTTP 实现 http.Handler，把请求交给内部路由表。
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mux.ServeHTTP(w, r)
}

// NewHandler 创建媒体路由处理器，注册（带 /api 前缀）：
//   - GET /api/media/stream?path=R  流式播放 layout 中的音频/视频文件（存储根与只读库均可），
//     支持 Range 断点续传（实现在 stream.go）；路径穿越 → 400；
//     文件不存在 → 404；目录 → 400
//   - GET /api/media/cover?path=R   内嵌封面图（实现在 tags.go）：经 tagger 解析
//     （含内存/磁盘两级缓存，封面文件随解析落盘到缓存目录），
//     从缓存目录读 <sha256(abs)>.<ext> 返回；tagger 为 nil（未装配标签解析）或
//     文件非音频/无封面 → 404
//   - GET /api/media/lyrics?path=R  歌词查询（实现在 lyrics.go）：同名 .lrc 优先，
//     其次内嵌歌词；无歌词也返回 200（source:"none"、lines:[]）；
//     路径穿越/目录 → 400，文件不存在 → 404；tagger 为 nil 时跳过内嵌来源、仍读 .lrc
//   - GET /api/media/subtitle?path=R 视频外挂字幕（实现在 subtitle.go）：查找同目录同名的
//     .vtt/.srt（.vtt 优先、大小写不敏感），统一输出 WebVTT；无字幕/无有效 cue → 404；
//     路径穿越/目录 → 400，视频文件不存在 → 404
//
// 播放/封面/歌词/字幕都是只读操作：虚拟路径经 roots.Layout 解析后，只读库内的文件
// 与存储根同口径放行（readOnly 标记不参与拒绝）。
// 鉴权由装配方在 mux 外套 auth.RequireAuth（任务 12 统一组装），本包不做鉴权。
// 注意：本包不可 import internal/files（files 的目录浏览引用本包类型，会成环），
// 防穿越复用下沉后的唯一守门人 pathsafe.Resolve（由 roots.Layout.Resolve 调用）。
func NewHandler(layout *roots.Layout, tagger *CachedTagger) *Handler {
	h := &Handler{mux: http.NewServeMux()}
	mux := h.mux

	// GET /api/media/stream：按 query path 流式播放单个文件
	mux.HandleFunc("GET /api/media/stream", func(w http.ResponseWriter, r *http.Request) {
		// 查询参数缺失或为空时 Get 返回 ""，Resolve 即解析为根目录（随后按目录拒绝）
		rel := r.URL.Query().Get("path")

		abs, _, err := layout.Resolve(rel)
		if err != nil {
			// 穿越路径/绝对路径属于客户端参数错误
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}

		// 控制者裁决（任务 8）：.trash 内文件允许经 stream 访问
		// （回收站内音频可预览），与下载接口同一口径，不加拦截
		Stream(w, r, abs)
	})

	// GET /api/media/cover：内嵌封面图，封面文件由 CachedTagger 解析时落盘到缓存目录
	mux.HandleFunc("GET /api/media/cover", func(w http.ResponseWriter, r *http.Request) {
		// 未装配标签解析器时维持任务 10 的 404 占位行为
		if tagger == nil {
			httpx.WriteErr(w, http.StatusNotFound, "未找到封面")
			return
		}

		rel := r.URL.Query().Get("path")
		abs, _, err := layout.Resolve(rel)
		if err != nil {
			// 穿越路径/绝对路径属于客户端参数错误，与 stream 同口径
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}

		// 先 Lookup：命中缓存或触发解析（封面随之提取落盘），再据其裁决有无封面
		info := tagger.Lookup(abs)
		if info == nil || !info.HasCover {
			httpx.WriteErr(w, http.StatusNotFound, "未找到封面")
			return
		}

		// 从缓存目录定位封面文件；缓存声称有封面但文件缺失时同样 404
		cover, ok := tagger.CoverPath(abs)
		if !ok {
			httpx.WriteErr(w, http.StatusNotFound, "未找到封面")
			return
		}

		f, err := os.Open(cover)
		if err != nil {
			// 缓存文件在查询间隙被清理等罕见竞态，按无封面处理
			httpx.WriteErr(w, http.StatusNotFound, "未找到封面")
			return
		}
		defer f.Close()

		fi, err := f.Stat()
		if err != nil {
			// 打开成功但取元数据失败（打开间隙被删等罕见竞态）按内部错误处理
			httpx.WriteErr(w, http.StatusInternalServerError, "读取封面失败")
			return
		}

		// 文件名自带扩展名 → ServeContent 按扩展名推断 Content-Type
		// （.jpg→image/jpeg 等为标准库内建表）；修改时间供 If-Modified-Since 条件请求
		http.ServeContent(w, r, filepath.Base(cover), fi.ModTime(), f)
	})

	// GET /api/media/lyrics：同名 .lrc 优先，其次内嵌歌词；无歌词也为 200
	mux.HandleFunc("GET /api/media/lyrics", func(w http.ResponseWriter, r *http.Request) {
		rel := r.URL.Query().Get("path")
		abs, _, err := layout.Resolve(rel)
		if err != nil {
			// 穿越路径/绝对路径属于客户端参数错误，与 stream/cover 同口径
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}

		// 先校验主文件：不存在 → 404；目录 → 400（歌词接口以音频文件为查询对象）
		fi, err := os.Stat(abs)
		if err != nil {
			httpx.WriteErr(w, http.StatusNotFound, "文件不存在")
			return
		}
		if fi.IsDir() {
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}

		// 已关联歌词优先：由歌词库读取（可能包含翻译），
		// 未关联或关联文件缺失时继续走内置来源
		if h.bound != nil {
			if bound, ok := h.bound.AssociatedLyrics(abs, rel); ok {
				httpx.WriteJSON(w, http.StatusOK, bound)
				return
			}
		}

		res := noLyrics()
		if tagger != nil {
			// 读取失败仅可能是主文件在校验后被删等罕见竞态，按不存在处理
			res, err = tagger.Lyrics(abs)
			if err != nil {
				httpx.WriteErr(w, http.StatusNotFound, "文件不存在")
				return
			}
		} else if lrc, ok := readLRCFile(abs); ok {
			// 未装配标签解析器：跳过内嵌来源，但仍可读取同名 .lrc
			res = lrc
		}

		// 完全没有任何歌词时，按设置尝试自动搜索并绑定第一条（离线模式只查本地）
		if len(res.Lines) == 0 {
			if auto, ok := h.bound.(AutoLyrics); ok {
				if bound, boundOK := auto.AutoBindLyrics(r.Context(), abs, rel); boundOK {
					httpx.WriteJSON(w, http.StatusOK, bound)
					return
				}
			}
		}

		httpx.WriteJSON(w, http.StatusOK, res)
	})

	// GET /api/media/subtitle：返回与视频同名外挂字幕的 WebVTT 内容
	mux.HandleFunc("GET /api/media/subtitle", func(w http.ResponseWriter, r *http.Request) {
		rel := r.URL.Query().Get("path")
		abs, _, err := layout.Resolve(rel)
		if err != nil {
			// 穿越路径/绝对路径属于客户端参数错误，与 stream/cover/lyrics 同口径
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}

		// 先校验主文件：不存在 → 404；目录 → 400（字幕接口以视频文件为查询对象）
		fi, err := os.Stat(abs)
		if err != nil {
			httpx.WriteErr(w, http.StatusNotFound, "文件不存在")
			return
		}
		if fi.IsDir() {
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}

		// 找不到同名 .vtt/.srt 或转换后无有效 cue 时统一 404，前端据此不渲染 <track>
		vtt, ok := loadSubtitle(abs)
		if !ok {
			httpx.WriteErr(w, http.StatusNotFound, "未找到字幕")
			return
		}

		// 字幕统一为 UTF-8 WebVTT；no-cache 保证替换字幕文件后刷新即可生效
		w.Header().Set("Content-Type", "text/vtt; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(vtt)
	})

	return h
}
