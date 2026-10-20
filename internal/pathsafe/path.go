// Package pathsafe 提供文件路径安全的核心能力：
// 路径安全解析（防穿越）与回收站目录约定。
//
// 本包从 internal/files/path.go 原样下沉而来（任务 10）：internal/files 因目录浏览
// 需要引用 internal/media 的类型，而媒体流 handler 又需要复用路径守门人，
// 若 media 直接 import files 将构成 import 环。下沉到本叶子包后，
// files 与 media 可各自依赖 pathsafe，守门逻辑仍保持唯一实现（唯一守门人不变）。
package pathsafe

import (
	"fmt"
	"path/filepath"
	"strings"
)

// TrashDirName 是回收站目录的约定名称，固定位于存储根目录下。
const TrashDirName = ".trash"

// Resolve 将用户提供的相对路径 rel 安全解析为 root 下的绝对路径。
// 规则：
//   - root 会被转为绝对路径；rel 为空时返回 root 本身；
//   - rel 必须是相对路径（拒绝 "/etc/passwd" 这类绝对路径）；
//   - 先对 rel 做 Clean 消除 "."、".." 等成分，再拼接到 root 下；
//   - 拼接结果必须仍在 root 内（等于 root 或以 root+分隔符为前缀），
//     否则视为路径穿越，返回 error。
//
// 本函数是所有文件接口（浏览/下载/上传/媒体流）防路径穿越的唯一守门人。
func Resolve(root, rel string) (string, error) {
	// 统一根目录基准：转为绝对路径，保证前缀比较的基准一致
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("解析根目录 %q: %w", root, err)
	}

	// 拒绝绝对路径形式的 rel，杜绝 "/etc/passwd" 被拼进 root 的情况
	if filepath.IsAbs(rel) {
		return "", fmt.Errorf("路径 %q 必须是相对路径", rel)
	}

	// Clean 消除 "."、".." 等成分后拼接到根目录下
	// （"../x" 会在拼接后跳出 root，由下一步校验拦截）
	full := filepath.Join(absRoot, filepath.Clean(rel))

	// 结果必须等于根目录，或位于根目录之下；
	// 用 root+分隔符做前缀比较，避免 "root-evil" 误判为 root 的子路径
	if full != absRoot && !strings.HasPrefix(full, absRoot+string(filepath.Separator)) {
		return "", fmt.Errorf("路径 %q 越出根目录 %q", rel, absRoot)
	}

	return full, nil
}

// IsUnderTrash 判断相对路径 rel 是否位于回收站目录内：
// 输入会先做 filepath.Clean（消除 "."、".." 等成分），
// 再与 ".trash" 做【大小写不敏感】比较：等于 ".trash" 本身（任意大小写写法，
// 如 ".TRASH"、".Trash"），或以 ".trash/" 开头（同样任意大小写）时返回 true。
// 采用 strings.EqualFold 做 fail-closed 处理：macOS 默认 APFS 文件系统大小写不敏感，
// ".TRASH" 与 ".trash" 会打开同一个真实目录，若按字节精确比较将被浏览接口绕过隔离；
// 统一按不敏感比较跨平台行为一致（代价是 Linux 上用户自建 ".TRASH" 目录在 Web 界面不可见，可接受）。
// 例如 "a/../.trash" 经 Clean 后即 ".trash"，同样返回 true，
// 以防调用方拿未经清洗的原始用户输入先判回收站、再喂 Resolve 造成绕过。
// 注意 ".trashx" 必须返回 false：EqualFold 只对完整名 ".trash" 或前缀 ".trash/" 生效。
func IsUnderTrash(rel string) bool {
	// 先清洗再判前缀，保证与 Resolve 的拼接结果一致，杜绝 "a/../.trash" 绕过
	cleaned := filepath.Clean(rel)
	n := len(TrashDirName)
	// 长度不足 ".trash" 不可能命中（".trash" 本身或其子路径长度都 >= n）
	if len(cleaned) < n {
		return false
	}
	// 前 n 个字节与 ".trash" 大小写不敏感比较，不等则直接排除
	if !strings.EqualFold(cleaned[:n], TrashDirName) {
		return false
	}
	// 长度恰好相等即为回收站目录本身；
	// 否则第 n 个字节必须是路径分隔符才算是回收站内部，
	// 保证 ".trashx" 这类仅前缀相似的名字不被误判
	return len(cleaned) == n || cleaned[n] == '/'
}

// IsTrashRoot 判断相对路径 rel 经 Clean 后是否恰好是回收站目录【本身】
// （大小写不敏感，".TRASH" 等写法同样命中）。
// 与 IsUnderTrash 的区别：IsUnderTrash 对 ".trash/xxx" 子路径也返回 true，
// 本函数只对回收站根自身返回 true——控制者裁决规定回收站根不可作为
// Move/Rename/Trash 的操作对象（handler 映射 400），而 ".trash/xxx" 的
// 移动（恢复场景）保持合法，两者必须区分开。
func IsTrashRoot(rel string) bool {
	// 先 Clean 消除 "."、".." 等成分（"a/../.trash" 即回收站根），
	// 再与 ".trash" 做大小写不敏感比较，与 IsUnderTrash 的 fail-closed 语义一致
	return strings.EqualFold(filepath.Clean(rel), TrashDirName)
}
