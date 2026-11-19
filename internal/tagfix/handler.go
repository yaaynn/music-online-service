// 本文件提供标签修复工具的 Web 接口：
//
//	GET  /api/tools/tagfix/scan?path=<虚拟路径>   扫描并分级，不写任何文件
//	POST /api/tools/tagfix/apply                 带入人工抉择后执行写入
//
// 安全约束：只读库仅表示"不允许上传"，库内文件允许改写标签（原地写入前仍强制备份）：
//   - 原地写入（in-place）同样可用于只读库内的文件，备份目录必填；
//   - 输出目录与备份目录都是虚拟路径，可位于存储根或只读库内；
//   - 两者都不得与被扫描目录完全相同，避免副本/备份污染下一次扫描；
//   - 写入前服务端重新扫描，人工抉择只对本次扫描出的文件生效。
package tagfix

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"

	"music-online-service/internal/httpx"
	"music-online-service/internal/media"
	"music-online-service/internal/roots"
)

// Handler 是标签修复工具的 HTTP 处理器。
type Handler struct {
	layout   *roots.Layout  // 虚拟路径 ↔ 物理路径解析
	onChange func()         // 写入成功后的变更通知（让音乐库缓存失效）
	mux      *http.ServeMux // 内部路由表（scan/apply 两个端点）

	writeMu sync.Mutex // 串行化写入请求，避免并发改写同一批文件
}

// scanResponse 是扫描接口的响应体。
type scanResponse struct {
	Root     string     `json:"root"`     // 扫描的虚拟根路径（"." 表示存储根）
	ReadOnly bool       `json:"readOnly"` // 扫描目录是否位于只读库
	Summary  Summary    `json:"summary"`  // 分级统计
	Files    []FilePlan `json:"files"`    // 仅包含需要关注的条目（自动修复/待抉择/损坏/出错）
}

// applyRequest 是执行接口的请求体。
type applyRequest struct {
	Path      string     `json:"path"`      // 扫描的虚拟根路径
	Mode      string     `json:"mode"`      // out（输出副本）或 in-place（原地改写）
	OutDir    string     `json:"outDir"`    // Mode=out 时的输出目录（虚拟路径）
	BackupDir string     `json:"backupDir"` // Mode=in-place 时的备份目录（虚拟路径）
	Decisions []Decision `json:"decisions"` // 人工抉择：path/field/value
}

// applyResponse 是执行接口的响应体。
type applyResponse struct {
	Root             string      `json:"root"`             // 扫描的虚拟根路径
	Result           WriteResult `json:"result"`           // 写入统计
	DecisionsApplied int         `json:"decisionsApplied"` // 成功匹配的抉择条数
	Summary          Summary     `json:"summary"`          // 写入后的分级统计
	Files            []FilePlan  `json:"files"`            // 仅包含需要关注的条目
}

// NewHandler 创建标签修复处理器，内部注册 scan/apply 两个端点。
func NewHandler(layout *roots.Layout) *Handler {
	h := &Handler{layout: layout}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tools/tagfix/scan", h.handleScan)
	mux.HandleFunc("POST /api/tools/tagfix/apply", h.handleApply)
	// 复用标准库路由的匹配能力：Handler 只暴露上述两个端点
	h.mux = mux
	return h
}

// ServeHTTP 把请求交给内部路由表（scan/apply）。
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mux.ServeHTTP(w, r)
}

// SetChangeNotifier 设置写入成功后的回调（用于让音乐库/收藏缓存失效）。
// 允许传 nil：此时写入不会触发任何通知。
func (h *Handler) SetChangeNotifier(fn func()) {
	h.onChange = fn
}

