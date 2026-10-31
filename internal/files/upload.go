// 分片上传管理器：init 建任务（分片目录 + meta.json 快照），chunk 流式落盘，
// complete 校验分片齐全后按序拼装、经临时名 rename 原子落位到存储根。
// 分片缓存与最终落位分离：分片写 <cacheDir>/uploads/<id>/，
// 最终文件经守门人 Resolve 落在存储根 <root>/<path>/<filename>。

package files

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// errMissingChunk 表示 complete 时分片不齐的哨兵：
// handler 据此映射 400，并把包裹出的中文消息（含缺失块号）原样透传给客户端。
var errMissingChunk = errors.New("缺少分片")

// uploadMeta 是 init 阶段写入 <dir>/<id>/meta.json 的请求快照，
// 供 complete 读回 path/filename/totalChunks（缺省回退与齐全校验的依据）。
type uploadMeta struct {
	Path        string `json:"path"`
	Filename    string `json:"filename"`
	TotalChunks int    `json:"totalChunks"`
}

// UploadManager 分片上传管理器：
//   - root 存储根目录：complete 时最终文件的落位基准；
//   - dir  分片缓存目录：<cacheDir>/uploads，每个上传任务独占一个 <id>/ 子目录；
//   - mu   串行化"写分片"与"合并落位"：防止 complete 在某分片仍在写入时读到
//     半截数据，也防止两个 complete 并发拼装同一任务产生交错写入。
//     各任务按 id 天然分目录互不干扰，锁是管理器级的粗粒度实现（P0 取舍）。
type UploadManager struct {
	mu      sync.Mutex
	root    string
	dir     string
	changed func() // 可选的"文件内容已变化"通知（用于让音乐库缓存失效），nil 时忽略
}

// SetChangeNotifier 注入"文件内容已变化"通知（如让音乐库缓存立即失效）。
// 只在装配期调用一次；未调用时行为与之前完全一致。
func (m *UploadManager) SetChangeNotifier(fn func()) {
	m.changed = fn
}

// notifyChanged 通知外部缓存文件内容已变化。
// 通知方只做缓存失效这类幂等动作，失败与否不影响已落位的文件。
func (m *UploadManager) notifyChanged() {
	if m.changed == nil {
		return
	}
	m.changed()
}

// NewUploadManager 创建分片上传管理器：
// root 为存储根目录（最终文件落位基准），cacheDir 为缓存目录
// （分片存放于 <cacheDir>/uploads 下）。两者均可为相对路径，
// 内部经 Resolve/filepath 统一处理。
func NewUploadManager(root, cacheDir string) *UploadManager {
	return &UploadManager{root: root, dir: filepath.Join(cacheDir, "uploads")}
}

// Init 创建一个上传任务，返回 uploadId：
//   - path 禁在回收站内（含回收站根本身，大小写不敏感）→ 包裹 ErrTrashPath，
//     handler 映射 403；
//   - path 必须经守门人 Resolve 校验（防穿越）→ 包裹 ErrInvalidPath，映射 400；
//   - filename 只取 Base（丢弃调用方误带的目录成分），退化为目录引用名则拒绝；
//   - id = crypto/rand 16 字节 hex（32 字符），并建立 <dir>/<id>/ 分片目录；
//   - 请求快照写入 <dir>/<id>/meta.json，供 complete 读回（缺省回退与齐全校验）。
func (m *UploadManager) Init(path, filename string, totalChunks int) (string, error) {
	// 分片总数必须为正：0 或负数会让 complete 的齐全校验空转，直接拼出空文件
	// （handler 已前置映射 400，此处为不经 HTTP 的直接调用方兜底）
	if totalChunks <= 0 {
		return "", fmt.Errorf("分片总数 %d 必须为正数", totalChunks)
	}
	// 回收站拦截（库级兜底）：IsUnderTrash 先 Clean 再大小写不敏感比较，
	// ".trash"、".TRASH/x"、"a/../.trash" 等写法一律命中
	if IsUnderTrash(path) {
		return "", fmt.Errorf("上传目标 %q: %w", path, ErrTrashPath)
	}
	// 防穿越：与所有文件接口一致，path 必须经唯一守门人 Resolve 校验
	if _, err := Resolve(m.root, path); err != nil {
		return "", fmt.Errorf("上传路径 %q: %w（%v）", path, ErrInvalidPath, err)
	}
	// filename 只取 Base；退化结果为目录引用名或分隔符（空串经 Base 即 "."）则拒绝，
	// 否则 complete 会把文件 rename 到目录本身，产生难以理解的失败
	filename = filepath.Base(filename)
	if filename == "." || filename == ".." || filename == string(filepath.Separator) {
		return "", fmt.Errorf("文件名 %q: %w", filename, ErrInvalidPath)
	}

	// id = crypto/rand 16 字节 hex：足够防碰撞防猜测，
	// 且字符集有限，WriteChunk/Complete 可据此做 fail-closed 的形态校验
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("生成上传 ID: %w", err)
	}
	id := hex.EncodeToString(buf)

	// MkdirAll 顺带创建 uploads/ 本身；id 由随机数生成，不存在目录冲突
	upDir := filepath.Join(m.dir, id)
	if err := os.MkdirAll(upDir, 0o755); err != nil {
		return "", fmt.Errorf("创建上传目录: %w", err)
	}

	// 请求快照落盘：complete 的缺省回退与齐全校验都以此为准
	meta, err := json.Marshal(uploadMeta{Path: path, Filename: filename, TotalChunks: totalChunks})
	if err != nil {
		return "", fmt.Errorf("编码上传元信息: %w", err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "meta.json"), meta, 0o644); err != nil {
		return "", fmt.Errorf("写入上传元信息: %w", err)
	}
	return id, nil
}

