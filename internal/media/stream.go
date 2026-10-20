// Package media 的流式播放：
// 把 absPath 指向的文件经 http.ServeContent 写入响应，
// Range 断点续传（206/416/Content-Range）与 Content-Type 推断全部由标准库处理，
// 本包不手写任何 Range 解析。
package media

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"

	"music-online-service/internal/httpx"
)

// Stream 将 absPath 指向的文件流式写入响应（由 /api/media/stream handler 调用）：
//   - 文件不存在 → 404；其余 Open/Stat 失败（权限等）→ 500；
//   - 目录没有可播放的字节流 → 400（与下载接口"不能下载目录"同构，
//     避免 ServeContent 对目录半途报 EISDIR 造成已发 200 头的残缺响应）；
//   - 其余交给 http.ServeContent：按文件名扩展名推断 Content-Type
//     （.mp3→audio/mpeg 为标准库内建；.flac/.m4a/.ogg 由任务 12 在 main 组装时
//     经 mime.AddExtensionType 注册），修改时间供 If-Modified-Since 条件请求比对；
//   - Range 请求头（bytes=2-5 / bytes=6- / 越界）由 ServeContent 原生处理：
//     206 + Content-Range、越界 416，本函数不做任何 Range 解析。
func Stream(w http.ResponseWriter, r *http.Request, absPath string) {
	f, err := os.Open(absPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			// 文件不存在：404，不泄露内部结构
			httpx.WriteErr(w, http.StatusNotFound, "文件不存在")
			return
		}
		// 其余打开失败（权限等）按内部错误处理
		httpx.WriteErr(w, http.StatusInternalServerError, "读取文件失败")
		return
	}
	// 只读句柄，关闭失败无副作用，defer 释放即可
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		// 打开成功但取元数据失败（打开间隙被删等罕见竞态）按内部错误处理
		httpx.WriteErr(w, http.StatusInternalServerError, "读取文件失败")
		return
	}
	if info.IsDir() {
		// 目录没有可播放的字节流，明确拒绝而非让 ServeContent 中途报错
		httpx.WriteErr(w, http.StatusBadRequest, "不能播放目录")
		return
	}

	// 传入文件名供 ServeContent 按扩展名推断 Content-Type；修改时间供条件请求比对
	http.ServeContent(w, r, filepath.Base(absPath), info.ModTime(), f)
}