// handleScan 处理扫描请求：只读，不产生任何写入。
func (h *Handler) handleScan(w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	rootAbs, readOnly, displayRoot, err := h.resolveDir(rel)
	if err != nil {
		// 路径非法（绝对路径/穿越）与目录不存在分别映射为 400/404
		if errors.Is(err, fs.ErrNotExist) {
			httpx.WriteErr(w, http.StatusNotFound, "目录不存在")
		} else if errors.Is(err, errNotDir) {
			httpx.WriteErr(w, http.StatusBadRequest, "路径不是目录")
		} else {
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
		}
		return
	}

	plans, err := Scan(rootAbs, displayRoot)
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, "扫描失败: "+err.Error())
		return
	}
	// 扫描根位于只读库时，全部文件标记 readOnly：仅用于界面展示来源，
	// 不再限制写入方式（只读库仅表示不允许上传）
	for i := range plans {
		plans[i].ReadOnly = readOnly
	}

	httpx.WriteJSON(w, http.StatusOK, scanResponse{
		Root:     displayRoot,
		ReadOnly: readOnly,
		Summary:  Summarize(plans),
		Files:    relevantPlans(plans),
	})
}

// handleApply 处理写入请求：重新扫描 → 应用人工抉择 → 落盘 → 返回结果。
func (h *Handler) handleApply(w http.ResponseWriter, r *http.Request) {
	var req applyRequest
	if err := httpx.ReadJSON(r, &req); err != nil {
		httpx.WriteErr(w, http.StatusBadRequest, "请求体非法")
		return
	}

	rootAbs, readOnly, displayRoot, err := h.resolveDir(req.Path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			httpx.WriteErr(w, http.StatusNotFound, "目录不存在")
		} else if errors.Is(err, errNotDir) {
			httpx.WriteErr(w, http.StatusBadRequest, "路径不是目录")
		} else {
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
		}
		return
	}

	// 服务端重新扫描：不信任客户端提交的文件列表，避免越权写入
	plans, err := Scan(rootAbs, displayRoot)
	if err != nil {
		httpx.WriteErr(w, http.StatusInternalServerError, "扫描失败: "+err.Error())
		return
	}
	for i := range plans {
		plans[i].ReadOnly = readOnly
	}
	applied := SetDecisions(plans, req.Decisions)

	// 组装写入参数：两种模式都要求目标目录合法，且与扫描目录不完全相同
	opt, err := h.buildWriteOptions(req, rootAbs)
	if err != nil {
		// 参数问题统一按 400 返回：只读库内写入不再被拒绝
		httpx.WriteErr(w, http.StatusBadRequest, err.Error())
		return
	}

	// 串行写入，避免两个请求同时改写同一批文件/覆盖同一份备份
	h.writeMu.Lock()
	res := Apply(plans, opt)
	h.writeMu.Unlock()

	// 有文件成功写入时通知音乐库缓存失效（下次浏览重新解析标签）
	if res.Fixed > 0 && h.onChange != nil {
		h.onChange()
	}

	httpx.WriteJSON(w, http.StatusOK, applyResponse{
		Root:             displayRoot,
		Result:           res,
		DecisionsApplied: applied,
		Summary:          Summarize(plans),
		Files:            relevantPlans(plans),
	})
}

// errNotDir 表示目标路径存在但不是目录，用于区分 400 与 404。
var errNotDir = errors.New("路径不是目录")

// resolveDir 把前端传入的虚拟路径解析为物理目录：
// 返回值包括物理绝对路径、是否只读库、以及用于展示的虚拟根路径。
// 空串与 "." 都表示存储根；根目录的展示前缀同样为 "."，使 FilePlan.Path 保持虚拟路径形态。
func (h *Handler) resolveDir(rel string) (abs string, readOnly bool, displayRoot string, err error) {
	cleaned := path.Clean(strings.TrimSpace(rel))
	if cleaned == "" {
		cleaned = "."
	}
	abs, readOnly, err = h.layout.Resolve(cleaned)
	if err != nil {
		return "", false, "", err
	}

	// 必须是已存在的目录：文件与不存在的路径都不允许扫描
	fi, statErr := os.Stat(abs)
	if statErr != nil {
		return "", false, "", statErr
	}
	if !fi.IsDir() {
		return "", false, "", errNotDir
	}
	return abs, readOnly, cleaned, nil
}

