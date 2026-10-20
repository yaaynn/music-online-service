package files

import (
	"errors"
	"io/fs"
	"net/http"

	"music-online-service/internal/httpx"
)

// NewHandler 创建文件路由处理器，注册（带 /api 前缀）：
// GET /api/files  目录浏览：查询参数 path 指定相对目录，缺失或为空即根目录。
// 后续任务将在此追加 mkdir/rename/move/trash（任务 6）等端点。
func NewHandler(root string, lookup TagLookup) http.Handler {
	mux := http.NewServeMux()

	// 目录浏览：按错误类别映射状态码（400 路径非法 / 404 不存在 / 500 读取失败）
	mux.HandleFunc("GET /api/files", func(w http.ResponseWriter, r *http.Request) {
		// 查询参数缺失或为空时 Get 返回 ""，Resolve 即解析为根目录
		rel := r.URL.Query().Get("path")

		entries, err := List(root, rel, lookup)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidPath):
				// 穿越/绝对路径属于参数或路径非法
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			case errors.Is(err, ErrTrashPath), errors.Is(err, fs.ErrNotExist):
				// 回收站路径与不存在的目录统一按"不存在"处理，不泄露内部结构
				httpx.WriteErr(w, http.StatusNotFound, "目录不存在")
			default:
				// 其余读取失败（权限等）按内部错误处理
				httpx.WriteErr(w, http.StatusInternalServerError, "读取目录失败")
			}
			return
		}

		httpx.WriteJSON(w, http.StatusOK, entries)
	})

	return mux
}
