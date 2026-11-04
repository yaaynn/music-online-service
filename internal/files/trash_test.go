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

// TestTrashPreservesPath 验证移入回收站的核心落位规则：
// "music/a.mp3" → ".trash/music/a.mp3"，保留完整子路径（恢复时按原路移回即可还原结构），
// 结果逐条回显 src/finalPath，原位文件消失、落位文件内容不变。
func TestTrashPreservesPath(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, "music/a.mp3", "song")

	res := m.Trash([]string{"music/a.mp3"})
	if len(res) != 1 {
		t.Fatalf("应返回 1 条结果，实际 %d 条: %+v", len(res), res)
	}
	r := res[0]
	if !r.Ok {
		t.Fatalf("移入回收站应成功，实际失败: %s", r.Error)
	}
	if want := ".trash/music/a.mp3"; r.FinalPath != want {
		t.Errorf("落位路径应为 %q，实际 %q", want, r.FinalPath)
	}
	if r.Src != "music/a.mp3" {
		t.Errorf("结果应回显 src=%q，实际 %q", "music/a.mp3", r.Src)
	}

	// 落位存在且内容不变；原位消失
	data, err := os.ReadFile(filepath.Join(root, ".trash", "music", "a.mp3"))
	if err != nil || string(data) != "song" {
		t.Errorf(".trash/music/a.mp3 应存在且内容不变，实际: %q, %v", data, err)
	}
	if _, err := os.Lstat(filepath.Join(root, "music", "a.mp3")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("原位文件应消失，实际 Lstat: %v", err)
	}
}

// TestTrashConflictSuffix 验证移入回收站的同名冲突规则（与 move 一致）：
// 对同名文件连续 trash 两次（中间重建原文件），第二次自动落位
// ".trash/music/a (1).mp3"，绝不覆盖第一次的存档——回收站若覆盖即真删除。
func TestTrashConflictSuffix(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, "music/a.mp3", "first")

	// 第一次移入：正常落位 .trash/music/a.mp3
	res := m.Trash([]string{"music/a.mp3"})
	if len(res) != 1 || !res[0].Ok || res[0].FinalPath != ".trash/music/a.mp3" {
		t.Fatalf("第一次移入应落位 .trash/music/a.mp3: %+v", res)
	}

	// 中间重建原文件（同名同路径）
	mustWrite(t, root, "music/a.mp3", "second")

	// 第二次移入：撞回收站内已有同名 → 自动追加 " (1)" 后缀
	res = m.Trash([]string{"music/a.mp3"})
	if len(res) != 1 {
		t.Fatalf("应返回 1 条结果，实际 %d 条: %+v", len(res), res)
	}
	if !res[0].Ok {
		t.Fatalf("第二次移入应成功，实际失败: %s", res[0].Error)
	}
	if want := ".trash/music/a (1).mp3"; res[0].FinalPath != want {
		t.Errorf("第二次落位应为 %q，实际 %q", want, res[0].FinalPath)
	}

	// 两个存档都在且内容各自正确：绝不覆盖
	data, err := os.ReadFile(filepath.Join(root, ".trash", "music", "a.mp3"))
	if err != nil || string(data) != "first" {
		t.Errorf("首次存档不应被覆盖，实际: %q, %v", data, err)
	}
	data, err = os.ReadFile(filepath.Join(root, ".trash", "music", "a (1).mp3"))
	if err != nil || string(data) != "second" {
		t.Errorf("第二次存档内容应为 second，实际: %q, %v", data, err)
	}
}

