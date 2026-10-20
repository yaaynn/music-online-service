package media

import (
	"net/http"

	"music-online-service/internal/httpx"
	"music-online-service/internal/pathsafe"
)

// NewHandler 创建媒体路由处理器，注册（带 /api 前缀）：
//   - GET /api/media/stream?path=R  流式播放 root 下的音频/视频文件，
//     支持 Range 断点续传（实现在 stream.go）；路径穿越 → 400；
//     文件不存在 → 404；目录 → 400
//   - GET /api/media/cover?path=R   内嵌封面图（真身由任务 11 的标签解析实现），
//     本任务先恒返回 404 {"error":"未找到封面"} 占位：前端在 hasCover=false 时
//     不请求封面，占位不影响 API 契约
//
// 鉴权由装配方在 mux 外套 auth.RequireAuth（任务 12 统一组装），本包不做鉴权。
// 注意：本包不可 import internal/files（files 的目录浏览引用本包类型，会成环），
// 防穿越复用下沉后的唯一守门人 pathsafe.Resolve。
func NewHandler(root string) http.Handler {
	mux := http.NewServeMux()

	// GET /api/media/stream：按 query path 流式播放单个文件
	mux.HandleFunc("GET /api/media/stream", func(w http.ResponseWriter, r *http.Request) {
		// 查询参数缺失或为空时 Get 返回 ""，Resolve 即解析为根目录（随后按目录拒绝）
		rel := r.URL.Query().Get("path")

		abs, err := pathsafe.Resolve(root, rel)
		if err != nil {
			// 穿越路径/绝对路径属于客户端参数错误
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}

		// 控制者裁决（任务 8）：.trash 内文件允许经 stream 访问
		// （回收站内音频可预览），与下载接口同一口径，不加拦截
		Stream(w, r, abs)
	})

	// GET /api/media/cover：内嵌封面图，任务 11 前恒 404 占位
	mux.HandleFunc("GET /api/media/cover", func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteErr(w, http.StatusNotFound, "未找到封面")
	})

	return mux
}
