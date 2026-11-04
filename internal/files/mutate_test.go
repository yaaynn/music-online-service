package files

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"music-online-service/internal/roots"
)

// mustWrite 是变更类测试的布置辅助：在 root 下按相对路径 rel 创建文件并写入内容。
// 任何一步失败立即终止测试——布置失败不应被误判为被测行为失败。
func mustWrite(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, rel)
	// 先确保父目录存在（如 ".trash/a.mp3" 需要 .trash 目录先行就位）
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// postJSON 向 handler 发送 JSON POST 请求并返回响应记录器，
// 供变更端点（mkdir/rename/move）的端到端断言复用。
func postJSON(h http.Handler, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// TestChangeNotifier 验证文件变更成功后触发缓存失效通知：
// 改名成功、批量移动至少一项成功、移入回收站成功各通知一次；
// 全部失败的操作不通知，避免无意义的缓存清空。
func TestChangeNotifier(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	calls := 0
	m.SetChangeNotifier(func() { calls++ })

	// 改名成功 → 通知 1 次
	mustWrite(t, root, "a.txt", "a")
	if _, err := m.Rename("a.txt", "b.txt"); err != nil {
		t.Fatalf("Rename: %v", err)
	}
	if calls != 1 {
		t.Fatalf("改名成功后应通知 1 次，实际 %d", calls)
	}

	// 批量移动：一项成功、一项失败 → 整批只通知 1 次
	if err := m.Mkdir("sub"); err != nil {
		t.Fatalf("Mkdir: %v", err)
	}
	results := m.Move([]string{"b.txt", "missing.txt"}, "sub")
	if len(results) != 2 || !results[0].Ok || results[1].Ok {
		t.Fatalf("移动结果异常: %+v", results)
	}
	if calls != 2 {
		t.Fatalf("批量移动有成功项时应通知 1 次（累计 2），实际 %d", calls)
	}

	// 全部失败 → 不通知
	m.Move([]string{"missing2.txt"}, "sub")
	if calls != 2 {
		t.Fatalf("全部失败不应通知，实际累计 %d", calls)
	}

	// 移入回收站成功 → 通知 1 次
	mustWrite(t, root, "trash.txt", "t")
	m.Trash([]string{"trash.txt"})
	if calls != 3 {
		t.Fatalf("移入回收站后应通知 1 次（累计 3），实际 %d", calls)
	}
}

// TestMkdir 验证 Mkdir 的核心行为：
// 多级目录一次创建成功；重复创建同路径报错（handler 据此转 409）；
// 穿越路径包裹 ErrInvalidPath（handler 转 400）。
func TestMkdir(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)

	// 成功路径：a/b 多级一次建出，且真实存在于磁盘
	if err := m.Mkdir("a/b"); err != nil {
		t.Fatalf("Mkdir(\"a/b\") 不应报错: %v", err)
	}
	info, err := os.Stat(filepath.Join(root, "a", "b"))
	if err != nil || !info.IsDir() {
		t.Fatalf("a/b 应存在且为目录: %v", err)
	}

	// 已存在（无论目录还是文件）→ error，handler 映射 409
	if err := m.Mkdir("a/b"); err == nil {
		t.Fatal("重复创建同路径应报错")
	}

	// 穿越路径 → ErrInvalidPath，handler 映射 400
	if err := m.Mkdir("../x"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("Mkdir(\"../x\") 应包裹 ErrInvalidPath，实际: %v", err)
	}
}

// TestRenameSpecialNames 验证重命名对特殊文件名的处理：
// 含空格、中文与引号的新名正常落位；新名含 "/" 或为 ".." 时报
// ErrInvalidPath（handler 转 400），绝不允许借重命名越出原目录。
func TestRenameSpecialNames(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, "old name.txt", "hi")

	// 特殊名重命名：返回新相对路径，新文件存在、旧文件消失
	newRel, err := m.Rename("old name.txt", `新 名 "字".txt`)
	if err != nil {
		t.Fatalf("特殊名重命名不应报错: %v", err)
	}
	if want := `新 名 "字".txt`; newRel != want {
		t.Fatalf("应返回新相对路径 %q，实际 %q", want, newRel)
	}
	if _, err := os.Stat(filepath.Join(root, newRel)); err != nil {
		t.Errorf("新文件 %q 应存在: %v", newRel, err)
	}
	if _, err := os.Lstat(filepath.Join(root, "old name.txt")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("旧文件 \"old name.txt\" 应消失，实际 Lstat: %v", err)
	}

	// newName 含 "/"（跨目录移动企图）→ ErrInvalidPath
	if _, err := m.Rename(newRel, "sub/x.txt"); !errors.Is(err, ErrInvalidPath) {
		t.Errorf("newName 含 / 应包裹 ErrInvalidPath，实际: %v", err)
	}

	// newName 为 ".."（目录引用名）→ ErrInvalidPath
	if _, err := m.Rename(newRel, ".."); !errors.Is(err, ErrInvalidPath) {
		t.Errorf("newName 为 .. 应包裹 ErrInvalidPath，实际: %v", err)
	}
}

