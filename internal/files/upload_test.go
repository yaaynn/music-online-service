package files

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"music-online-service/internal/roots"
)

// TestUploadCompleteNotifiesChange 验证 Complete 成功落位后才触发缓存失效通知：
// 缺块失败不通知，补块重试成功后通知一次。
func TestUploadCompleteNotifiesChange(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)
	calls := 0
	m.SetChangeNotifier(func() { calls++ })

	id, err := m.Init("music", "notify.mp3", 2)
	if err != nil {
		t.Fatalf("Init: %v", err)
	}

	// 缺 1 号片：complete 失败，文件未落位，不应通知
	if err := m.WriteChunk(id, 0, strings.NewReader("AAA")); err != nil {
		t.Fatalf("写分片 0: %v", err)
	}
	if _, err := m.Complete(id, "", ""); err == nil {
		t.Fatal("缺块 complete 应报错")
	}
	if calls != 0 {
		t.Fatalf("上传失败不应通知，实际 %d", calls)
	}

	// 补块后 complete 成功 → 通知 1 次
	if err := m.WriteChunk(id, 1, strings.NewReader("BBB")); err != nil {
		t.Fatalf("写分片 1: %v", err)
	}
	if _, err := m.Complete(id, "", ""); err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if calls != 1 {
		t.Fatalf("落位成功后应通知 1 次，实际 %d", calls)
	}
}

// TestUploadEndToEnd 验证分片上传的完整闭环（简报钉死的取值）：
// init(path="music",filename="x.mp3",totalChunks=3) → 乱序写 chunk 2/0/1
// （"CCC"/"AAA"/"BBB"）→ complete（path/filename 均缺省，回退 init 值）→
// 目标 music/x.mp3 内容为 "AAABBBCCC"，任务临时目录被清除。
func TestUploadEndToEnd(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)

	// init：建任务，返回 32 位 hex 的 uploadId
	id, err := m.Init("music", "x.mp3", 3)
	if err != nil {
		t.Fatalf("Init 不应报错: %v", err)
	}
	if len(id) != 32 {
		t.Fatalf("uploadId 应为 32 字符 hex，实际 %q", id)
	}
	// init 快照已落盘：meta.json 存在于任务目录内
	if _, err := os.Stat(filepath.Join(cache, "uploads", id, "meta.json")); err != nil {
		t.Fatalf("meta.json 应已写入任务目录: %v", err)
	}

	// 乱序写分片：先 2 号、再 0 号、最后 1 号
	for _, c := range []struct {
		index int
		body  string
	}{{2, "CCC"}, {0, "AAA"}, {1, "BBB"}} {
		if err := m.WriteChunk(id, c.index, strings.NewReader(c.body)); err != nil {
			t.Fatalf("写分片 %d 不应报错: %v", c.index, err)
		}
	}

	// complete：path/filename 缺省 → 回退 meta.json 的 init 值
	final, err := m.Complete(id, "", "")
	if err != nil {
		t.Fatalf("complete 不应报错: %v", err)
	}
	if final != "music/x.mp3" {
		t.Errorf("应返回落位相对路径 music/x.mp3，实际 %q", final)
	}

	// 按序拼接正确：乱序上传的 0/1/2 号片拼出 "AAABBBCCC"
	data, err := os.ReadFile(filepath.Join(root, "music", "x.mp3"))
	if err != nil || string(data) != "AAABBBCCC" {
		t.Errorf("music/x.mp3 内容应为 AAABBBCCC，实际: %q, %v", data, err)
	}

	// 临时目录被清除：任务目录消失，uploads/ 下不留任何残留
	if _, err := os.Stat(filepath.Join(cache, "uploads", id)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("任务目录 %s 应已删除，实际 Stat: %v", id, err)
	}
	entries, err := os.ReadDir(filepath.Join(cache, "uploads"))
	if err != nil {
		t.Fatalf("读取 uploads 目录不应报错: %v", err)
	}
	if len(entries) != 0 {
		t.Errorf("uploads 目录应已清空，实际残留 %d 项", len(entries))
	}
}