// WriteChunk 把一份数据流写入指定任务的第 index 片：<dir>/<id>/<index>.part。
// 数据经 io.Copy 流式落盘：不限制单片大小、不整体载入内存。
//   - id 非法（非本管理器签发的 32 位小写 hex）或任务目录不存在 →
//     包裹 fs.ErrNotExist，handler 映射 404；
//   - 同一管理器的写与合并经互斥锁串行，保证 complete 读到的分片都是完整写入的。
func (m *UploadManager) WriteChunk(id string, index int, r io.Reader) error {
	// 形态校验 fail-closed：拒绝 "../x" 等穿越形态借 id 拼出缓存目录之外的路径；
	// 非法形态与真实不存在的 id 统一按"任务不存在"处理，不泄露形态差异
	if !isUploadID(id) {
		return fmt.Errorf("上传任务 %q 不存在: %w", id, fs.ErrNotExist)
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	upDir := filepath.Join(m.dir, id)
	if _, err := os.Stat(upDir); err != nil {
		// 目录缺失即任务不存在（init 未发生，或已被 complete 清理）
		return fmt.Errorf("上传任务 %q 不存在: %w", id, fs.ErrNotExist)
	}
	// 分片名只由整数 index 构成，无路径成分，无穿越风险；
	// 重复写同一 index 时 Create 会截断重写，天然支持补传覆盖
	f, err := os.Create(filepath.Join(upDir, strconv.Itoa(index)+".part"))
	if err != nil {
		return fmt.Errorf("写入分片 %d: %w", index, err)
	}
	// f 是 os.Create 打开的写句柄（供 io.Copy 写入分片数据）：
	// 本地常规文件的 Close 失败极罕见且此时数据语义已不可补救，此处有意忽略关闭错误
	defer f.Close()
	if _, err := io.Copy(f, r); err != nil {
		return fmt.Errorf("写入分片 %d: %w", index, err)
	}
	return nil
}

// Complete 合并分片并把最终文件原子落位到存储根，返回落位后的相对路径：
//   - path/filename 为空串时回退 meta.json 中 init 时的值（覆盖语义）；
//   - 覆盖后的 path 同样过回收站拦截与 Resolve 防穿越（库级兜底）；
//   - 校验 0..totalChunks-1 号分片齐全，缺失 → 包裹 errMissingChunk，
//     消息含缺失块号（handler 转 400 并透传），分片保留可补传；
//   - 目标已存在 → 包裹 ErrAlreadyExists（handler 转 409），分片保留，
//     用户可改 filename/path 后重发 complete，绝不静默覆盖；
//   - 校验全过后按序流式拼接到目标目录下 CreateTemp 生成的临时文件
//     （随机后缀永不与已有文件碰撞，且与最终落点同目录，
//     保证 rename 在同一文件系统内原子完成），再 rename 原子落位；
//   - 成功后删除 <dir>/<id>（分片与 meta 一并清除）。
func (m *UploadManager) Complete(id, path, filename string) (string, error) {
	if !isUploadID(id) {
		return "", fmt.Errorf("上传任务 %q 不存在: %w", id, fs.ErrNotExist)
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	upDir := filepath.Join(m.dir, id)
	// 读回 init 快照：文件缺失即任务不存在 → 404
	raw, err := os.ReadFile(filepath.Join(upDir, "meta.json"))
	if err != nil {
		return "", fmt.Errorf("上传任务 %q 不存在: %w", id, fs.ErrNotExist)
	}
	var meta uploadMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		// meta 由本管理器写入，损坏只可能是人为篡改或磁盘故障，按内部错误处理
		return "", fmt.Errorf("解析上传元信息: %w", err)
	}

	// 覆盖语义：complete 请求里为空串的字段回退 init 值
	if path == "" {
		path = meta.Path
	}
	if filename == "" {
		filename = meta.Filename
	}
	// 覆盖后的 filename 同样只取 Base 并拒绝目录引用名（与 Init 的校验一致）
	filename = filepath.Base(filename)
	if filename == "." || filename == ".." || filename == string(filepath.Separator) {
		return "", fmt.Errorf("文件名 %q: %w", filename, ErrInvalidPath)
	}
	// 回收站拦截（库级兜底）：init 时已拦，complete 改道同样拦
	if IsUnderTrash(path) {
		return "", fmt.Errorf("上传目标 %q: %w", path, ErrTrashPath)
	}
	// 防穿越：最终落点必须经守门人 Resolve 校验仍在存储根内
	absDir, err := Resolve(m.root, path)
	if err != nil {
		return "", fmt.Errorf("上传路径 %q: %w（%v）", path, ErrInvalidPath, err)
	}
	absTarget := filepath.Join(absDir, filename)

	// 齐全校验：0..n-1 每片都必须在盘；缺失块号进错误消息，供前端定位补传。
	// 先于目标冲突检查：分片不齐是任务自身的问题，与落点无关
	var missing []string
	for i := 0; i < meta.TotalChunks; i++ {
		if _, err := os.Stat(filepath.Join(upDir, strconv.Itoa(i)+".part")); err != nil {
			missing = append(missing, strconv.Itoa(i))
		}
	}
	if len(missing) > 0 {
		return "", fmt.Errorf("%w: %s", errMissingChunk, strings.Join(missing, ", "))
	}

	// 目标已存在 → 显式冲突（与 rename 同裁决：绝不静默覆盖），分片保留。
	// 用 Lstat（不跟随符号链接）判定，与 rename 落位替换链接本身的语义一致
	if _, err := os.Lstat(absTarget); err == nil {
		return "", fmt.Errorf("上传目标 %q: %w", filepath.Join(path, filename), ErrAlreadyExists)
	} else if !errors.Is(err, fs.ErrNotExist) {
		// 非"不存在"类错误（权限等）按存储错误返回，handler 映射 500
		return "", fmt.Errorf("检查上传目标 %q: %w", filepath.Join(path, filename), err)
	}

	// 目标父目录可能尚不存在（init 只校验未建目录）：先补齐
	if err := os.MkdirAll(absDir, 0o755); err != nil {
		return "", fmt.Errorf("创建目标目录 %q: %w", path, err)
	}

	// 按序流式拼接：临时文件用 CreateTemp 在目标目录内生成——
	//   - 同目录保证与最终落点在同一文件系统，rename 才是原子的；
	//   - 名字含随机后缀永不碰撞，不会截断目录中恰好名为
	//     "<filename>.uploading" 的用户已有文件（反目标：绝不覆盖/破坏已有文件）。
	// 写完再 rename 落位，避免半截文件顶替最终名；
	// 中途任何失败都按 CreateTemp 返回的具体路径清掉临时文件，不在用户目录留垃圾
	out, err := os.CreateTemp(absDir, filename+".uploading")
	if err != nil {
		return "", fmt.Errorf("创建临时文件: %w", err)
	}
	tmp := out.Name()
	for i := 0; i < meta.TotalChunks; i++ {
		f, err := os.Open(filepath.Join(upDir, strconv.Itoa(i)+".part"))
		if err != nil {
			out.Close()
			os.Remove(tmp)
			return "", fmt.Errorf("读取分片 %d: %w", i, err)
		}
		_, err = io.Copy(out, f)
		f.Close()
		if err != nil {
			out.Close()
			os.Remove(tmp)
			return "", fmt.Errorf("写入分片 %d: %w", i, err)
		}
	}
	if err := out.Close(); err != nil {
		os.Remove(tmp)
		return "", fmt.Errorf("落盘临时文件: %w", err)
	}
	if err := os.Rename(tmp, absTarget); err != nil {
		os.Remove(tmp)
		return "", fmt.Errorf("落位上传目标: %w", err)
	}

	// 成功后清理任务目录（分片与 meta 一并删除）；
	// 清理失败不影响已落位的文件，忽略错误即可
	_ = os.RemoveAll(upDir)

	// 新文件已原子落位：通知音乐库等缓存失效，下次扫描才能看到它
	m.notifyChanged()

	// 反推相对存储根的落位路径，作为 {"path":...} 响应值
	absRoot, err := filepath.Abs(m.root)
	if err != nil {
		return "", fmt.Errorf("解析根目录: %w", err)
	}
	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil {
		// Resolve 已保证落点在根内，此处失败仅可能是极端环境问题
		return "", fmt.Errorf("计算落位路径: %w", err)
	}
	return rel, nil
}

// isUploadID 校验 id 是否为本管理器签发的形态：32 位小写 hex
// （crypto/rand 16 字节的 hex 编码结果）。凡形态不符一律视为任务不存在，
// 杜绝 "../x" 等穿越形态借 id 拼出 <dir> 之外的路径（fail-closed）；
// 大写 hex 虽可解码，但本管理器只签发小写，同样按不存在拒绝。
func isUploadID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}
