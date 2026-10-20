// Package files 提供用户文件存储的核心能力：
// 路径安全解析（防穿越）与回收站目录约定。
package files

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
// 再与 ".trash" 比较：等于 ".trash" 本身，或以 ".trash/" 开头时返回 true。
// 例如 "a/../.trash" 经 Clean 后即 ".trash"，同样返回 true，
// 以防调用方拿未经清洗的原始用户输入先判回收站、再喂 Resolve 造成绕过。
func IsUnderTrash(rel string) bool {
	// 先清洗再判前缀，保证与 Resolve 的拼接结果一致，杜绝 "a/../.trash" 绕过
	cleaned := filepath.Clean(rel)
	return cleaned == TrashDirName || strings.HasPrefix(cleaned, TrashDirName+"/")
}
