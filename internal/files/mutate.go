// 文件变更操作：创建目录、重命名、批量移动（含冲突自动后缀）。
// 所有相对路径均先经布局/防穿越解析，之后才触碰文件系统。
// 只读库仅限制上传，库内文件的改名、移动、删除与其他目录一致；
// 唯一例外是库的挂载根本身（见 roots.Layout.IsMountRoot）。

package files

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	"music-online-service/internal/fsmove"
	"music-online-service/internal/roots"
)

// ErrAlreadyExists 表示目标路径已存在（创建/移动冲突），handler 据此映射 409。
var ErrAlreadyExists = errors.New("目标已存在")

// MoveResult 是批量移动中单个源路径的处置结果，JSON 字段名与 API 契约锁定：
// 成功时 {"src","ok","finalPath"}，失败时 {"src","ok","error"}（omitempty 省略空字段）。
type MoveResult struct {
	Src       string `json:"src"`
	Ok        bool   `json:"ok"`
	FinalPath string `json:"finalPath,omitempty"`
	Error     string `json:"error,omitempty"`
}

// PathSyncer 由装配方注入，用于在文件路径变化后同步外部引用（歌单/收藏）。
// 本包只传入被操作的确切相对路径（不区分文件与目录），
// 实现方需自行按「路径本身 + 子路径前缀」处理目录级联。
type PathSyncer interface {
	// PathsRemoved 在 srcs 成功移出存储区后调用（例如移入回收站）。
	PathsRemoved(paths []string) error
	// PathRelocated 在 oldPath 成功移动到 newPath 后调用。
	PathRelocated(oldPath, newPath string) error
}

// Mutator 持有存储根与可选的文件树布局，提供文件变更操作；自身无可变状态，可并发使用。
type Mutator struct {
	root    string             // 存储根绝对/相对路径（未注入 layout 时的回退解析根）
	layout  *roots.Layout      // 非空时按虚拟路径解析，支持只读库内的写操作
	sync    PathSyncer         // 可选的外部引用同步器，nil 时不同步
	changed func()             // 可选的"文件内容已变化"通知（用于让音乐库缓存失效），nil 时忽略
}

// NewMutator 创建以 root 为存储根的变更器（不挂载只读库，供测试与单根部署使用）。
func NewMutator(root string) *Mutator {
	return &Mutator{root: root}
}

// NewMutatorWithLayout 创建按文件树布局解析的变更器：
// 存储根与只读库都可作为写操作源/目标（只读库仅限制上传）。
func NewMutatorWithLayout(layout *roots.Layout) *Mutator {
	return &Mutator{root: layout.Storage, layout: layout}
}

// resolve 把虚拟相对路径解析为物理绝对路径；注入布局时支持只读库前缀。
func (m *Mutator) resolve(rel string) (string, error) {
	if m.layout != nil {
		abs, _, err := m.layout.Resolve(rel)
		return abs, err
	}
	return Resolve(m.root, rel)
}

// isMountRoot 判断路径是否为只读库的挂载根（只有注入布局时才可能存在）。
func (m *Mutator) isMountRoot(rel string) bool {
	return m.layout != nil && m.layout.IsMountRoot(rel)
}

// SetPathSyncer 注入外部引用同步器（歌单/收藏的路径维护）。
// 未调用时不同步，行为与之前完全一致。
func (m *Mutator) SetPathSyncer(s PathSyncer) {
	m.sync = s
}

// SetChangeNotifier 注入"文件内容已变化"通知（如让音乐库缓存立即失效）。
// 只在装配期调用一次；未调用时行为与之前完全一致。
func (m *Mutator) SetChangeNotifier(fn func()) {
	m.changed = fn
}

// notifyChanged 通知外部缓存文件内容已变化。
// 失败与否不影响文件操作本身：通知方只做缓存失效这类幂等动作。
func (m *Mutator) notifyChanged() {
	if m.changed == nil {
		return
	}
	m.changed()
}

