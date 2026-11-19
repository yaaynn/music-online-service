// Package roots 提供「单一文件树命名空间」的路径解析能力：
// 存储根（storage_dir）是唯一可写根，只读库（libraries）以顶层虚拟目录的形式
// 挂载到同一命名空间中。浏览、下载、播放等只读操作按虚拟路径解析到对应物理根，
// 变更操作则由调用方按 Resolve 返回的 readOnly 标记做拦截。
//
// 本包只依赖 pathsafe（防穿越的唯一守门人），不依赖 files/media 等业务包，
// 避免构成 import 环。
package roots

import (
	"fmt"
	"path/filepath"
	"strings"

	"music-online-service/internal/pathsafe"
)

// Library 是一个只读库的挂载配置：Name 为虚拟顶层目录名，Path 为物理根目录。
type Library struct {
	Name string `toml:"name"` // 虚拟目录名（单个路径段，配置层已做唯一性与合法性校验）
	Path string `toml:"path"` // 只读库的物理根目录
}

// Layout 描述整个文件树的布局：Storage 为唯一可写根，Libraries 为只读库列表。
type Layout struct {
	Storage   string    // 存储根（可写，接受上传与变更）
	Libraries []Library // 只读库（按配置顺序挂载为顶层虚拟目录）
}

// New 构造文件树布局：storage 为可写根，libraries 为只读库列表（按给定顺序挂载）。
// 本函数只做组装，配置合法性（名称唯一、路径不重叠等）由 config 层校验。
func New(storage string, libraries []Library) *Layout {
	return &Layout{Storage: storage, Libraries: libraries}
}

// NewSingle 构造仅含存储根、没有任何只读库的布局。
// 单根场景（测试与未配置 libraries 的部署）使用；避免调用方手工构造 Layout。
func NewSingle(storage string) *Layout {
	return New(storage, nil)
}

// IsMountRoot 判断虚拟相对路径 rel 是否恰好是某个只读库的挂载根（顶层目录）。
// 挂载根本身不能改名、移动或删除：那等于直接操作库的物理目录，会让整个库失联。
// 库内部的文件与子目录返回 false，可正常参与写操作。
func (l *Layout) IsMountRoot(rel string) bool {
	// 绝对路径不是合法的虚拟路径；与 Resolve 的约定保持一致
	if filepath.IsAbs(rel) {
		return false
	}
	cleaned := filepath.Clean(rel)
	// 根目录或含分隔符的路径都不是挂载根（只有顶层单段名才是）
	if cleaned == "." || strings.ContainsRune(cleaned, filepath.Separator) {
		return false
	}
	for _, lib := range l.Libraries {
		if strings.EqualFold(cleaned, lib.Name) {
			return true
		}
	}
	return false
}

// Resolve 把虚拟相对路径 rel 解析为物理绝对路径，并返回该路径是否位于只读库内。
// 规则：
//   - rel 必须是相对路径（拒绝绝对路径），其余非法形态统一报错；
//   - rel 的第一段与某个只读库名大小写不敏感相等时，剩余部分在库根下解析，
//     返回 readOnly=true；
//   - 否则整个路径在存储根下解析，返回 readOnly=false；
//   - 空路径、"."、"a/../b" 等经 Clean 后的落点按清洗结果判断，
//     防止借 ".." 从只读库逃回存储根或越出库根；
//   - 解析始终委托给 pathsafe.Resolve（防穿越唯一守门人），本函数不重复实现前缀校验。
func (l *Layout) Resolve(rel string) (abs string, readOnly bool, err error) {
	// 拒绝绝对路径形式的 rel：与 pathsafe.Resolve 的对外约定保持一致
	if filepath.IsAbs(rel) {
		return "", false, fmt.Errorf("路径 %q 必须是相对路径", rel)
	}

	// 先 Clean 消除 "."、".." 等成分，保证挂载名判定与最终落点一致
	cleaned := filepath.Clean(rel)

	// 根目录（空串、"."、"a/.." 等）直接解析到存储根，可写
	if cleaned == "." {
		abs, err := pathsafe.Resolve(l.Storage, "")
		return abs, false, err
	}

	// 取第一段作为潜在的挂载名，剩余部分作为库内相对路径
	first, rest := cleaned, ""
	if i := strings.IndexByte(cleaned, filepath.Separator); i >= 0 {
		first, rest = cleaned[:i], cleaned[i+1:]
	}

	// 只读库名采用大小写不敏感匹配：配置层保证库名在忽略大小写时唯一，
	// 与 macOS 默认 APFS 的大小写不敏感行为一致
	for _, lib := range l.Libraries {
		if strings.EqualFold(first, lib.Name) {
			abs, err := pathsafe.Resolve(lib.Path, rest)
			return abs, true, err
		}
	}

	// 未命中任何只读库：按存储根解析（可写）
	abs, err = pathsafe.Resolve(l.Storage, cleaned)
	return abs, false, err
}