// TestUploadMissingChunk 验证缺块 complete 的行为：
// 只写 0/2 号片 → complete 报错且消息含缺失块号 1（handler 转 400）；
// 分片保留，补传 1 号片后重发 complete 即成功（断点续传能力）。
func TestUploadMissingChunk(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)

	id, err := m.Init("music", "x.mp3", 3)
	if err != nil {
		t.Fatalf("Init 不应报错: %v", err)
	}
	// 只写 0 号与 2 号片，缺 1 号
	if err := m.WriteChunk(id, 0, strings.NewReader("AAA")); err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 2, strings.NewReader("CCC")); err != nil {
		t.Fatal(err)
	}

	// 管理器层：报错且消息含缺失块号 1
	if _, err := m.Complete(id, "", ""); err == nil {
		t.Fatal("缺块 complete 应报错")
	} else if !strings.Contains(err.Error(), "1") {
		t.Errorf("错误信息应含缺失块号 1，实际 %q", err.Error())
	}

	// 分片保留：缺块失败后任务目录仍在（可补传续传）
	if _, err := os.Stat(filepath.Join(cache, "uploads", id)); err != nil {
		t.Errorf("缺块失败后任务目录应保留: %v", err)
	}

	// 补传 1 号片后重发 complete → 成功落位
	if err := m.WriteChunk(id, 1, strings.NewReader("BBB")); err != nil {
		t.Fatal(err)
	}

	// handler 层：complete 缺省字段回退 init 值，返回 200 {"path":"music/x.mp3"}
	h := NewHandler(roots.NewSingle(root), nilLookup, NewMutator(root), m)
	rec := postJSON(h, "/api/upload/complete", fmt.Sprintf(`{"uploadId":%q}`, id))
	if rec.Code != http.StatusOK {
		t.Fatalf("补传后 complete 应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var resp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("complete 响应体应为 JSON 对象: %v\nbody: %s", err, rec.Body.String())
	}
	if resp["path"] != "music/x.mp3" {
		t.Errorf("complete 响应 path 应为 music/x.mp3，实际: %v", resp["path"])
	}
	data, err := os.ReadFile(filepath.Join(root, "music", "x.mp3"))
	if err != nil || string(data) != "AAABBBCCC" {
		t.Errorf("补传后落位内容应为 AAABBBCCC，实际: %q, %v", data, err)
	}

	// handler 层：缺块 complete → 400 且 body 含缺失块号（用新任务验证）
	id2, err := m.Init("music", "y.mp3", 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id2, 0, strings.NewReader("A")); err != nil {
		t.Fatal(err)
	}
	rec = postJSON(h, "/api/upload/complete", fmt.Sprintf(`{"uploadId":%q}`, id2))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺块 complete 应 400，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "1") {
		t.Errorf("400 响应体应含缺失块号 1，实际: %s", rec.Body.String())
	}
}

