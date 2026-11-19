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
	"music-online-service/internal/roots"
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
// {"name","isDir","size","modTime","media","readOnly","mount"}，modTime 经 time.Time 序列化为 RFC3339。
type Entry struct {
	Name     string           `json:"name"`           // 条目名称（不含路径成分）
	IsDir    bool             `json:"isDir"`          // 是否为目录
	Size     int64            `json:"size"`           // 字节数（目录为文件系统原始值，前端不展示）
	ModTime  time.Time        `json:"modTime"`        // 修改时间，JSON 序列化为 RFC3339
	Media    *media.MediaInfo `json:"media"`          // 媒体标签；无标签信息时为 nil（JSON null）
	ReadOnly bool             `json:"readOnly"`       // 是否来自只读库（信息性标记：库内文件可修改，但不能上传）
	Mount    bool             `json:"mount,omitempty"` // 是否为只读库的挂载根：挂载根不可改名/移动/删除
}

// List 列出布局 layout 下虚拟相对路径 rel 目录的内容，并返回该目录是否位于只读库内。
// 规则：
//   - rel 命中回收站（含经 Clean 后落点在回收站内的写法）→ 包裹 ErrTrashPath 返回；
//   - rel 非法（绝对路径/越出根目录）→ 包裹 ErrInvalidPath 返回；
//   - 存储根列表隐藏约定回收站目录 ".trash"，并追加每个只读库的虚拟顶层目录条目
//     （readOnly=true）；库内目录的条目同样标记 readOnly=true；
//   - 排序：目录在前，其余按名称字节序升序；
//   - 仅对文件调用 lookup 挂接媒体标签（目录无标签），lookup 为 nil 时 media 恒为 nil。
func List(layout *roots.Layout, rel string, lookup TagLookup) ([]Entry, bool, error) {
	// 回收站整体不暴露给浏览接口；IsUnderTrash 内部先 Clean，防 "a/../.trash" 绕过
	if IsUnderTrash(rel) {
		return nil, false, fmt.Errorf("浏览 %q: %w", rel, ErrTrashPath)
	}

	// 经布局解析虚拟路径：第一段命中只读库名时解析到库根并标记只读
	abs, readOnly, err := layout.Resolve(rel)
	if err != nil {
		return nil, false, fmt.Errorf("浏览 %q: %w（%v）", rel, ErrInvalidPath, err)
	}

	// 存储根判定：空串、"." 及 "./" 等写法经 Clean 后均为 "."；仅此层隐藏回收站并挂载只读库
	atRoot := filepath.Clean(rel) == "."
	entries, err := readDir(abs, rel, lookup, readOnly, atRoot, nil)
	if err != nil {
		return nil, false, err
	}

	if atRoot {
		// 挂载名冲突兜底：配置层已禁止与存储顶层条目重名，
		// 但存储目录可能在运行期被外部改动；一律以只读库虚拟目录为准，避免同名双条目
		mountNames := make(map[string]bool, len(layout.Libraries))
		for _, lib := range layout.Libraries {
			mountNames[strings.ToLower(lib.Name)] = true
		}
		filtered := entries[:0]
		for _, e := range entries {
			if mountNames[strings.ToLower(e.Name)] {
				continue
			}
			filtered = append(filtered, e)
		}
		entries = filtered

		// 追加只读库的虚拟顶层目录条目（物理根缺失时仍展示，进入后按 404 处理）
		for _, lib := range layout.Libraries {
			entries = append(entries, mountEntry(lib))
		}
	}

	sortEntries(entries)
	return entries, readOnly, nil
}

// ListDir 列出单个物理根 root 下相对路径 rel 目录的内容（不涉及只读库挂载）。
// 供回收站浏览复用：错误分类与 List 一致，根层同样隐藏 ".trash" 目录，
// 返回的条目 readOnly 恒为 false。
func ListDir(root, rel string, lookup TagLookup) ([]Entry, error) {
	// 回收站嵌套（如 ?path=.trash）与穿越路径按既有约定拒绝
	if IsUnderTrash(rel) {
		return nil, fmt.Errorf("浏览 %q: %w", rel, ErrTrashPath)
	}

	abs, err := Resolve(root, rel)
	if err != nil {
		return nil, fmt.Errorf("浏览 %q: %w（%v）", rel, ErrInvalidPath, err)
	}

	// 回收站自身的根层同样隐藏名为 ".trash" 的子目录（沿用历史行为）
	hideTrash := filepath.Clean(rel) == "."
	entries, err := readDir(abs, rel, lookup, false, hideTrash, nil)
	if err != nil {
		return nil, err
	}
	sortEntries(entries)
	return entries, nil
}

// readDir 读取绝对路径 abs 目录下的条目：
//   - hideTrash 为 true 时跳过名字为 ".trash" 的条目（大小写不敏感；
//     macOS 默认 APFS 大小写不敏感，".TRASH" 与 ".trash" 是同一真实目录，
//     按字节精确比较会让回收站内容从正常浏览接口泄露）；
//   - hideNames 中的名称（小写）同样跳过（用于根层让位于只读库虚拟目录）；
//   - 条目 readOnly 统一继承当前目录的 readOnly 标记；
//   - 仅普通文件调用 lookup 挂接媒体标签。
func readDir(abs, rel string, lookup TagLookup, readOnly, hideTrash bool, hideNames map[string]bool) ([]Entry, error) {
	dirents, err := os.ReadDir(abs)
	if err != nil {
		// 保留底层错误链（含 fs.ErrNotExist），供 handler 区分"目录不存在"等类别
		return nil, fmt.Errorf("读取目录 %q: %w", rel, err)
	}

	// 预分配并保证空目录也返回 []（JSON 数组）而非 null
	entries := make([]Entry, 0, len(dirents))
	for _, d := range dirents {
		// 根层隐藏回收站；hideNames 用于避免与只读库挂载名重复
		if hideTrash && strings.EqualFold(d.Name(), TrashDirName) {
			continue
		}
		if hideNames[strings.ToLower(d.Name())] {
			continue
		}

		info, err := d.Info()
		if err != nil {
			// 目录项在读取间隙被删除等罕见竞态：整次列表报错，交由调用方处理
			return nil, fmt.Errorf("读取目录项 %q: %w", d.Name(), err)
		}

		entry := Entry{
			Name:     d.Name(),
			IsDir:    d.IsDir(),
			Size:     info.Size(),
			ModTime:  info.ModTime(),
			ReadOnly: readOnly,
		}
		// 仅文件需要媒体标签（目录无标签），media 保持 nil
		if !d.IsDir() && lookup != nil {
			entry.Media = lookup(filepath.Join(abs, d.Name()))
		}
		entries = append(entries, entry)
	}

	return entries, nil
}

// mountEntry 构造只读库的虚拟顶层目录条目。
// 物理根存在时取其修改时间用于展示；不存在（外接盘未挂载等）时保持零值，仍展示条目。
// Mount=true 提示前端：该条目只是挂载入口，不能作为改名/移动/删除的对象。
func mountEntry(lib roots.Library) Entry {
	entry := Entry{Name: lib.Name, IsDir: true, ReadOnly: true, Mount: true}
	if info, err := os.Stat(lib.Path); err == nil {
		entry.Size = info.Size()
		entry.ModTime = info.ModTime()
	}
	return entry
}

// sortEntries 排序：目录在前，其余按名称字节序升序（Go 字符串比较即字节序）。
func sortEntries(entries []Entry) {
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		return entries[i].Name < entries[j].Name
	})
}
