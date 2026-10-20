package files

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"music-online-service/internal/media"
)

// 错误哨兵：调用方（handler 层）据此把不同失败类别映射为不同的 HTTP 状态码。
var (
	// ErrInvalidPath 表示 rel 非法（绝对路径或越出根目录的穿越路径），handler 应返回 400。
	ErrInvalidPath = errors.New("路径非法")
	// ErrTrashPath 表示 rel 命中回收站目录，回收站不可通过浏览接口访问，handler 应返回 404。
	ErrTrashPath = errors.New("回收站目录不可浏览")
)

// TagLookup 根据文件的绝对路径查找其媒体标签信息。
// 由媒体包（任务 11 的 CachedTagger.Lookup）提供真身，测试可用桩函数替代；
// 返回 nil 表示该文件没有可用的标签信息。
type TagLookup func(absPath string) *media.MediaInfo

// Entry 是目录浏览接口返回的单个条目，字段名与 JSON 形态由 API 契约锁定：
// {"name","isDir","size","modTime","media"}，modTime 经 time.Time 序列化为 RFC3339。
type Entry struct {
	Name    string           `json:"name"`    // 条目名称（不含路径成分）
	IsDir   bool             `json:"isDir"`   // 是否为目录
	Size    int64            `json:"size"`    // 字节数（目录为文件系统原始值，前端不展示）
	ModTime time.Time        `json:"modTime"` // 修改时间，JSON 序列化为 RFC3339
	Media   *media.MediaInfo `json:"media"`   // 媒体标签；无标签信息时为 nil（JSON null）
}

// List 列出 root 下相对路径 rel 目录的内容。规则：
//   - rel 命中回收站（含经 Clean 后落点在回收站内的写法）→ 包裹 ErrTrashPath 返回；
//   - rel 非法（绝对路径/越出根目录）→ 包裹 ErrInvalidPath 返回；
//   - 根目录（rel 清洗后为 "."）列表隐藏约定回收站目录 ".trash"；
//   - 排序：目录在前，其余按名称字节序升序；
//   - 仅对文件调用 lookup 挂接媒体标签（目录无标签），lookup 为 nil 时 media 恒为 nil。
func List(root, rel string, lookup TagLookup) ([]Entry, error) {
	// 回收站整体不暴露给浏览接口；IsUnderTrash 内部先 Clean，防 "a/../.trash" 绕过
	if IsUnderTrash(rel) {
		return nil, fmt.Errorf("浏览 %q: %w", rel, ErrTrashPath)
	}

	// 经唯一守门人 Resolve 做防穿越解析（拒绝绝对路径与越出根目录的 rel）
	abs, err := Resolve(root, rel)
	if err != nil {
		return nil, fmt.Errorf("浏览 %q: %w（%v）", rel, ErrInvalidPath, err)
	}

	dirents, err := os.ReadDir(abs)
	if err != nil {
		// 保留底层错误链（含 fs.ErrNotExist），供 handler 区分"目录不存在"等类别
		return nil, fmt.Errorf("读取目录 %q: %w", rel, err)
	}

	// 预分配并保证空目录也返回 []（JSON 数组）而非 null
	entries := make([]Entry, 0, len(dirents))
	// 根目录判定：空串、"." 及 "./" 等写法经 Clean 后均为 "."；此时隐藏回收站
	atRoot := filepath.Clean(rel) == "."
	for _, d := range dirents {
		// 隐藏判定用大小写不敏感比较（strings.EqualFold），与 IsUnderTrash 的
		// fail-closed 语义一致：macOS 默认 APFS 大小写不敏感，".TRASH" 与 ".trash"
		// 是同一真实目录，按字节精确比较会让回收站内容从正常浏览接口泄露
		if atRoot && strings.EqualFold(d.Name(), TrashDirName) {
			continue
		}

		info, err := d.Info()
		if err != nil {
			// 目录项在读取间隙被删除等罕见竞态：整次列表报错，交由调用方处理
			return nil, fmt.Errorf("读取目录项 %q: %w", d.Name(), err)
		}

		entry := Entry{
			Name:    d.Name(),
			IsDir:   d.IsDir(),
			Size:    info.Size(),
			ModTime: info.ModTime(),
		}
		// 仅文件需要媒体标签（目录无标签），media 保持 nil
		if !d.IsDir() && lookup != nil {
			entry.Media = lookup(filepath.Join(abs, d.Name()))
		}
		entries = append(entries, entry)
	}

	// 排序：目录在前，其余按名称字节序升序（Go 字符串比较即字节序）
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		return entries[i].Name < entries[j].Name
	})

	return entries, nil
}