// TestUploadTargetExists 验证目标已存在的冲突行为（控制者裁决：绝不静默覆盖）：
// complete 报错（handler 转 409），临时分片保留；改 filename 重发 complete 即成功。
func TestUploadTargetExists(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)
	mustWrite(t, root, "music/x.mp3", "keep") // 目标已存在

	id, err := m.Init("music", "x.mp3", 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 0, strings.NewReader("AAA")); err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 1, strings.NewReader("BBB")); err != nil {
		t.Fatal(err)
	}

	// 管理器层：报 ErrAlreadyExists，目标不被覆盖，分片保留
	if _, err := m.Complete(id, "", ""); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("目标已存在应包裹 ErrAlreadyExists，实际: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(root, "music", "x.mp3"))
	if err != nil || string(data) != "keep" {
		t.Errorf("已有文件不应被覆盖，内容应仍为 keep，实际: %q, %v", data, err)
	}
	for i := 0; i < 2; i++ {
		if _, err := os.Stat(filepath.Join(cache, "uploads", id, fmt.Sprintf("%d.part", i))); err != nil {
			t.Errorf("冲突后分片 %d 应保留: %v", i, err)
		}
	}

	// handler 层：409，错误消息与契约钉死
	h := NewHandler(roots.NewSingle(root), nilLookup, NewMutator(root), m)
	rec := postJSON(h, "/api/upload/complete", fmt.Sprintf(`{"uploadId":%q}`, id))
	if rec.Code != http.StatusConflict {
		t.Fatalf("目标已存在应 409，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var resp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("409 响应体应为 JSON 对象: %v\nbody: %s", err, rec.Body.String())
	}
	if resp["error"] != "目标已存在" {
		t.Errorf("409 响应 error 应为 \"目标已存在\"，实际: %v", resp["error"])
	}

	// 改 filename 重发 complete → 落位 music/y.mp3，原 x.mp3 原封不动
	final, err := m.Complete(id, "", "y.mp3")
	if err != nil {
		t.Fatalf("改 filename 重试不应报错: %v", err)
	}
	if final != "music/y.mp3" {
		t.Errorf("重试应落位 music/y.mp3，实际 %q", final)
	}
	data, err = os.ReadFile(filepath.Join(root, "music", "y.mp3"))
	if err != nil || string(data) != "AAABBB" {
		t.Errorf("music/y.mp3 内容应为 AAABBB，实际: %q, %v", data, err)
	}
	if data, err = os.ReadFile(filepath.Join(root, "music", "x.mp3")); err != nil || string(data) != "keep" {
		t.Errorf("music/x.mp3 不应被覆盖，实际: %q, %v", data, err)
	}
	// 重试成功后任务目录被清除
	if _, err := os.Stat(filepath.Join(cache, "uploads", id)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("重试成功后任务目录应删除，实际 Stat: %v", err)
	}
}

// TestUploadUnknownID 验证未知/非法任务 id 的处理：
// 写分片用不存在的随机 id → 报 fs.ErrNotExist（handler 转 404）；
// 穿越形态的 id 同样拒绝，且不得在缓存目录之外留下任何写入痕迹。
func TestUploadUnknownID(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)

	bad := "0123456789abcdef0123456789abcdef" // 形态合法但不存在的 id
	if err := m.WriteChunk(bad, 0, strings.NewReader("X")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("未知 id 写分片应包裹 fs.ErrNotExist，实际: %v", err)
	}
	// 穿越形态 id：fail-closed 拒绝，且缓存目录外无写入痕迹
	if err := m.WriteChunk("../evil", 0, strings.NewReader("X")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("穿越形态 id 应按任务不存在拒绝，实际: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cache, "evil")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("穿越 id 不得在缓存目录外创建路径: %v", err)
	}

	// handler 层：chunk 端点未知 id → 404
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, m)
	req := httptest.NewRequest(http.MethodPost, "/api/upload/chunk?uploadId="+bad+"&index=0", strings.NewReader("X"))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("chunk 未知 id 应 404，实际 %d，body: %s", rec.Code, rec.Body.String())
	}

	// handler 层：complete 未知 id → 404
	rec = postJSON(h, "/api/upload/complete", fmt.Sprintf(`{"uploadId":%q}`, bad))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("complete 未知 id 应 404，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}

// TestUploadIntoTrashForbidden 验证上传目标禁入回收站（控制者裁决：
// IsUnderTrash 命中（含回收站根本身）一律 403"禁止移入回收站"）：
// init path=".trash" → 报错（handler 转 403）；complete 改道回收站同样 403
// 且分片保留。
func TestUploadIntoTrashForbidden(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)

	// 管理器层：init 目标为回收站根 → 报错
	if _, err := m.Init(".trash", "x.mp3", 1); err == nil {
		t.Fatal("init path=.trash 应报错")
	}

	// handler 层：init path=".trash" → 403
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, m)
	rec := postJSON(h, "/api/upload/init", `{"path":".trash","filename":"x.mp3","totalChunks":1}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("init path=.trash 应 403，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "禁止移入回收站") {
		t.Errorf("403 响应应含 \"禁止移入回收站\"，实际: %s", rec.Body.String())
	}

	// 大小写变体写法同样拦截（fail-closed，与回收站判定语义一致）
	rec = postJSON(h, "/api/upload/init", `{"path":".TRASH/x","filename":"x.mp3","totalChunks":1}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("init path=.TRASH/x 应 403，实际 %d，body: %s", rec.Code, rec.Body.String())
	}

	// complete 用 path 覆盖改道回收站：同样 403，且分片保留（可改回重试）
	id, err := m.Init("music", "x.mp3", 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 0, strings.NewReader("A")); err != nil {
		t.Fatal(err)
	}
	rec = postJSON(h, "/api/upload/complete", fmt.Sprintf(`{"uploadId":%q,"path":".trash"}`, id))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("complete 改道回收站应 403，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(cache, "uploads", id)); err != nil {
		t.Errorf("被拒的 complete 不应清理任务目录: %v", err)
	}
}

