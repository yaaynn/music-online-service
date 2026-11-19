package files

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"

	"music-online-service/internal/httpx"
	"music-online-service/internal/roots"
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
	// 分片上传端点的请求体结构：init 为 {path,filename,totalChunks}；
	// complete 为 {uploadId,path?,filename?}（path/filename 可选，空串回退 init 值）。
	// chunk 端点没有请求体结构：body 是原始字节流，直接流式交给 UploadManager。
	uploadInitRequest struct {
		Path        string `json:"path"`
		Filename    string `json:"filename"`
		TotalChunks int    `json:"totalChunks"`
	}
	uploadCompleteRequest struct {
		UploadID string `json:"uploadId"`
		Path     string `json:"path"`
		Filename string `json:"filename"`
	}
	// 取消上传端点的请求体结构：{uploadId}
	uploadCancelRequest struct {
		UploadID string `json:"uploadId"`
	}
	// 目录浏览响应：entries 为条目数组，readOnly 标记当前目录是否位于只读库
	// （仅信息性标记：库内文件可修改、可删除，只是不允许上传）。
	listResponse struct {
		Entries  []Entry `json:"entries"`
		ReadOnly bool    `json:"readOnly"`
	}
)

// NewHandler 创建文件路由处理器，注册（带 /api 前缀）：
//   - GET  /api/files         目录浏览（不依赖 mutator，传 nil 也可用）；
//     响应为 {entries:[...], readOnly:bool}；存储根同时挂载全部只读库的虚拟顶层目录
//   - GET  /api/trash         回收站浏览：以 <storage>/.trash 为根，响应为 Entry 数组；
//     回收站目录不存在时返回 200 []（空回收站是常态，非错误）
//   - POST /api/files/mkdir   创建目录：200；已存在 409；路径非法 400（只读库内允许）
//   - POST /api/files/rename  重命名：200 返回新相对路径；新名非法 400；库挂载根 400；
//     源不存在 404；撞已有目标 409（只读库内允许）
//   - POST /api/files/move    批量移动：200 返回逐条结果；destDir 命中回收站 403；路径穿越 400；
//     库挂载根作源 400（只读库内作为源与目标均允许）
//   - POST /api/files/trash   批量移入回收站：200 返回逐条结果；src 为回收站根本身 400；
//     src 已位于回收站内 403；路径穿越 400；库挂载根 400（只读库内文件允许移入）
//   - GET  /api/files/download 文件下载（RFC 5987 附件头）：路径穿越 400；文件不存在 404；
//     只读库内文件允许下载
//   - POST /api/upload/init    分片上传建任务：200 {uploadId}；path 命中回收站 403；
//     path 位于只读库 403；路径/文件名非法 400；uploads 未装配 500
//   - POST /api/upload/chunk   写分片（body 原始字节，流式落盘不限大小）：200；
//     未知任务 404；分片序号越界/非法 400
//   - POST /api/upload/complete 合并落位：200 {path}；缺块 400（消息含缺失块号）；
//     目标已存在 409（保留分片，可改 filename/path 重发）；未知任务 404；回收站/只读库 403
//   - GET  /api/upload/status  查询会话已收分片：200（字段见 uploadStatus）；未知任务 404
//   - POST /api/upload/cancel  取消并删除会话分片：200 {ok:true}；未知任务 404
//
// layout 提供「存储根 + 多个只读库」的虚拟路径解析；mutator 按同一布局解析，
// 因此只读库内的改名/移动/删除都直接作用于库内文件——只读库仅表示"不允许上传"。
// 上传端点仍只作用于 storage 根，命中只读库一律 403。
// 参数 uploads 为分片上传管理器：nil 时全部 upload 端点一律返回 500（功能未装配）。
func NewHandler(layout *roots.Layout, lookup TagLookup, mutator *Mutator, uploads *UploadManager) http.Handler {
	mux := http.NewServeMux()

	// 目录浏览：按错误类别映射状态码（400 路径非法 / 404 不存在 / 500 读取失败）
	mux.HandleFunc("GET /api/files", func(w http.ResponseWriter, r *http.Request) {
		// 查询参数缺失或为空时 Get 返回 ""，Resolve 即解析为根目录
		rel := r.URL.Query().Get("path")

		entries, readOnly, err := List(layout, rel, lookup)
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

		// 响应携带 readOnly：仅用于"当前目录位于只读库"的来源标记，
		// 前端据此隐藏上传入口；改名/移动/删除等写操作在库内仍然可用
		httpx.WriteJSON(w, http.StatusOK, listResponse{Entries: entries, ReadOnly: readOnly})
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
		trashRoot := filepath.Join(layout.Storage, TrashDirName)
		if _, err := os.Stat(trashRoot); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				httpx.WriteJSON(w, http.StatusOK, []Entry{})
				return
			}
			// 其余 Stat 失败（权限等）按内部错误处理
			httpx.WriteErr(w, http.StatusInternalServerError, "读取回收站失败")
			return
		}

		entries, err := ListDir(trashRoot, rel, lookup)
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
		// 路径合法性前置校验：只读库内允许创建目录（只读库仅限制上传），
		// 但仍需经布局解析拦住穿越/绝对路径，错误口径与其他端点一致
		if _, _, err := layout.Resolve(req.Path); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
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
		// 路径合法性前置校验：只读库内文件允许重命名，但库的挂载根是虚拟顶层目录入口，
		// 改名等于把整库摘出虚拟路径空间——按"路径非法"整单 400 拒绝
		if _, _, err := layout.Resolve(req.Path); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}
		if layout.IsMountRoot(req.Path) {
			httpx.WriteErr(w, http.StatusBadRequest, "库的挂载根不可重命名")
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
		// 与逐项失败（如源不存在 → 200 + 每项 ok:false）相区分。
		// 只读库内允许作为移动源与目标（只读库仅限制上传）；但库的挂载根不可移动，
		// 整单 400 拒绝，避免把整库从虚拟路径空间摘除
		if _, _, err := layout.Resolve(req.DestDir); err != nil {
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
			if _, _, err := layout.Resolve(p); err != nil {
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
				return
			}
			if layout.IsMountRoot(p) {
				httpx.WriteErr(w, http.StatusBadRequest, "库的挂载根不可移动")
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
		// 预检全部路径合法性（与 move 端点同构）：整单拒绝，不得部分执行；
		// src 位于只读库内允许移入回收站（只读库仅限制上传），但库的挂载根不可删除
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
			if _, _, err := layout.Resolve(p); err != nil {
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
				return
			}
			// 库的挂载根不可删除：它是虚拟顶层目录入口，删除等于整库消失
			if layout.IsMountRoot(p) {
				httpx.WriteErr(w, http.StatusBadRequest, "库的挂载根不可删除")
				return
			}
		}
		// 逐条执行并逐条返回结果，单项失败不影响其他项
		httpx.WriteJSON(w, http.StatusOK, mutator.Trash(req.Paths))
	})

	// GET /api/files/download：按 query path 下载单个文件（实现在 download.go）。
	// 下载属于只读操作：只读库内文件经布局解析后正常放行。
	mux.Handle("GET /api/files/download", newDownloadHandler(layout))

	// POST /api/upload/init：分片上传建任务，返回 {uploadId}
	mux.HandleFunc("POST /api/upload/init", func(w http.ResponseWriter, r *http.Request) {
		// 上传功能未装配时拒绝，避免空指针 panic
		if uploads == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "上传功能未启用")
			return
		}
		var req uploadInitRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体非法")
			return
		}
		// 分片总数预检：非正数没有意义（0 片会绕过 complete 的齐全校验拼出空文件）
		if req.TotalChunks <= 0 {
			httpx.WriteErr(w, http.StatusBadRequest, "分片总数非法")
			return
		}
		// 回收站前置拦截（控制者裁决）：IsUnderTrash 先 Clean 再大小写不敏感比较，
		// 回收站根本身（".trash"/".TRASH"）与回收站内路径一律 403"禁止移入回收站"
		if IsUnderTrash(req.Path) {
			httpx.WriteErr(w, http.StatusForbidden, "禁止移入回收站")
			return
		}
		// 只读库前置拦截：上传目标目录必须位于存储根；路径非法与 Init 的错误口径保持一致。
		// 名称中的"只读"只针对上传：库内改名/移动/删除等操作不受此拦截
		if _, readOnly, err := layout.Resolve(req.Path); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "路径或文件名非法")
			return
		} else if readOnly {
			httpx.WriteErr(w, http.StatusForbidden, "只读库不允许上传")
			return
		}
		id, err := uploads.Init(req.Path, req.Filename, req.TotalChunks)
		if err != nil {
			switch {
			case errors.Is(err, ErrTrashPath):
				// 库级兜底命中的回收站拦截，与前置拦截同一处置
				httpx.WriteErr(w, http.StatusForbidden, "禁止移入回收站")
			case errors.Is(err, ErrInvalidPath):
				// 路径穿越/绝对路径，或文件名退化为目录引用名
				httpx.WriteErr(w, http.StatusBadRequest, "路径或文件名非法")
			default:
				httpx.WriteErr(w, http.StatusInternalServerError, "初始化上传失败")
			}
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"uploadId": id})
	})

	// POST /api/upload/chunk：写一个分片，body 为原始字节流
	mux.HandleFunc("POST /api/upload/chunk", func(w http.ResponseWriter, r *http.Request) {
		if uploads == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "上传功能未启用")
			return
		}
		// 分片是原始字节流（单片可远大于 1 MiB），不经 ReadJSON、不设大小上限，
		// 直接把请求体流式交给 UploadManager 落盘
		id := r.URL.Query().Get("uploadId")
		index, err := strconv.Atoi(r.URL.Query().Get("index"))
		if err != nil || index < 0 {
			httpx.WriteErr(w, http.StatusBadRequest, "分片序号非法")
			return
		}
		if err := uploads.WriteChunk(id, index, r.Body); err != nil {
			switch {
			case errors.Is(err, fs.ErrNotExist):
				// id 非法或任务不存在（init 未发生/已被取消或清理），不泄露形态差异
				httpx.WriteErr(w, http.StatusNotFound, "上传任务不存在")
			case errors.Is(err, errChunkIndexOutOfRange):
				// 序号不在 init 约定的范围内：客户端参数错误，不得占用缓存盘
				httpx.WriteErr(w, http.StatusBadRequest, "分片序号非法")
			default:
				httpx.WriteErr(w, http.StatusInternalServerError, "写入分片失败")
			}
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	// POST /api/upload/complete：合并分片并原子落位，返回 {"path": 落位相对路径}
	mux.HandleFunc("POST /api/upload/complete", func(w http.ResponseWriter, r *http.Request) {
		if uploads == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "上传功能未启用")
			return
		}
		var req uploadCompleteRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体非法")
			return
		}
		// 改道回收站的前置拦截：complete 可用 path 覆盖 init 值，
		// 显式指向回收站（含根本身）一律 403，与 init 同一裁决；
		// path 为空串时回退 meta.json 的 init 值（init 已拦过），由库级兜底再拦
		if IsUnderTrash(req.Path) {
			httpx.WriteErr(w, http.StatusForbidden, "禁止移入回收站")
			return
		}
		// 只读库前置拦截：显式覆盖的 path 若指向只读库一律 403；
		// path 为空串时沿用 init 时的存储根路径（init 已拦截只读库）
		if req.Path != "" {
			if _, readOnly, err := layout.Resolve(req.Path); err != nil {
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
				return
			} else if readOnly {
				httpx.WriteErr(w, http.StatusForbidden, "只读库不允许上传")
				return
			}
		}
		finalRel, err := uploads.Complete(req.UploadID, req.Path, req.Filename)
		if err != nil {
			switch {
			case errors.Is(err, ErrTrashPath):
				// 库级兜底命中的回收站拦截，与前置拦截同一处置
				httpx.WriteErr(w, http.StatusForbidden, "禁止移入回收站")
			case errors.Is(err, errMissingChunk):
				// 缺块 → 400，错误消息含缺失块号，原样透传供前端定位补传
				httpx.WriteErr(w, http.StatusBadRequest, err.Error())
			case errors.Is(err, ErrAlreadyExists):
				// 目标已存在 → 409，分片保留，用户可改 filename/path 重发 complete
				httpx.WriteErr(w, http.StatusConflict, "目标已存在")
			case errors.Is(err, ErrInvalidPath):
				// 覆盖后的 path 穿越或文件名非法
				httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			case errors.Is(err, fs.ErrNotExist):
				httpx.WriteErr(w, http.StatusNotFound, "上传任务不存在")
			default:
				httpx.WriteErr(w, http.StatusInternalServerError, "合并分片失败")
			}
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"path": finalRel})
	})

	// GET /api/upload/status：查询会话已收分片，供前端刷新/断网后跳过已传部分
	mux.HandleFunc("GET /api/upload/status", func(w http.ResponseWriter, r *http.Request) {
		if uploads == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "上传功能未启用")
			return
		}
		id := r.URL.Query().Get("uploadId")
		status, err := uploads.Status(id)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				// id 形态非法或会话不存在（已取消/被清理/从未 init），不泄露形态差异
				httpx.WriteErr(w, http.StatusNotFound, "上传任务不存在")
				return
			}
			httpx.WriteErr(w, http.StatusInternalServerError, "读取上传状态失败")
			return
		}
		httpx.WriteJSON(w, http.StatusOK, status)
	})

	// POST /api/upload/cancel：取消上传并删除全部分片
	mux.HandleFunc("POST /api/upload/cancel", func(w http.ResponseWriter, r *http.Request) {
		if uploads == nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "上传功能未启用")
			return
		}
		var req uploadCancelRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体非法")
			return
		}
		if err := uploads.Cancel(req.UploadID); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				httpx.WriteErr(w, http.StatusNotFound, "上传任务不存在")
				return
			}
			httpx.WriteErr(w, http.StatusInternalServerError, "取消上传失败")
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	return mux
}
