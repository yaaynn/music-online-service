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

// distSub 是以 dist 为根的只读文件系统，静态托管与热更新下发共用：
// 站点根按它服务页面，/client-update/ 按它下发可更新的构建产物。
// embed 的子目录必然存在，fs.Sub 仅在根不存在时报错，理论不可达。
var distSub = func() fs.FS {
	sub, err := fs.Sub(distFS, "dist")
	if err != nil {
		panic(err)
	}
	return sub
}()

// assetsPrefix 是前端构建产物的哈希资源目录：
// 该目录下的文件名带内容哈希，可长期缓存；缺失时必须返回 404，
// 不能回退 index.html，否则浏览器会把 HTML 当成 JS 执行导致白屏。
const assetsPrefix = "assets/"

// cacheControlFor 返回静态文件的缓存策略：
//   - 带哈希的 assets/ 资源内容随文件名变化，可一年强缓存；
//   - index.html、logo.svg 等固定文件名必须每次协商，避免升级后继续引用旧资源。
func cacheControlFor(name string) string {
	if strings.HasPrefix(name, assetsPrefix) {
		return "public, max-age=31536000, immutable"
	}
	return "no-cache"
}

// Handler 返回静态资源处理器，路由规则：
//   - 请求路径能映射到 dist 内的普通文件 → 按文件服务
//     （http.ServeContent 负责 Content-Type 推断、If-Modified-Since 条件请求）；
//   - assets/ 下未命中的文件 → 404（升级后旧页面请求旧哈希资源时不再返回 HTML）；
//   - 其他未命中路径（SPA 客户端路由）或根路径 "/" → 回退返回 index.html。
//
// 装配方保证 /api 开头的请求不会到达本处理器（main 中 /api/ 前缀已抢先注册）；
// 收到未知请求一律 404（index.html 缺失属包资产损坏，理论不可达）。
func Handler() http.Handler {
	// 经 http.FS 包装后 Open 返回 http.File（自带 Seek），
	// 可直接交给 http.ServeContent 处理
	hfs := http.FS(distSub)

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
					w.Header().Set("Cache-Control", cacheControlFor(name))
					http.ServeContent(w, r, st.Name(), st.ModTime(), f)
					f.Close()
					return
				}
				f.Close()
			}
		}

		// 哈希资源缺失：直接 404，并禁止缓存错误响应。
		// 典型场景是升级后旧页面仍请求上一版的 index-<hash>.js，
		// 若回退 index.html 会得到 200 text/html，浏览器拒绝执行并白屏。
		if name == "assets" || strings.HasPrefix(name, assetsPrefix) {
			w.Header().Set("Cache-Control", "no-store")
			http.NotFound(w, r)
			return
		}

		// 未命中（含根路径 "/"）→ 回退 index.html，交给前端路由接管。
		// 入口文件必须协商缓存：发布新版本后浏览器能立即拿到新的资源引用。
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
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeContent(w, r, "index.html", st.ModTime(), index)
	})
}