// TestUploadTempNameCollision 钉住审查 Important 缺陷的修复（固定临时名静默覆盖）：
// 目标目录预置一个恰好名为 "x.mp3.uploading" 的无关文件（内容 "precious"），
// 走完整 init/写块/complete 后断言：
//   - 上传成功落位 music/x.mp3，内容按序拼接；
//   - 预置的 x.mp3.uploading 内容原样保留——既不被截断改写，也不被失败清理删除。
//
// 临时名必须改用 CreateTemp 随机后缀，永不与用户已有文件碰撞。
func TestUploadTempNameCollision(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)

	// 预置：目标 music/ 下已存在一个名为 x.mp3.uploading 的用户文件
	mustWrite(t, root, "music/x.mp3.uploading", "precious")

	id, err := m.Init("music", "x.mp3", 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 0, strings.NewReader("AAA")); err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 1, strings.NewReader("BBB")); err != nil {
		t.Fatal(err)
	}

	// complete：应成功落位，不受预置的同名 .uploading 文件影响
	final, err := m.Complete(id, "", "")
	if err != nil {
		t.Fatalf("complete 不应报错: %v", err)
	}
	if final != "music/x.mp3" {
		t.Errorf("应落位 music/x.mp3，实际 %q", final)
	}

	// 上传内容正确落位
	data, err := os.ReadFile(filepath.Join(root, "music", "x.mp3"))
	if err != nil || string(data) != "AAABBB" {
		t.Errorf("music/x.mp3 内容应为 AAABBB，实际: %q, %v", data, err)
	}

	// 预置的 x.mp3.uploading 原样保留：内容仍为 precious，未被截断也未被删除
	survivor, err := os.ReadFile(filepath.Join(root, "music", "x.mp3.uploading"))
	if err != nil {
		t.Fatalf("预置的 x.mp3.uploading 不应被删除或破坏: %v", err)
	}
	if string(survivor) != "precious" {
		t.Errorf("预置的 x.mp3.uploading 内容应原样保留 precious，实际被改写为: %q", survivor)
	}
}