// notifyRelocated 通知外部引用跟随路径变化。
// 同步失败只打印警告，不回滚文件操作：文件已落盘，回滚会让磁盘与接口响应不一致。
func (m *Mutator) notifyRelocated(oldPath, newPath string) {
	if m.sync == nil {
		return
	}
	if err := m.sync.PathRelocated(oldPath, newPath); err != nil {
		fmt.Fprintf(os.Stderr, "同步歌单/收藏路径失败（%s → %s）: %v\n", oldPath, newPath, err)
	}
}

// notifyRemoved 通知外部引用清理已移出存储区的路径；同一次批量操作只调用一次。
func (m *Mutator) notifyRemoved(paths []string) {
	if m.sync == nil || len(paths) == 0 {
		return
	}
	if err := m.sync.PathsRemoved(paths); err != nil {
		fmt.Fprintf(os.Stderr, "清理歌单/收藏引用失败: %v\n", err)
	}
}

// Mkdir 在 rel 处创建目录（含多级父目录，语义同 os.MkdirAll）。
//   - rel 非法（绝对路径/越出根目录）→ 包裹 ErrInvalidPath，handler 映射 400；
//   - rel 已存在（无论目录还是文件）→ 包裹 ErrAlreadyExists，handler 映射 409。
func (m *Mutator) Mkdir(rel string) error {
	abs, err := m.resolve(rel)
	if err != nil {
		return fmt.Errorf("创建目录 %q: %w（%v）", rel, ErrInvalidPath, err)
	}
	// 先查存在性：os.MkdirAll 对已存在目录会静默成功，无法区分冲突，
	// 而接口契约要求"已存在"必须显式报错（handler 转 409）
	if _, err := os.Lstat(abs); err == nil {
		return fmt.Errorf("创建目录 %q: %w", rel, ErrAlreadyExists)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("检查目录 %q: %w", rel, err)
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return fmt.Errorf("创建目录 %q: %w", rel, err)
	}
	return nil
}