// buildWriteOptions 校验并组装写入参数：
//   - out 模式：OutDir 必填，不能与扫描目录相同或位于扫描目录内；
//   - in-place 模式：BackupDir 必填，同样不能与扫描目录相同或位于扫描目录内。
//
// 两类目标都可位于存储根或只读库内——只读库仅限制上传。
// 返回的错误消息直接作为 400 响应展示给用户。
func (h *Handler) buildWriteOptions(req applyRequest, rootAbs string) (WriteOptions, error) {
	switch req.Mode {
	case ModeOut:
		if strings.TrimSpace(req.OutDir) == "" {
			return WriteOptions{}, errors.New("输出副本模式必须指定输出目录")
		}
		outAbs, err := h.resolveWritableDir(req.OutDir, "输出目录")
		if err != nil {
			return WriteOptions{}, err
		}
		// 与扫描根相同或位于其内都会被下一次扫描当成源文件，必须拒绝
		if samePath(rootAbs, outAbs) {
			return WriteOptions{}, errors.New("输出目录不能与扫描目录相同")
		}
		if isUnderDir(outAbs, rootAbs) {
			return WriteOptions{}, errors.New("输出目录不能位于扫描目录内")
		}
		return WriteOptions{Mode: ModeOut, OutDir: outAbs}, nil

	case ModeInPlace:
		if strings.TrimSpace(req.BackupDir) == "" {
			return WriteOptions{}, errors.New("原地改写必须指定备份目录")
		}
		backupAbs, err := h.resolveWritableDir(req.BackupDir, "备份目录")
		if err != nil {
			return WriteOptions{}, err
		}
		if samePath(rootAbs, backupAbs) {
			return WriteOptions{}, errors.New("备份目录不能与扫描目录相同")
		}
		if isUnderDir(backupAbs, rootAbs) {
			return WriteOptions{}, errors.New("备份目录不能位于扫描目录内")
		}
		return WriteOptions{Mode: ModeInPlace, BackupDir: backupAbs}, nil

	default:
		return WriteOptions{}, errors.New("写入方式必须是 out 或 in-place")
	}
}

// isUnderDir 判断 child 是否位于 parent 之内（不含 parent 自身）。
// 两者都是已解析的绝对路径；Rel 失败（跨卷等）时保守地返回 false，
// 由其他校验（存在性、写入时的实际错误）兜底。
func isUnderDir(child, parent string) bool {
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// resolveWritableDir 解析虚拟目录路径并确认落点是已挂载的目录（或尚不存在）。
// 存储根与只读库内的目录都允许作为输出/备份目标——只读库仅限制上传。
// 存在的路径必须是目录；不存在的路径由 Apply 在写入时创建。
func (h *Handler) resolveWritableDir(rel, label string) (abs string, err error) {
	cleaned := path.Clean(strings.TrimSpace(rel))
	if cleaned == "" || cleaned == "." {
		return "", errors.New(label + "不能是存储根目录")
	}
	abs, _, err = h.layout.Resolve(cleaned)
	if err != nil {
		return "", errors.New(label + "路径非法")
	}
	// 路径存在但不是目录时拒绝，避免写入时对文件执行 MkdirAll
	if fi, statErr := os.Stat(abs); statErr == nil && !fi.IsDir() {
		return "", errors.New(label + "不是目录")
	} else if statErr != nil && !errors.Is(statErr, fs.ErrNotExist) {
		return "", errors.New("无法访问" + label)
	}
	return abs, nil
}

// relevantPlans 过滤扫描结果：只返回需要用户关注的条目，
// 全部字段正常且无错误的文件不进入响应，避免整库扫描时响应体过大。
func relevantPlans(plans []FilePlan) []FilePlan {
	out := make([]FilePlan, 0, len(plans))
	for _, p := range plans {
		if !p.NeedsWrite() && p.Err == "" && !hasAttentionField(p) {
			continue
		}
		out = append(out, p)
	}
	return out
}

// hasAttentionField 判断文件是否包含非 clean 字段（review/broken 必须展示给用户）。
func hasAttentionField(p FilePlan) bool {
	for _, f := range p.Fields {
		if f.Kind != media.TagClean {
			return true
		}
	}
	return false
}