// TestUploadHandlerEndToEnd 验证三个 upload 端点的 HTTP 契约与 JSON 字段名：
// init → {"uploadId"}；chunk 乱序两片（body 原始字节）→ 200；
// complete（path/filename 缺省）→ 200 {"path"}，落位内容按序拼接。
func TestUploadHandlerEndToEnd(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	h := NewHandler(roots.NewSingle(root), nilLookup, NewMutator(root), NewUploadManager(root, cache))

	// init：200 且响应含 uploadId 字段（契约字段名钉死）
	rec := postJSON(h, "/api/upload/init", `{"path":"music","filename":"y.mp3","totalChunks":2}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("init 应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var initResp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &initResp); err != nil {
		t.Fatalf("init 响应体应为 JSON 对象: %v\nbody: %s", err, rec.Body.String())
	}
	id, ok := initResp["uploadId"].(string)
	if !ok || id == "" {
		t.Fatalf("init 响应应含非空 uploadId 字段: %v", initResp)
	}

	// chunk：乱序写 1 号、0 号，body 为原始字节（不经 JSON）
	rec = postJSON(h, "/api/upload/chunk?uploadId="+id+"&index=1", "BBB")
	if rec.Code != http.StatusOK {
		t.Fatalf("chunk 写 1 号片应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	rec = postJSON(h, "/api/upload/chunk?uploadId="+id+"&index=0", "AAA")
	if rec.Code != http.StatusOK {
		t.Fatalf("chunk 写 0 号片应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}

	// complete：path/filename 缺省 → 回退 init 值，200 {"path":"music/y.mp3"}
	rec = postJSON(h, "/api/upload/complete", fmt.Sprintf(`{"uploadId":%q}`, id))
	if rec.Code != http.StatusOK {
		t.Fatalf("complete 应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var compResp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &compResp); err != nil {
		t.Fatalf("complete 响应体应为 JSON 对象: %v\nbody: %s", err, rec.Body.String())
	}
	if compResp["path"] != "music/y.mp3" {
		t.Errorf("complete 响应 path 应为 music/y.mp3，实际: %v", compResp["path"])
	}
	data, err := os.ReadFile(filepath.Join(root, "music", "y.mp3"))
	if err != nil || string(data) != "AAABBB" {
		t.Errorf("music/y.mp3 内容应为 AAABBB，实际: %q, %v", data, err)
	}
}

// TestUploadStatus 验证 status 端点返回会话快照：目标信息、分片总数、
// 已收块号（按数值升序，而非文件名字典序）与已收字节数；空会话返回 [] 而非 null。
func TestUploadStatus(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, m)

	// 三片任务只写 0/2 号片：status 应准确报告缺 1 号
	id, err := m.Init("music", "x.mp3", 3)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 0, strings.NewReader("AAA")); err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 2, strings.NewReader("CCC")); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/upload/status?uploadId="+id, nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status 应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var status uploadStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatalf("status 响应体应为 JSON: %v\nbody: %s", err, rec.Body.String())
	}
	if status.UploadID != id || status.Path != "music" || status.Filename != "x.mp3" || status.TotalChunks != 3 {
		t.Errorf("status 元信息不符: %+v", status)
	}
	if !reflect.DeepEqual(status.ReceivedChunks, []int{0, 2}) {
		t.Errorf("已收分片应为 [0 2]，实际: %v", status.ReceivedChunks)
	}
	if status.ReceivedBytes != 6 {
		t.Errorf("已收字节应为 6，实际: %d", status.ReceivedBytes)
	}

	// 新任务的空会话：receivedChunks 必须是 []，不能序列化成 null
	emptyID, err := m.Init("music", "empty.mp3", 2)
	if err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/upload/status?uploadId="+emptyID, nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("空会话 status 应 200，实际 %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"receivedChunks":[]`) {
		t.Errorf("空会话 receivedChunks 应序列化为 []，实际: %s", rec.Body.String())
	}
}

// TestUploadStatusUnknownID 验证 status/cancel 对未知与非法 id 一律 404：
// 不泄露"形态非法"与"任务不存在"的差异。
func TestUploadStatusUnknownID(t *testing.T) {
	root := t.TempDir()
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, NewUploadManager(root, t.TempDir()))
	bad := "0123456789abcdef0123456789abcdef" // 形态合法但不存在

	for _, id := range []string{bad, "../evil", ""} {
		req := httptest.NewRequest(http.MethodGet, "/api/upload/status?uploadId="+id, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Errorf("status id=%q 应 404，实际 %d", id, rec.Code)
		}
	}
	rec := postJSON(h, "/api/upload/cancel", fmt.Sprintf(`{"uploadId":%q}`, bad))
	if rec.Code != http.StatusNotFound {
		t.Errorf("cancel 未知 id 应 404，实际 %d", rec.Code)
	}
}

// TestUploadCancel 验证取消上传：handler 返回 200，任务目录被删除，
// 之后写分片/查状态/再取消均按任务不存在返回 404。
func TestUploadCancel(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, m)

	id, err := m.Init("music", "x.mp3", 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 0, strings.NewReader("AAA")); err != nil {
		t.Fatal(err)
	}

	rec := postJSON(h, "/api/upload/cancel", fmt.Sprintf(`{"uploadId":%q}`, id))
	if rec.Code != http.StatusOK {
		t.Fatalf("cancel 应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	// 任务目录（分片 + meta）一并删除
	if _, err := os.Stat(filepath.Join(cache, "uploads", id)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("取消后任务目录应删除，实际 Stat: %v", err)
	}
	// 取消后写分片 → 404
	req := httptest.NewRequest(http.MethodPost, "/api/upload/chunk?uploadId="+id+"&index=1", strings.NewReader("BBB"))
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Errorf("取消后写分片应 404，实际 %d", rec.Code)
	}
	// 取消后查状态 → 404
	req = httptest.NewRequest(http.MethodGet, "/api/upload/status?uploadId="+id, nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Errorf("取消后查状态应 404，实际 %d", rec.Code)
	}
	// 重复取消 → 404（幂等语义由客户端按 404 视为已取消）
	rec = postJSON(h, "/api/upload/cancel", fmt.Sprintf(`{"uploadId":%q}`, id))
	if rec.Code != http.StatusNotFound {
		t.Errorf("重复取消应 404，实际 %d", rec.Code)
	}
}

