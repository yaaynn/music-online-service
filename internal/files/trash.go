// 回收站操作：批量移入回收站（保留完整子路径）。
// 回收站是软删除约定：移入即"删除"，移出（恢复）复用任务 6 的 Move；
// 本包不提供真删除能力。落位与冲突规则与 move 完全一致。

package files

import (
	"fmt"
	"os"
	"path/filepath"
)

// Trash 将 srcs 逐一移入回收站，返回与 srcs 等长的逐条结果：
// 落位规则是保留 src 相对根目录的完整子路径——"music/a.mp3" 落到
// ".trash/music/a.mp3"，恢复时按原路径移回即可还原目录结构。
// 单项失败（如源不存在）不影响其他项，也不中断整批操作。
//   - src 已位于回收站内（含回收站目录本身，大小写不敏感、Clean 后判定）→
//     ok:false + "禁止移入回收站"：回收站不可再嵌套移入，杜绝套娃与自我吞并；
//   - 目标同名冲突经 moveOne 内的 nextFreePath 自动追加 " (n)" 后缀，绝不覆盖——
//     回收站若覆盖已有存档，等于变相提供真删除能力，违反设计反目标；
//   - handler 层会前置拦截（回收站根 400 / 回收站内 403 / 穿越 400），
//     此处的逐条判定是库级兜底，供不经 HTTP 的直接调用方使用。
func (m *Mutator) Trash(srcs []string) []MoveResult {
	// 预分配并保证空入参也返回 []（JSON 数组）而非 null
	results := make([]MoveResult, 0, len(srcs))
	// 成功移入回收站的源路径：批量结束后一次性通知外部引用清理
	removed := make([]string, 0, len(srcs))
	for _, src := range srcs {
		// 回收站内的条目（含回收站根自身）禁止移入回收站：
		// IsUnderTrash 先 Clean 再大小写不敏感比较，"a/../.trash"、".TRASH/x" 等写法同样命中
		if IsUnderTrash(src) {
			results = append(results, MoveResult{Src: src, Ok: false, Error: "禁止移入回收站"})
			continue
		}

		// 目标目录 = ".trash/<src 父目录>"：保留完整子路径。
		// src 已过 IsUnderTrash 检查，必不在回收站内；Clean 消除 "."/".." 成分后
		// 再取父目录，防未经清洗的原始输入参与拼接；src 位于根目录时父目录为 "."，
		// Join 后即 ".trash" 本身（回收站根），正是所需落点。
		destDir := filepath.Join(TrashDirName, filepath.Dir(filepath.Clean(src)))

		// 先经守门人 Resolve 解析目标目录绝对路径（防穿越），再确保其存在：
		// moveOne 要求目标目录已存在且确为目录，故回收站内的父目录需提前建好
		absDest, err := Resolve(m.root, destDir)
		if err != nil {
			// 包装形式与 moveOne 对非法目标目录的包装保持一致，仅转成字符串逐条返回
			err = fmt.Errorf("目标目录 %q: %w（%v）", destDir, ErrInvalidPath, err)
			results = append(results, MoveResult{Src: src, Ok: false, Error: err.Error()})
			continue
		}
		if err := os.MkdirAll(absDest, 0o755); err != nil {
			results = append(results, MoveResult{Src: src, Ok: false, Error: fmt.Sprintf("创建回收站目录 %q 失败", destDir)})
			continue
		}

		// 复用 moveOne：防穿越解析 + nextFreePath 冲突后缀 + Rename 落位 + 反推相对路径
		finalRel, err := m.moveOne(src, destDir)
		if err != nil {
			// 失败项仅记录中文错误信息，继续处理后续项
			results = append(results, MoveResult{Src: src, Ok: false, Error: err.Error()})
			continue
		}
		results = append(results, MoveResult{Src: src, Ok: true, FinalPath: finalRel})
		removed = append(removed, src)
	}
	// 文件已移入回收站：清理歌单/收藏中指向这些路径的引用（失败仅告警）
	m.notifyRemoved(removed)
	// 有文件真正离开存储区时，音乐库扫描结果随之变化，通知缓存失效
	if len(removed) > 0 {
		m.notifyChanged()
	}
	return results
}