// Rename 将 rel 重命名为 newName，返回新的相对路径（原父目录 + 新名）。
// newName 必须是纯文件名：含路径分隔符（"/"、"\\") 即拒绝（重命名不允许跨目录移动），
// 清洗后为 ".."、"." 的目录引用名同样拒绝——均包裹 ErrInvalidPath，handler 映射 400。
// 源不存在 → 包裹 fs.ErrNotExist，handler 映射 404。
// 新名撞已有目标 → 包裹 ErrAlreadyExists，handler 映射 409（控制者裁决：重命名是
// 显式命名行为，冲突必须明示；不走 os.Rename 的 POSIX 静默覆盖语义——静默覆盖
// 等于系统提供真删除能力，违反设计反目标；与 move 的批量冲突后缀策略不同）。
func (m *Mutator) Rename(rel, newName string) (string, error) {
	// 分隔符检查必须先于 Base：一旦先取 Base，"sub/x.txt" 会被剥成 "x.txt" 而被放行
	if strings.ContainsAny(newName, `/\`) {
		return "", fmt.Errorf("新名称 %q: %w", newName, ErrInvalidPath)
	}
	// 只取 Base 并拒绝目录引用名（"." 由 Base(空串) 产生，一并拒绝）
	base := filepath.Base(newName)
	if base == ".." || base == "." {
		return "", fmt.Errorf("新名称 %q: %w", newName, ErrInvalidPath)
	}

	// 控制者裁决：回收站目录本身不可作为重命名对象——否则可把回收站整体
	// 改名挪走，回收站隔离即告失守；包裹 ErrInvalidPath，handler 映射 400
	if IsTrashRoot(rel) {
		return "", fmt.Errorf("重命名源 %q: %w", rel, ErrInvalidPath)
	}

	// 只读库的挂载根同样不可改名：它是虚拟顶层目录的入口，
	// 改名等于把整库从虚拟路径空间摘除（库内普通文件不受此限）
	if m.isMountRoot(rel) {
		return "", fmt.Errorf("重命名源 %q: %w", rel, ErrInvalidPath)
	}

	abs, err := m.resolve(rel)
	if err != nil {
		return "", fmt.Errorf("重命名 %q: %w（%v）", rel, ErrInvalidPath, err)
	}

	// 新相对路径 = 原父目录 + 新名；再过一次解析兜底校验落点仍在允许范围内。
	// 虚拟路径统一使用 "/" 分隔符（与 API 契约一致），故此处用 path 包而非 filepath
	newRel := virtualJoin(virtualDir(rel), base)
	absNew, err := m.resolve(newRel)
	if err != nil {
		return "", fmt.Errorf("重命名 %q → %q: %w（%v）", rel, newRel, ErrInvalidPath, err)
	}
	// 撞已有目标 → 显式冲突（409）：用 Lstat（不跟随符号链接）判定，不能用 os.Stat
	// ——若落点是符号链接，Stat 会沿链接读到指向目标，目标缺失时误判"空闲"，
	// 而 os.Rename 落位替换的是链接本身，占用判定必须与 rename 的实际语义一致。
	if _, err := os.Lstat(absNew); err == nil {
		return "", fmt.Errorf("重命名 %q → %q: %w", rel, newRel, ErrAlreadyExists)
	} else if !errors.Is(err, fs.ErrNotExist) {
		// 非"不存在"类错误（如权限问题）按存储错误包装返回，handler 映射 500
		return "", fmt.Errorf("检查重命名目标 %q: %w", newRel, err)
	}
	if err := os.Rename(abs, absNew); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", fmt.Errorf("重命名 %q: 源不存在", rel)
		}
		return "", fmt.Errorf("重命名 %q → %q: %w", rel, newName, err)
	}
	// 文件已落位：同步歌单/收藏中的路径引用（失败仅告警）
	m.notifyRelocated(rel, newRel)
	// 外置引用同步后，再通知音乐库等缓存失效（改名会改变扫描结果中的路径）
	m.notifyChanged()
	return newRel, nil
}

// Move 将 srcs 逐一移动到 destDir 目录下，返回与 srcs 等长的逐条结果：
// 单项失败（如源不存在）不影响其他项，也不中断整批操作。
// 注意：destDir 位于回收站的拦截由 handler 层负责（IsUnderTrash 前置 403），
// 本方法不重复该检查；而 src 位于回收站内是合法的恢复场景，直接放行。
func (m *Mutator) Move(srcs []string, destDir string) []MoveResult {
	// 预分配并保证空入参也返回 []（JSON 数组）而非 null
	results := make([]MoveResult, 0, len(srcs))
	// 是否至少成功移动一项：批量结束后统一通知缓存失效
	changed := false
	for _, src := range srcs {
		finalRel, err := m.moveOne(src, destDir)
		if err != nil {
			// 失败项仅记录中文错误信息，继续处理后续项
			results = append(results, MoveResult{Src: src, Ok: false, Error: err.Error()})
			continue
		}
		results = append(results, MoveResult{Src: src, Ok: true, FinalPath: finalRel})
		// 落位成功后同步歌单/收藏引用（批量冲突时的实际落位路径已由 finalRel 给出）
		m.notifyRelocated(src, finalRel)
		changed = true
	}
	// 一次批量操作只需让缓存失效一次：无论移动了几项，扫描结果都需重新生成
	if changed {
		m.notifyChanged()
	}
	return results
}

// moveOne 移动单个 src 到 destDir 目录下，返回落位后的相对路径。
// 目标同名时经 nextFreePath 自动追加 " (n)" 后缀，绝不覆盖已有文件。
// 供 Mutator.Move 与任务 7 的回收站移入复用。
func (m *Mutator) moveOne(src, destDir string) (string, error) {
	// 控制者裁决：回收站目录本身不可作为移动对象——src 经 Clean 后恰为 ".trash"
	// 时拒绝（包裹 ErrInvalidPath，handler 映射 400），否则可把回收站整体挪走；
	// ".trash/xxx" 的移动是恢复场景，不命中本判定，保持合法
	if IsTrashRoot(src) {
		return "", fmt.Errorf("源路径 %q: %w", src, ErrInvalidPath)
	}
	// 只读库的挂载根不可移动：它是虚拟顶层目录的入口，
	// 移走等于把整库从虚拟路径空间摘除（库内普通文件不受此限）
	if m.isMountRoot(src) {
		return "", fmt.Errorf("源路径 %q: %w", src, ErrInvalidPath)
	}

	// 目标目录：先经守门人解析防穿越，再确认存在且确为目录
	absDest, err := m.resolve(destDir)
	if err != nil {
		return "", fmt.Errorf("目标目录 %q: %w（%v）", destDir, ErrInvalidPath, err)
	}
	if info, err := os.Stat(absDest); err != nil {
		return "", fmt.Errorf("目标目录 %q 不存在", destDir)
	} else if !info.IsDir() {
		return "", fmt.Errorf("目标 %q 不是目录", destDir)
	}

	// 源路径：同样经守门人解析防穿越
	absSrc, err := m.resolve(src)
	if err != nil {
		return "", fmt.Errorf("源路径 %q: %w（%v）", src, ErrInvalidPath, err)
	}

	// 落位名与源同名；已存在则由 nextFreePath 生成 "名 (n).扩展" 空闲路径，杜绝覆盖
	target := nextFreePath(filepath.Join(absDest, filepath.Base(absSrc)))

	// 移动统一走 fsmove：同盘直接 rename；跨盘（如只读库在外接盘）自动退化为
	// 「复制到临时名 → 结构比对 → 落位 → 删除源」，任一环节失败都保留源文件。
	// 此处不传 verify：通用移动只保证内容逐字节复制，去重场景的哈希校验由其调用方提供
	if err := fsmove.Move(absSrc, target, nil); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", fmt.Errorf("源 %q 不存在", src)
		}
		return "", fmt.Errorf("移动 %q 失败: %w", src, err)
	}

	// 落位路径用虚拟路径拼接得出：跨库移动时 target 的物理位置无法反推虚拟路径，
	// 只能由「目标虚拟目录 + 实际落位文件名」组成
	finalRel := virtualJoin(destDir, filepath.Base(target))
	return finalRel, nil
}

// virtualJoin 拼接虚拟相对路径，统一使用 "/" 分隔符（API 契约约定）。
// 与 filepath.Join 的区别：不受操作系统分隔符影响，Windows 下也不会产出反斜杠。
func virtualJoin(dir, name string) string {
	cleaned := path.Clean(dir)
	if cleaned == "." || cleaned == "" {
		return name
	}
	return path.Join(cleaned, name)
}

// virtualDir 返回虚拟相对路径的父目录，统一使用 "/" 分隔符；
// 顶层文件（无父目录）返回 ""，便于 virtualJoin 直接返回新名。
func virtualDir(rel string) string {
	dir := path.Dir(path.Clean(rel))
	if dir == "." {
		return ""
	}
	return dir
}

// nextFreePath 返回 target 的首个空闲路径：target 不存在时原样返回；
// 已存在时按 "主名 (n).扩展"（n 从 1 起）递增探测，直到找到不存在的落点。
// 用 Lstat（不跟随符号链接）判定占用：rename 落位时替换的是链接本身而非其指向目标，
// 占用判定应与 rename 的实际语义一致。供 moveOne 与任务 7 的回收站移入复用。
func nextFreePath(target string) string {
	// 不存在即直接可用（含符号链接指向目标缺失等情况，rename 落点本身空闲）
	if _, err := os.Lstat(target); err != nil {
		return target
	}
	dir := filepath.Dir(target)
	base := filepath.Base(target)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	// 形如 ".mp3" 的纯扩展名文件（Ext 会把整个文件名当作扩展名）：
	// 整体视作主名，避免生成 " (1).mp3" 这类空主名
	if stem == "" {
		stem, ext = base, ""
	}
	for n := 1; ; n++ {
		cand := filepath.Join(dir, fmt.Sprintf("%s (%d)%s", stem, n, ext))
		// 任何 Lstat 错误都视为空闲（含极端权限问题）：错误留待 rename 兜底暴露，
		// 避免在循环里因持续非 NotExist 错误而空转
		if _, err := os.Lstat(cand); err != nil {
			return cand
		}
	}
}