// TestTrashRejectsTrashSrc 验证回收站内的路径不可再次移入回收站：
// Mutator 层逐条 ok:false + 中文错误"禁止移入回收站"，源原封不动；
// handler 层把"已位于回收站内"的 trash 请求整单前置拦截为 403，不得部分执行。
func TestTrashRejectsTrashSrc(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, TrashDirName+"/a", "kept")

	// Mutator 层：.trash/a → 逐条失败
	res := m.Trash([]string{TrashDirName + "/a"})
	if len(res) != 1 {
		t.Fatalf("应返回 1 条结果，实际 %d 条: %+v", len(res), res)
	}
	if res[0].Ok {
		t.Fatalf("回收站内的路径移入回收站应失败: %+v", res[0])
	}
	if !strings.Contains(res[0].Error, "禁止移入回收站") {
		t.Errorf("错误应含\"禁止移入回收站\"，实际 %q", res[0].Error)
	}
	if _, err := os.Stat(filepath.Join(root, TrashDirName, "a")); err != nil {
		t.Errorf("回收站内的源不应被挪动: %v", err)
	}

	// Mutator 层：回收站根自身同样命中 IsUnderTrash → 逐条失败
	res = m.Trash([]string{TrashDirName})
	if res[0].Ok || !strings.Contains(res[0].Error, "禁止移入回收站") {
		t.Errorf("回收站根移入回收站应失败: %+v", res[0])
	}

	// Handler 层：已位于回收站内的路径 → 403
	h := NewHandler(roots.NewSingle(root), nilLookup, NewMutator(root), nil)
	rec := postJSON(h, "/api/files/trash", `{"paths":[".trash/a"]}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("回收站内路径 trash 应返回 403，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
}

// TestTrashListRoot 验证 GET /api/trash 的端到端行为：
// .trash 不存在 → 200 空数组（契约要求 [] 而非 null/404：空回收站是常态非错误）；
// 存在条目 → 返回 Entry 数组（字段契约与 /api/files 一致）。
func TestTrashListRoot(t *testing.T) {
	root := t.TempDir()
	// 仅测浏览，不涉及变更操作，mutator 传 nil 即可
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, nil)

	// 场景一：.trash 尚不存在 → 200 []
	req := httptest.NewRequest(http.MethodGet, "/api/trash?path=", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf(".trash 不存在时应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	var arr []map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &arr); err != nil {
		t.Fatalf("响应体应为 JSON 数组: %v\nbody: %s", err, rec.Body.String())
	}
	if arr == nil || len(arr) != 0 {
		t.Fatalf("空回收站应返回 []（非 null），实际: %s", rec.Body.String())
	}

	// 场景二：回收站内有条目 → 返回 Entry 数组
	mustWrite(t, root, TrashDirName+"/gone.mp3", "x")
	req = httptest.NewRequest(http.MethodGet, "/api/trash?path=", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("存在条目时应 200，实际 %d，body: %s", rec.Code, rec.Body.String())
	}
	arr = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &arr); err != nil {
		t.Fatalf("响应体应为 JSON 数组: %v\nbody: %s", err, rec.Body.String())
	}
	if len(arr) != 1 {
		t.Fatalf("应返回 1 个条目，实际 %d 个: %s", len(arr), rec.Body.String())
	}
	first := arr[0]
	if first["name"] != "gone.mp3" || first["isDir"] != false {
		t.Errorf("条目应为文件 gone.mp3，实际: %v", first)
	}
	// 契约字段齐全性检查（与 /api/files 的 Entry 形态一致）
	for _, key := range []string{"name", "isDir", "size", "modTime", "media"} {
		if _, ok := first[key]; !ok {
			t.Errorf("条目缺少契约字段 %q: %v", key, first)
		}
	}
}

// TestRestoreViaMove 端到端验证回收站闭环：
// Trash 移入 + 任务 6 的 Move 移出恢复，两者共用 moveOne/nextFreePath，
// 构成"软删除—恢复"的完整链路，落位路径前后互为镜像。
func TestRestoreViaMove(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, "music/a.mp3", "song")

	// 移入回收站：落位 .trash/music/a.mp3
	res := m.Trash([]string{"music/a.mp3"})
	if len(res) != 1 || !res[0].Ok {
		t.Fatalf("移入回收站应成功: %+v", res)
	}

	// 恢复：把 .trash/music/a.mp3 移回 music/（music 目录仍在，仅文件曾被移走）
	res = m.Move([]string{TrashDirName + "/music/a.mp3"}, "music")
	if len(res) != 1 || !res[0].Ok {
		t.Fatalf("恢复移动应成功: %+v", res)
	}
	if want := "music/a.mp3"; res[0].FinalPath != want {
		t.Errorf("恢复落位应为 %q，实际 %q", want, res[0].FinalPath)
	}
	// 原位恢复：文件回到 music/a.mp3 且内容不变，回收站内副本消失
	data, err := os.ReadFile(filepath.Join(root, "music", "a.mp3"))
	if err != nil || string(data) != "song" {
		t.Errorf("music/a.mp3 应恢复且内容不变，实际: %q, %v", data, err)
	}
	if _, err := os.Lstat(filepath.Join(root, TrashDirName, "music", "a.mp3")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("回收站内的源应消失，实际 Lstat: %v", err)
	}
}

// TestTrashRootForbiddenAsObject 钉死控制者裁决：回收站目录本身不可作为
// Move/Rename/Trash 的操作对象（handler 400）——否则可把回收站整体改名/挪走，
// 回收站隔离即告失守；而 ".trash/xxx" 的移动（恢复场景）保持合法。
func TestTrashRootForbiddenAsObject(t *testing.T) {
	root := t.TempDir()
	m := NewMutator(root)
	mustWrite(t, root, TrashDirName+"/inner.txt", "keep")
	mustWrite(t, root, "f.txt", "x")
	if err := os.Mkdir(filepath.Join(root, "m"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Mutator 层：rename 回收站根 → ErrInvalidPath（handler 据此映射 400）
	if _, err := m.Rename(TrashDirName, "t"); !errors.Is(err, ErrInvalidPath) {
		t.Errorf("rename 回收站根应包裹 ErrInvalidPath，实际: %v", err)
	}

	// Mutator 层：move src=回收站根 → 逐条失败，错误为"路径非法"文案
	res := m.Move([]string{TrashDirName}, "m")
	if len(res) != 1 || res[0].Ok || !strings.Contains(res[0].Error, ErrInvalidPath.Error()) {
		t.Errorf("move 回收站根应逐条失败且错误为路径非法: %+v", res)
	}
	// 回收站根必须原封不动：inner.txt 仍在回收站内
	if _, err := os.Stat(filepath.Join(root, TrashDirName, "inner.txt")); err != nil {
		t.Errorf("回收站内容不应被挪动: %v", err)
	}

	// Handler 层：move / rename / trash 三端点对回收站根（含大小写变体）一律 400
	h := NewHandler(roots.NewSingle(root), nilLookup, NewMutator(root), nil)
	cases := []struct{ name, path, body string }{
		{name: "move src 为回收站根", path: "/api/files/move", body: `{"paths":[".trash"],"destDir":"m"}`},
		{name: "rename 回收站根", path: "/api/files/rename", body: `{"path":".trash","newName":"t"}`},
		{name: "trash 回收站根", path: "/api/files/trash", body: `{"paths":[".trash"]}`},
		{name: "trash 回收站根大写变体", path: "/api/files/trash", body: `{"paths":[".TRASH"]}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := postJSON(h, tc.path, tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("应返回 400，实际 %d，body: %s", rec.Code, rec.Body.String())
			}
		})
	}

	// 对照组：".trash/xxx" 的 move（恢复）保持合法（控制者裁决的另一面）
	res = m.Move([]string{TrashDirName + "/inner.txt"}, "m")
	if len(res) != 1 || !res[0].Ok || res[0].FinalPath != "m/inner.txt" {
		t.Errorf(".trash/inner.txt 的恢复移动应成功: %+v", res)
	}
}
