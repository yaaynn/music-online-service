// 客户端前端热更新下发：把构建产物连同清单暴露在 /client-update/ 前缀下，
// 供桌面客户端比对版本后逐文件下载并校验。
//
// 资源直接取自 embed 的 dist 目录（与站点根同源），因此升级服务端二进制
// 即可让客户端拿到新界面，无需重新分发安装包，也不需要额外的磁盘目录与权限。
// 该前缀不经过 /api 鉴权：客户端在登录前就要判断是否需要更新，
// 清单与前端静态资源本身不含任何用户数据。
package web

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// updateMetaFile 是前端构建时写出的元信息文件名（见 frontend/vite.config.ts 的 hotUpdateMetaPlugin）
	updateMetaFile = "hot-update.json"
	// updateManifestName 是清单在 URL 前缀下的文件名
	updateManifestName = "manifest.json"
	// updatePrefix 是热更新资源的 URL 前缀（不含前导斜杠，与清洗后的路径对齐）
	updatePrefix = "client-update/"
)

// UpdateMeta 是构建产物自带的前端版本元信息。
type UpdateMeta struct {
	Schema  int    `json:"schema"`  // 清单结构版本，客户端据此判断能否解析
	Version string `json:"version"` // 前端版本：客户端仅在更高版本时更新
	Compat  string `json:"compat"`  // 协议版本：与客户端不一致时客户端不采用
	BuiltAt string `json:"builtAt"` // 构建时间，仅用于排查
}

// UpdateFile 是清单中的单个文件条目。
type UpdateFile struct {
	Path   string `json:"path"`   // 相对 dist 的路径（URL 中同样是相对路径）
	Size   int64  `json:"size"`   // 字节数：先比长度再校验哈希，尽快发现被截断的下载
	SHA256 string `json:"sha256"` // 小写十六进制摘要：客户端逐文件校验
}

// UpdateManifest 是下发给客户端的完整清单。
type UpdateManifest struct {
	Schema  int          `json:"schema"`
	Version string       `json:"version"`
	Compat  string       `json:"compat"`
	BuiltAt string       `json:"builtAt"`
	Files   []UpdateFile `json:"files"`
}

// updateHandler 负责 /client-update/ 下的清单与文件下发。
// 清单在首次请求时生成并缓存：遍历 dist 计算哈希只做一次，
// 之后所有请求复用同一份结果（embed 内容在进程生命周期内不会变化）。
type updateHandler struct {
	fsys fs.FS           // 资源根（dist 子树）
	hfs  http.FileSystem // 包装后交给 http.ServeContent，支持 Range 与条件请求

	once     sync.Once
	manifest *UpdateManifest
	files    map[string]UpdateFile // 路径 -> 条目：只有清单内的文件才允许下载
	err      error
}

// UpdateHandler 返回基于内置 dist 的热更新处理器；
// 装配方需把它注册到根 mux 的 "/client-update/" 前缀（不经鉴权）。
func UpdateHandler() http.Handler {
	return NewUpdateHandler(distSub)
}

// NewUpdateHandler 以给定文件系统为资源根构造处理器，
// 便于测试用内存文件系统驱动，避免测试依赖真实构建产物。
func NewUpdateHandler(fsys fs.FS) http.Handler {
	return &updateHandler{fsys: fsys, hfs: http.FS(fsys)}
}

// load 生成并缓存清单；返回错误表示当前构建没有可下发的前端产物
// （例如开发期 dist 仍是占位页，或前端构建未产出元信息）。
func (h *updateHandler) load() (*UpdateManifest, map[string]UpdateFile, error) {
	h.once.Do(func() {
		h.manifest, h.files, h.err = buildUpdateManifest(h.fsys)
	})
	return h.manifest, h.files, h.err
}

