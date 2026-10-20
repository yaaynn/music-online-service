// Package web 负责静态前端资源的托管：
// 经 go:embed 把 web/dist 目录整体打包进二进制，实现单文件部署；
// 对非 /api 开头的请求提供静态文件服务，未命中文件时回退 index.html，
// 以支持前端 SPA 的客户端路由（前端构建产物产出后覆盖 dist 即生效）。
package web

import (
	"embed"
	"io/fs"
	"net/http"
	"path"
	"strings"
)

// distFS 以只读方式嵌入 dist 目录的全部内容。
// all: 前缀使下划线/点开头的文件（如前端构建器的特殊产物）也一并嵌入。
//
//go:embed all:dist
var distFS embed.FS

// Handler 返回静态资源处理器，路由规则：
//   - 请求路径能映射到 dist 内的普通文件 → 按文件服务
//     （http.ServeContent 负责 Content-Type 推断、If-Modified-Since 条件请求）；
//   - 文件不存在（SPA 客户端路由路径）或请求根路径 "/" → 回退返回 index.html。
//
// 装配方保证 /api 开头的请求不会到达本处理器（main 中 /api/ 前缀已抢先注册）；
// 收到未知请求一律 404（index.html 缺失属包资产损坏，理论不可达）。
func Handler() http.Handler {
	// 以 dist 为子树根：后续路径相对 dist 解析，embed 产物对外即站点根
	dist, err := fs.Sub(distFS, "dist")
	if err != nil {
		// embed 的子目录必然存在，fs.Sub 仅在根不存在时报错，理论不可达
		panic(err)
	}
	// 经 http.FS 包装后 Open 返回 http.File（自带 Seek），
	// 可直接交给 http.ServeContent 处理
	hfs := http.FS(dist)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 清洗 URL 路径并去掉开头斜杠，得到 dist 内的目标文件名
		// （mux 已清洗过一次，这里再 Clean 一次防御直接构造的非常规路径）
		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")

		// 先探测目标文件：存在且为普通文件则精确服务该文件
		if name != "" {
			f, err := hfs.Open(name)
			if err == nil {
				st, serr := f.Stat()
				if serr == nil && !st.IsDir() {
					// 文件名供 Content-Type 推断；embed 文件 mtime 为零值，
					// ServeContent 会省略 Last-Modified，不影响服务
					http.ServeContent(w, r, st.Name(), st.ModTime(), f)
					f.Close()
					return
				}
				f.Close()
			}
		}

		// 未命中（含根路径 "/"）→ 回退 index.html，交给前端路由接管
		index, err := hfs.Open("index.html")
		if err != nil {
			// index.html 随包嵌入必然存在，仅在包资产损坏时到达此处
			http.NotFound(w, r)
			return
		}
		defer index.Close()

		st, err := index.Stat()
		if err != nil {
			http.NotFound(w, r)
			return
		}
		http.ServeContent(w, r, "index.html", st.ModTime(), index)
	})
}