// TestMoveConflictSuffix 验证移动的目标同名冲突规则：
// m/ 下已有 f.txt 时，把根目录的 f.txt 移入 m/ 应落位为 m/f (1).txt，
// 且原有 m/f.txt 不被覆盖。
func TestMoveConflictSuffix(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, "m/f.txt", "existing")
	mustWrite(t, root, "f.txt", "moved")

	res := m.Move([]string{"f.txt"}, "m")
	if len(res) != 1 {
		t.Fatalf("应返回 1 条结果，实际 %d 条: %+v", len(res), res)
	}
	r := res[0]
	if !r.Ok {
		t.Fatalf("移动应成功，实际失败: %s", r.Error)
	}
	if want := "m/f (1).txt"; r.FinalPath != want {
		t.Errorf("落位路径应为 %q，实际 %q", want, r.FinalPath)
	}
	if r.Src != "f.txt" {
		t.Errorf("结果应回显 src=%q，实际 %q", "f.txt", r.Src)
	}

	// 落位文件内容为被移动者；原 m/f.txt 原封不动
	data, err := os.ReadFile(filepath.Join(root, "m", "f (1).txt"))
	if err != nil || string(data) != "moved" {
		t.Errorf("m/f (1).txt 内容应为 moved，实际: %q, %v", data, err)
	}
	data, err = os.ReadFile(filepath.Join(root, "m", "f.txt"))
	if err != nil || string(data) != "existing" {
		t.Errorf("m/f.txt 不应被覆盖，实际: %q, %v", data, err)
	}
}

// TestMoveFromTrashAllowed 验证从回收站移出是合法的恢复场景：
// src 位于 .trash 内时正常移动，不触发任何拦截。
func TestMoveFromTrashAllowed(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, TrashDirName+"/a.mp3", "song")
	if err := os.Mkdir(filepath.Join(root, "music"), 0o755); err != nil {
		t.Fatal(err)
	}

	res := m.Move([]string{TrashDirName + "/a.mp3"}, "music")
	if len(res) != 1 {
		t.Fatalf("应返回 1 条结果，实际 %d 条: %+v", len(res), res)
	}
	r := res[0]
	if !r.Ok {
		t.Fatalf("从回收站移出应成功，实际失败: %s", r.Error)
	}
	if want := "music/a.mp3"; r.FinalPath != want {
		t.Errorf("落位路径应为 %q，实际 %q", want, r.FinalPath)
	}
	if _, err := os.Stat(filepath.Join(root, "music", "a.mp3")); err != nil {
		t.Errorf("music/a.mp3 应存在: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, TrashDirName, "a.mp3")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("回收站内的源文件应消失，实际 Lstat: %v", err)
	}
}