// TestUploadChunkIndexOutOfRange 验证分片序号越界会被拒绝：
// handler 返回 400，缓存目录中不会出现范围外的分片文件。
func TestUploadChunkIndexOutOfRange(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, m)

	id, err := m.Init("music", "x.mp3", 2)
	if err != nil {
		t.Fatal(err)
	}
	// handler 层：index == totalChunks（越界）→ 400
	req := httptest.NewRequest(http.MethodPost, "/api/upload/chunk?uploadId="+id+"&index=2", strings.NewReader("X"))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("越界分片应 400，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(cache, "uploads", id, "2.part")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("越界分片不得落盘，实际 Stat: %v", err)
	}
	// 管理器层：负数序号同样被哨兵拒绝（handler 已前置拦截，此处兜底直接调用方）
	if err := m.WriteChunk(id, -1, strings.NewReader("X")); !errors.Is(err, errChunkIndexOutOfRange) {
		t.Errorf("负数序号应包裹 errChunkIndexOutOfRange，实际: %v", err)
	}
}

// failAfterReader 先返回一段数据再报错，模拟客户端在分片传输中途断网。
type failAfterReader struct {
	sent bool
}

func (r *failAfterReader) Read(p []byte) (int, error) {
	if !r.sent {
		r.sent = true
		n := copy(p, "AAA")
		return n, nil
	}
	return 0, errors.New("模拟传输中断")
}

// TestUploadChunkWriteFailureLeavesNoPartial 验证分片写入中途失败不会留下半截 .part：
// 否则 status 会把未写完的块误报为已收，续传跳过它就会得到截断的最终文件。
func TestUploadChunkWriteFailureLeavesNoPartial(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)

	id, err := m.Init("music", "x.mp3", 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(id, 0, &failAfterReader{}); err == nil {
		t.Fatal("中途失败的分片写入应返回错误")
	}

	// 正式分片与临时文件都不得残留
	upDir := filepath.Join(cache, "uploads", id)
	entries, err := os.ReadDir(upDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.Contains(entry.Name(), ".part") {
			t.Errorf("失败的分片不应残留任何 part 文件，实际: %s", entry.Name())
		}
	}
	// status 应报告没有已收分片，前端会重新补传该块
	status, err := m.Status(id)
	if err != nil {
		t.Fatal(err)
	}
	if len(status.ReceivedChunks) != 0 || status.ReceivedBytes != 0 {
		t.Errorf("失败分片不应计入已收，实际: %+v", status)
	}
}

