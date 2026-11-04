package files

import (
	"errors"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"

	"music-online-service/internal/httpx"
	"music-online-service/internal/roots"
)

// newDownloadHandler 返回 GET /api/files/download 的处理器：
// 按查询参数 path 下载 layout 中的单个文件（存储根与只读库均可下载）。规则：
//   - 防穿越复用唯一守门人（经 roots.Layout.Resolve 调 pathsafe）：
//     绝对路径/越出对应根目录的 rel 一律 400；
//   - 文件不存在 → 404；其余 Stat/Open 失败（权限等）→ 500；
//   - 目录不可作为下载对象 → 400；
//   - 响应头按 RFC 5987 形态设置附件下载：
//     Content-Disposition: attachment; filename*=UTF-8”<url.PathEscape(文件名)>
//     保证中文/空格等非 ASCII 文件名在浏览器端正确还原。
//   - 响应体经 http.ServeContent 输出：按扩展名补全 Content-Type，
//     并天然支持 Range 断点续传与 If-Modified-Since 条件请求。
func newDownloadHandler(layout *roots.Layout) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 查询参数缺失或为空时 Get 返回 ""，Resolve 即解析为根目录（随后按目录拒绝）
		rel := r.URL.Query().Get("path")

		// 下载是只读操作：只读库内的文件同样允许（readOnly 标记不参与拒绝）
		abs, _, err := layout.Resolve(rel)
		if err != nil {
			// 穿越路径/绝对路径属于客户端参数错误
			httpx.WriteErr(w, http.StatusBadRequest, "路径非法")
			return
		}

		info, err := os.Stat(abs)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				// 文件不存在：404，不泄露内部结构
				httpx.WriteErr(w, http.StatusNotFound, "文件不存在")
				return
			}
			// 其余 Stat 失败（权限等）按内部错误处理
			httpx.WriteErr(w, http.StatusInternalServerError, "读取文件失败")
			return
		}
		if info.IsDir() {
			// 目录没有可下载的字节流，明确拒绝而非让 ServeContent 中途报错
			httpx.WriteErr(w, http.StatusBadRequest, "不能下载目录")
			return
		}

		f, err := os.Open(abs)
		if err != nil {
			// 打开失败（权限等）按内部错误处理
			httpx.WriteErr(w, http.StatusInternalServerError, "读取文件失败")
			return
		}
		// 只读句柄，关闭失败无副作用，defer 释放即可
		defer f.Close()

		// RFC 5987：filename* 携带 URL 编码的 UTF-8 文件名。
		// 用 url.PathEscape 而非 url.QueryEscape：RFC 5987 的 ext-value
		// 只认 pct-encoded，"+" 在其中是普通字符而非空格（QueryEscape
		// 会把空格编成 "+"，浏览器会把 "歌 曲.mp3" 显示为 "歌+曲.mp3"）；
		// PathEscape 把空格编成 %20，其余字符的 pct-encoded 语义与
		// ext-value 兼容，浏览器端可正确还原原文件名。
		name := filepath.Base(abs)
		w.Header().Set("Content-Disposition",
			"attachment; filename*=UTF-8''"+url.PathEscape(name))

		// 传入文件名供 ServeContent 按扩展名推断 Content-Type；修改时间供条件请求比对
		http.ServeContent(w, r, name, info.ModTime(), f)
	})
}