// TestMoveIntoTrashForbidden 验证移入回收站在 handler 层被拦截（控制者裁决：
// 403 判定用 IsUnderTrash 放在 handler，Mutator.Move 本身不做该检查）：
// destDir=".trash" → 403，且源文件原封不动。
func TestMoveIntoTrashForbidden(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "f.txt", "keep")
	h := NewHandler(roots.NewSingle(root), nilLookup, NewMutator(root), nil)

	rec := postJSON(h, "/api/files/move", `{"paths":["f.txt"],"destDir":".trash"}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("destDir=.trash 应返回 403，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	// 403 前置拦截，移动不得执行：f.txt 必须原封不动
	if _, err := os.Stat(filepath.Join(root, "f.txt")); err != nil {
		t.Errorf("f.txt 不应被移动: %v", err)
	}
}

// TestMoveResultShape 验证批量移动的逐条结果契约：
// 混合成功/失败路径时逐项返回结果，失败项带中文 error、finalPath 省略，
// 且失败不影响成功项的真实落位。
func TestMoveResultShape(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, "ok.txt", "good")
	if err := os.Mkdir(filepath.Join(root, "m"), 0o755); err != nil {
		t.Fatal(err)
	}

	res := m.Move([]string{"ok.txt", "missing.txt"}, "m")
	if len(res) != 2 {
		t.Fatalf("应返回 2 条结果，实际 %d 条: %+v", len(res), res)
	}

	// 成功项：ok=true、finalPath 为落位相对路径、error 省略
	succ := res[0]
	if succ.Src != "ok.txt" || !succ.Ok || succ.FinalPath != "m/ok.txt" || succ.Error != "" {
		t.Errorf("成功项结果不符: %+v", succ)
	}
	// 失败项：ok=false、带中文 error、finalPath 省略
	fail := res[1]
	if fail.Src != "missing.txt" || fail.Ok {
		t.Errorf("失败项应为 ok=false: %+v", fail)
	}
	if fail.FinalPath != "" {
		t.Errorf("失败项 finalPath 应省略，实际 %q", fail.FinalPath)
	}
	if !strings.Contains(fail.Error, "不存在") {
		t.Errorf("失败项 error 应为中文且含 \"不存在\"，实际 %q", fail.Error)
	}

	// 失败不影响成功项：ok.txt 已真实落位
	if _, err := os.Stat(filepath.Join(root, "m", "ok.txt")); err != nil {
		t.Errorf("ok.txt 应已移入 m/: %v", err)
	}
}

// TestRenameConflict 验证重命名撞已有目标的冲突行为（控制者裁决）：
// 冲突必须显式报错（handler 映射 409"目标名称已存在"），绝不静默覆盖目标文件
// ——静默覆盖等于系统提供真删除能力，违反设计反目标。
func TestRenameConflict(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, "a.txt", "X")
	mustWrite(t, root, "b.txt", "Y")

	// Mutator 层：rename a.txt→b.txt 撞名 → error，且两边文件均原封不动
	if _, err := m.Rename("a.txt", "b.txt"); err == nil {
		t.Fatal("重命名撞已有目标应报错，不应静默覆盖")
	}
	data, err := os.ReadFile(filepath.Join(root, "b.txt"))
	if err != nil || string(data) != "Y" {
		t.Errorf("b.txt 不应被覆盖，内容应仍为 Y，实际: %q, %v", data, err)
	}
	if _, err := os.Lstat(filepath.Join(root, "a.txt")); err != nil {
		t.Errorf("a.txt 应仍在原处: %v", err)
	}

	// Handler 层：同一冲突 → 409，错误消息与契约钉死
	h := NewHandler(roots.NewSingle(root), nilLookup, NewMutator(root), nil)
	rec := postJSON(h, "/api/files/rename", `{"path":"a.txt","newName":"b.txt"}`)
	if rec.Code != http.StatusConflict {
		t.Fatalf("rename 撞已有目标应返回 409，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var resp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("409 响应体应为 JSON 对象: %v\nbody: %s", err, rec.Body.String())
	}
	if resp["error"] != "目标名称已存在" {
		t.Errorf("409 响应 error 应为 \"目标名称已存在\"，实际: %v", resp["error"])
	}
}

// TestHandlerMutate 验证三个 POST 变更端点的端到端行为与 JSON 契约：
// mkdir 200/409；rename 200（响应含新相对路径）/400；
// move 200（逐条 MoveResult，字段名钉死）/400（穿越路径）。
func TestHandlerMutate(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, root, "f.txt", "data")
	if err := os.Mkdir(filepath.Join(root, "m"), 0o755); err != nil {
		t.Fatal(err)
	}
	h := NewHandler(roots.NewSingle(root), nilLookup, NewMutator(root), nil)

	// mkdir：首次 200，目录真实存在；重复 409
	if rec := postJSON(h, "/api/files/mkdir", `{"path":"newdir"}`); rec.Code != http.StatusOK {
		t.Fatalf("mkdir 首次应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	if info, err := os.Stat(filepath.Join(root, "newdir")); err != nil || !info.IsDir() {
		t.Fatalf("newdir 应存在且为目录: %v", err)
	}
	if rec := postJSON(h, "/api/files/mkdir", `{"path":"newdir"}`); rec.Code != http.StatusConflict {
		t.Fatalf("mkdir 重复应 409，实际 %d，body: %s", rec.Code, rec.Body.String())
	}

	// rename：200 且响应体 {"path": 新相对路径}
	rec := postJSON(h, "/api/files/rename", `{"path":"f.txt","newName":"g.txt"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("rename 应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var renamed map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &renamed); err != nil {
		t.Fatalf("rename 响应体应为 JSON 对象: %v\nbody: %s", err, rec.Body.String())
	}
	if renamed["path"] != "g.txt" {
		t.Errorf("rename 响应 path 应为 g.txt，实际: %v", renamed["path"])
	}

	// rename：newName 含 "/" → 400
	if rec := postJSON(h, "/api/files/rename", `{"path":"g.txt","newName":"a/b.txt"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("rename newName 含 / 应 400，实际 %d，body: %s", rec.Code, rec.Body.String())
	}

	// move：200 且逐条结果——用 map 反序列化钉死 MoveResult 的 JSON 字段名
	rec = postJSON(h, "/api/files/move", `{"paths":["g.txt"],"destDir":"m"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("move 应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var results []map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &results); err != nil {
		t.Fatalf("move 响应体应为 JSON 数组: %v\nbody: %s", err, rec.Body.String())
	}
	if len(results) != 1 {
		t.Fatalf("move 应返回 1 条结果，实际: %s", rec.Body.String())
	}
	item := results[0]
	if item["src"] != "g.txt" || item["ok"] != true || item["finalPath"] != "m/g.txt" {
		t.Errorf("move 结果字段不符: %v", item)
	}
	// 失败才出现的 error 字段应被 omitempty 省略
	if _, ok := item["error"]; ok {
		t.Errorf("成功项不应出现 error 字段: %v", item)
	}
	if _, err := os.Stat(filepath.Join(root, "m", "g.txt")); err != nil {
		t.Errorf("m/g.txt 应存在: %v", err)
	}

	// move：src 为穿越路径 → 整单 400（参数错误），而非逐项失败
	if rec := postJSON(h, "/api/files/move", `{"paths":["../x"],"destDir":"m"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("move 穿越路径应 400，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}
