// Package files 提供用户文件存储的核心能力：
// 目录浏览、变更（mkdir/rename/move/trash）、分片上传、下载，
// 以及路径安全解析（防穿越）与回收站目录约定的再导出门面。
//
// 路径安全的实现真身已下沉至 internal/pathsafe（任务 10）：internal/files 因目录
// 浏览需要引用 internal/media 的类型，而媒体流 handler 也要复用守门人，直接互相
// 引用会构成 import 环。本文件保留同名再导出，使包内既有调用点与公开 API
// （files.Resolve / files.IsUnderTrash / files.IsTrashRoot / files.TrashDirName）
// 保持不变；守门逻辑仍由 pathsafe 单一实现（唯一守门人不变）。
package files

import (
	"music-online-service/internal/pathsafe"
)

// TrashDirName 是回收站目录的约定名称，固定位于存储根目录下。
// 真身定义在 internal/pathsafe，此处常量再导出保持既有引用不变。
const TrashDirName = pathsafe.TrashDirName

// Resolve 将用户提供的相对路径 rel 安全解析为 root 下的绝对路径，
// 绝对路径与越出根目录的穿越路径一律报错（错误分类见真身文档）。
// 委托给唯一守门人 pathsafe.Resolve，此处仅作 API 再导出。
func Resolve(root, rel string) (string, error) {
	return pathsafe.Resolve(root, rel)
}

// IsUnderTrash 判断相对路径 rel 是否位于回收站目录内
// （先 Clean 再大小写不敏感比较，语义见真身文档）。
// 委托给 pathsafe.IsUnderTrash，此处仅作 API 再导出。
func IsUnderTrash(rel string) bool {
	return pathsafe.IsUnderTrash(rel)
}

// IsTrashRoot 判断相对路径 rel 经 Clean 后是否恰好是回收站目录本身
// （大小写不敏感，语义见真身文档）。
// 委托给 pathsafe.IsTrashRoot，此处仅作 API 再导出。
func IsTrashRoot(rel string) bool {
	return pathsafe.IsTrashRoot(rel)
}