// TestUploadCleanupStale 验证过期清理只删除空闲超时的合法任务目录：
// 超时任务删除、最近有写入的任务保留、非 uploadId 命名的目录一律不碰。
func TestUploadCleanupStale(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()
	m := NewUploadManager(root, cache)
	m.SetTTL(time.Hour)

	// 超时任务：写入分片后把 meta、分片与目录时间都拨回 2 小时前
	oldID, err := m.Init("music", "old.mp3", 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(oldID, 0, strings.NewReader("old")); err != nil {
		t.Fatal(err)
	}
	oldDir := filepath.Join(cache, "uploads", oldID)
	oldTime := time.Now().Add(-2 * time.Hour)
	for _, name := range []string{"meta.json", "0.part"} {
		if err := os.Chtimes(filepath.Join(oldDir, name), oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chtimes(oldDir, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	// 新任务：刚写入分片，应当保留
	freshID, err := m.Init("music", "fresh.mp3", 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.WriteChunk(freshID, 0, strings.NewReader("fresh")); err != nil {
		t.Fatal(err)
	}

	// 非 uploadId 命名的目录：即使很旧也不属于本管理器，不得删除
	foreignDir := filepath.Join(cache, "uploads", "keep-me")
	if err := os.MkdirAll(foreignDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(foreignDir, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	removed, err := m.CleanupStale(time.Now())
	if err != nil {
		t.Fatalf("清理不应报错: %v", err)
	}
	if removed != 1 {
		t.Errorf("应清理 1 个过期任务，实际 %d", removed)
	}
	if _, err := os.Stat(oldDir); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("过期任务目录应删除，实际 Stat: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cache, "uploads", freshID)); err != nil {
		t.Errorf("新任务目录应保留: %v", err)
	}
	if _, err := os.Stat(foreignDir); err != nil {
		t.Errorf("非 uploadId 目录应保留: %v", err)
	}
}

// TestUploadResumeAcrossManagerRestart 验证断点续传的磁盘持久性：
// 进程重启后新管理器仍能读到旧任务的分片，status 报告已收块，
// 补传缺失块即可完成，拼接内容按分片序号正确。
func TestUploadResumeAcrossManagerRestart(t *testing.T) {
	root := t.TempDir()
	cache := t.TempDir()

	// 第一个管理器实例：建任务并写入 0/2 号片
	m1 := NewUploadManager(root, cache)
	id, err := m1.Init("music", "x.mp3", 3)
	if err != nil {
		t.Fatal(err)
	}
	if err := m1.WriteChunk(id, 0, strings.NewReader("AAA")); err != nil {
		t.Fatal(err)
	}
	if err := m1.WriteChunk(id, 2, strings.NewReader("CCC")); err != nil {
		t.Fatal(err)
	}

	// 模拟进程重启：新实例复用同一缓存目录，status 应看到 0/2 号片
	m2 := NewUploadManager(root, cache)
	status, err := m2.Status(id)
	if err != nil {
		t.Fatalf("重启后 status 不应报错: %v", err)
	}
	if !reflect.DeepEqual(status.ReceivedChunks, []int{0, 2}) || status.ReceivedBytes != 6 {
		t.Errorf("重启后已收分片应为 [0 2]/6 字节，实际: %+v", status)
	}

	// 只补传缺失的 1 号片，然后 complete → 内容 AAABBBCCC
	if err := m2.WriteChunk(id, 1, strings.NewReader("BBB")); err != nil {
		t.Fatal(err)
	}
	final, err := m2.Complete(id, "", "")
	if err != nil {
		t.Fatalf("续传 complete 不应报错: %v", err)
	}
	if final != "music/x.mp3" {
		t.Errorf("落位路径应为 music/x.mp3，实际 %q", final)
	}
	data, err := os.ReadFile(filepath.Join(root, "music", "x.mp3"))
	if err != nil || string(data) != "AAABBBCCC" {
		t.Errorf("续传拼接内容应为 AAABBBCCC，实际: %q, %v", data, err)
	}
}

// TestUploadDisabled 验证 uploads 未装配（nil）时全部 upload 端点一律 500：
// 其余端点不受影响（对照一个 files 端点仍正常）。
func TestUploadDisabled(t *testing.T) {
	root := t.TempDir()
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, nil)

	if rec := postJSON(h, "/api/upload/init", `{"path":"m","filename":"x","totalChunks":1}`); rec.Code != http.StatusInternalServerError {
		t.Errorf("uploads=nil 时 init 应 500，实际 %d", rec.Code)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/upload/chunk?uploadId=x&index=0", strings.NewReader("X"))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("uploads=nil 时 chunk 应 500，实际 %d", rec.Code)
	}
	if rec := postJSON(h, "/api/upload/complete", `{}`); rec.Code != http.StatusInternalServerError {
		t.Errorf("uploads=nil 时 complete 应 500，实际 %d", rec.Code)
	}
	// status/cancel 同样拒绝：功能未装配时不得空指针 panic
	req = httptest.NewRequest(http.MethodGet, "/api/upload/status?uploadId=x", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("uploads=nil 时 status 应 500，实际 %d", rec.Code)
	}
	if rec := postJSON(h, "/api/upload/cancel", `{}`); rec.Code != http.StatusInternalServerError {
		t.Errorf("uploads=nil 时 cancel 应 500，实际 %d", rec.Code)
	}
}
