package files

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"

	"music-online-service/internal/httpx"
)

// 变更端点的请求体结构，字段名与 API 契约锁定：
// mkdir 为 {path}；rename 为 {path,newName}；move 为 {paths,destDir}；trash 为 {paths}。
type (
	mkdirRequest struct {
		Path string `json:"path"`
	}
	renameRequest struct {
		Path    string `json:"path"`
		NewName string `json:"newName"`
	}
	moveRequest struct {
		Paths   []string `json:"paths"`
		DestDir string   `json:"destDir"`
	}
	trashRequest struct {
		Paths []string `json:"paths"`
	}
)

// NewHandler 创建文件路由处理器，注册（带 /api 前缀）：
//   - GET  /api/files         目录浏览（不依赖 mutator，传 nil 也可用）
//   - GET  /api/trash         回收站浏览：以 <root>/.trash 为根，形态与 /api/files 一致；
//     回收站目录不存在时返回 200 []（空回收站是常态，非错误）
//   - POST /api/files/mkdir   创建目录：200；已存在 409；路径非法 400
//   - POST /api/files/rename  重命名：200 返回新相对路径；新名非法 400；源不存在 404；撞已有目标 409
//   - POST /api/files/move    批量移动：200 返回逐条结果；destDir 命中回收站 403；路径穿越 400
//   - POST /api/files/trash   批量移入回收站：200 返回逐条结果；src 为回收站根本身 400
//     （控制者裁决）；src 已位于回收站内 403；路径穿越 400
//   - GET  /api/files/download 文件下载（RFC 5987 附件头）：路径穿越 400；文件不存在 404
func NewHandler(root string, lookup TagLookup, mutator *Mutator) http.Handler {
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

	// GET /api/trash：回收站浏览，与 /api/files 同构，但以 <root>/.trash 为浏览根。
	// 回收站目录不存在时按"空回收站"返回 200 []（契约要求空数组，而非 404/null）。
	// rel 相对回收站根解析：List 的防穿越与错误分类逻辑原样复用，
	// 经此无法借 rel（如 "../music"）越出回收站（Resolve 以回收站根做前缀校验）。
	mux.HandleFunc("GET /api/trash", func(w http.ResponseWriter, r *http.Request) {
		// 查询参数缺失或为空时 Get 返回 ""，即列出回收站根目录
		rel := r.URL.Query().Get("path")

		// 先确认回收站目录存在：不存在即空回收站，直接返回空数组；
		// 子路径不存在仍走 List 的错误映射（404），与空回收站相区分
		trashRoot := filepath.Join(root, TrashDirName)
		if _, err := os.Stat(trashRoot); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				httpx.WriteJSON(w, http.StatusOK, []Entry{})
				return
			}
			// 其余 Stat 失败（权限等）按内部错误处理
			httpx.WriteErr(w, http.StatusInternalServerError, "读取回收站失败")
			return
		}

		entries, err := List(trashRoot, rel, lookup)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidPath):
				// 穿越/绝对路径属于参数或路径非法
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			case errors.Is(err, ErrTrashPath), errors.Is(err, fs.ErrNotExist):
				// rel 命中回收站相对写法（如 ?path=.trash，该目录本就不存在）与
				// 不存在的子目录统一按"不存在"处理，不泄露内部结构
				httpx.WriteErr(w, http.StatusNotFound, "目录不存在")
			default:
				// 其余读取失败（权限等）按内部错误处理
				httpx.WriteErr(w, http.StatusInternalServerError, "读取目录失败")
			}
			return
		}

		httpx.WriteJSON(w, http.StatusOK, entries)
	})

	// POST /api/files/mkdir：创建目录（可含多级父目录）
	mux.HandleFunc("POST /api/files/mkdir", func(w http.ResponseWriter, r *http.Request) {
		// mutator 未装配时拒绝写操作，避免空指针 panic
		if mutator == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "变更功能未启用")
			return
		}
		var req mkdirRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体非法")
			return
		}
		if err := mutator.Mkdir(req.Path); err != nil {
			switch {
			case errors.Is(err, ErrInvalidPath):
				// 绝对路径/穿越路径 → 参数非法
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			case errors.Is(err, ErrAlreadyExists):
				// 同名目录/文件冲突
				httpx.WriteErr(w, http.StatusConflict, "目录已存在")
			default:
				httpx.WriteErr(w, http.StatusInternalServerError, "创建目录失败")
			}
			return
		}
		// 回传 path 便于前端按规范化路径刷新视图
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"path": req.Path})
	})

	// POST /api/files/rename：原目录内重命名，返回新相对路径
	mux.HandleFunc("POST /api/files/rename", func(w http.ResponseWriter, r *http.Request) {
		if mutator == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "变更功能未启用")
			return
		}
		var req renameRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体非法")
			return
		}
		newRel, err := mutator.Rename(req.Path, req.NewName)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidPath):
				// 路径穿越，或新名含分隔符/为 ".." 等目录引用名
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			case errors.Is(err, ErrAlreadyExists):
				// 撞已有目标：显式冲突，不静默覆盖（控制者裁决）
				httpx.WriteErr(w, http.StatusConflict, "目标名称已存在")
			case errors.Is(err, fs.ErrNotExist):
				httpx.WriteErr(w, http.StatusNotFound, "文件不存在")
			default:
				httpx.WriteErr(w, http.StatusInternalServerError, "重命名失败")
			}
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"path": newRel})
	})

	// POST /api/files/move：批量移动，整体恒 200 并返回逐条结果
	mux.HandleFunc("POST /api/files/move", func(w http.ResponseWriter, r *http.Request) {
		if mutator == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "变更功能未启用")
			return
		}
		var req moveRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体非法")
			return
		}
		// 回收站拦截在 handler 层（控制者裁决）：destDir 命中回收站（大小写不敏感，
		// 含 "a/../.trash" 等清洗后落点）一律 403；src 位于回收站内不拦截（恢复场景合法）
		if IsUnderTrash(req.DestDir) {
			httpx.WriteErr(w, http.StatusForbidden, "禁止移入回收站")
			return
		}
		// 预检全部路径合法性：穿越/绝对路径属于客户端参数错误，整单 400；
		// 与逐项失败（如源不存在 → 200 + 每项 ok:false）相区分
		if _, err := Resolve(root, req.DestDir); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}
		for _, p := range req.Paths {
			// 控制者裁决：src 为回收站目录本身 → 整单 400（参数错误）；
			// ".trash/xxx" 的移动是恢复场景，不命中本判定
			if IsTrashRoot(p) {
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
				return
			}
			if _, err := Resolve(root, p); err != nil {
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
				return
			}
		}
		// 逐条执行并逐条返回结果，单项失败不影响其他项
		httpx.WriteJSON(w, http.StatusOK, mutator.Move(req.Paths, req.DestDir))
	})

	// POST /api/files/trash：批量移入回收站，整体恒 200 并返回逐条结果
	mux.HandleFunc("POST /api/files/trash", func(w http.ResponseWriter, r *http.Request) {
		if mutator == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "变更功能未启用")
			return
		}
		var req trashRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体非法")
			return
		}
		// 预检全部路径合法性（与 move 端点同构）：整单拒绝，不得部分执行
		for _, p := range req.Paths {
			// 控制者裁决：回收站目录本身不可作为操作对象 → 400。
			// 必须先于 IsUnderTrash 判定——回收站根同样命中 IsUnderTrash，
			// 但语义是"路径非法"（400）而非"禁止移入"（403）
			if IsTrashRoot(p) {
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
				return
			}
			// 已位于回收站内（.trash/xxx）→ 403，杜绝回收站套娃
			if IsUnderTrash(p) {
				httpx.WriteErr(w, http.StatusForbidden, "禁止移入回收站")
				return
			}
			// 穿越/绝对路径属于客户端参数错误 → 400
			if _, err := Resolve(root, p); err != nil {
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
				return
			}
		}
		// 逐条执行并逐条返回结果，单项失败不影响其他项
		httpx.WriteJSON(w, http.StatusOK, mutator.Trash(req.Paths))
	})

	// GET /api/files/download：按 query path 下载单个文件（实现在 download.go）
	mux.Handle("GET /api/files/download", newDownloadHandler(root))

	return mux
}