// buildUpdateManifest 遍历资源根，生成清单与路径索引。
// 元信息文件自身不进清单：它是清单的来源，客户端也不需要它。
func buildUpdateManifest(fsys fs.FS) (*UpdateManifest, map[string]UpdateFile, error) {
	raw, err := fs.ReadFile(fsys, updateMetaFile)
	if err != nil {
		// 元信息缺失说明这份 dist 不是由前端构建产出的（占位页/半成品），
		// 直接拒绝下发，避免客户端下载到不可用的界面
		return nil, nil, fmt.Errorf("缺少 %s，当前构建无可下发的前端：%w", updateMetaFile, err)
	}
	var meta UpdateMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, nil, fmt.Errorf("解析 %s: %w", updateMetaFile, err)
	}
	if meta.Version == "" || meta.Compat == "" {
		return nil, nil, errors.New("热更新元信息缺少 version 或 compat")
	}

	manifest := &UpdateManifest{
		Schema:  meta.Schema,
		Version: meta.Version,
		Compat:  meta.Compat,
		BuiltAt: meta.BuiltAt,
	}
	files := make(map[string]UpdateFile)
	err = fs.WalkDir(fsys, ".", func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || name == updateMetaFile {
			return nil
		}
		// 只接受常规文件：符号链接等特殊条目不属于构建产物
		if !entry.Type().IsRegular() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		sum, err := hashFile(fsys, name)
		if err != nil {
			return err
		}
		item := UpdateFile{Path: name, Size: info.Size(), SHA256: sum}
		files[name] = item
		manifest.Files = append(manifest.Files, item)
		return nil
	})
	if err != nil {
		return nil, nil, fmt.Errorf("遍历前端产物: %w", err)
	}
	if len(manifest.Files) == 0 {
		return nil, nil, errors.New("前端产物为空")
	}
	// WalkDir 已按字典序遍历，这里再排一次以固定清单输出顺序，便于比对与缓存
	sort.Slice(manifest.Files, func(i, j int) bool { return manifest.Files[i].Path < manifest.Files[j].Path })
	return manifest, files, nil
}

// hashFile 计算单个文件的 SHA-256（小写十六进制）。
func hashFile(fsys fs.FS, name string) (string, error) {
	file, err := fsys.Open(name)
	if err != nil {
		return "", err
	}
	defer file.Close()
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

// ServeHTTP 路由规则：
//   - /client-update/manifest.json → 返回清单（不缓存，版本变化必须立刻可见）；
//   - /client-update/<相对路径> → 返回清单内的单个文件（ETag 为内容摘要，协商缓存）；
//   - 其余一律 404（不在清单内的文件不对外暴露），非 GET/HEAD 返回 405。
func (h *updateHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writePlain(w, http.StatusMethodNotAllowed, "Method Not Allowed")
		return
	}

	// 清洗路径后必须仍落在前缀内：多余的分段（如 ../..）会在 Clean 时被折叠，
	// 折叠后若跳出前缀则直接 404，不进入任何文件访问
	name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
	if !strings.HasPrefix(name, updatePrefix) {
		writePlain(w, http.StatusNotFound, "Not Found")
		return
	}
	relative := strings.TrimPrefix(name, updatePrefix)

	manifest, files, err := h.load()
	if err != nil {
		// 当前构建没有可下发的前端（常见于开发期占位页）：明确告知不可用，
		// 客户端会静默跳过更新，不影响正常使用
		w.Header().Set("Cache-Control", "no-store")
		writePlain(w, http.StatusServiceUnavailable, "客户端更新不可用")
		return
	}

	if relative == updateManifestName {
		body, err := json.Marshal(manifest)
		if err != nil {
			// 结构固定，序列化失败理论不可达
			writePlain(w, http.StatusInternalServerError, "Internal Server Error")
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(body)
		}
		return
	}

	item, ok := files[relative]
	if !ok {
		w.Header().Set("Cache-Control", "no-store")
		writePlain(w, http.StatusNotFound, "Not Found")
		return
	}

	file, err := h.hfs.Open(relative)
	if err != nil {
		// 清单与文件系统不一致属资产损坏，按未找到处理
		w.Header().Set("Cache-Control", "no-store")
		writePlain(w, http.StatusNotFound, "Not Found")
		return
	}
	defer file.Close()

	// ETag 用内容摘要：客户端本来就按摘要校验，重装/切换版本时不需要额外的版本判断
	w.Header().Set("ETag", `"`+item.SHA256+`"`)
	w.Header().Set("Cache-Control", "no-cache")
	// 文件名不一定带哈希（如 logo.svg），交给 ServeContent 做条件请求与 Range；
	// embed 文件的修改时间恒为零值，传入零值即省略 Last-Modified
	http.ServeContent(w, r, relative, time.Time{}, file)
}

// writePlain 输出纯文本错误响应：错误响应禁止缓存，避免客户端记住 404/503。
func writePlain(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}
