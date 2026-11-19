package files

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"music-online-service/internal/roots"
)

// readOnlyFixture 构造「存储根 + 一个只读库」的测试布局：
// 存储根含 local/ 目录与 a.mp3；只读库 music-lib 含 album/1.mp3。
func readOnlyFixture(t *testing.T) (storage, lib string, layout *roots.Layout) {
	t.Helper()

	storage = t.TempDir()
	lib = t.TempDir()
	if err := os.Mkdir(filepath.Join(storage, "local"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(storage, "a.mp3"), []byte("storage"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(lib, "album"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lib, "album", "1.mp3"), []byte("library"), 0o644); err != nil {
		t.Fatal(err)
	}

	layout = roots.New(storage, []roots.Library{{Name: "音乐库", Path: lib}})
	return storage, lib, layout
}

// TestListWithReadOnlyMount 验证目录列表的多根语义：
//   - 存储根列表追加只读库的虚拟顶层目录（标记 readOnly=true），readOnly 返回 false；
//   - 只读库及其子目录列表的条目全部 readOnly=true，readOnly 返回 true；
//   - 库内条目仍正常返回，供前端播放/下载。
func TestListWithReadOnlyMount(t *testing.T) {
	_, _, layout := readOnlyFixture(t)

	// 存储根列表：local、音乐库（目录在前，按名称字节序），再是 a.mp3
	entries, readOnly, err := List(layout, "", nilLookup)
	if err != nil {
		t.Fatalf("列出存储根不应报错: %v", err)
	}
	if readOnly {
		t.Error("存储根的 readOnly 应为 false")
	}
	if len(entries) != 3 {
		t.Fatalf("存储根应含 3 个条目（local、音乐库、a.mp3），实际: %+v", entries)
	}
	if entries[0].Name != "local" || entries[0].ReadOnly {
		t.Errorf("存储根条目 local 应为可写目录，实际: %+v", entries[0])
	}
	if entries[1].Name != "音乐库" || !entries[1].IsDir || !entries[1].ReadOnly || !entries[1].Mount {
		t.Errorf("只读库应作为顶层目录挂载并标记只读与挂载根，实际: %+v", entries[1])
	}
	if entries[0].Mount {
		t.Errorf("存储根内的普通目录不应标记为挂载根，实际: %+v", entries[0])
	}
	if entries[2].Name != "a.mp3" || entries[2].ReadOnly {
		t.Errorf("存储根文件 a.mp3 应标记为可写，实际: %+v", entries[2])
	}

	// 只读库根列表：只含 album，且整体与条目均标记只读
	entries, readOnly, err = List(layout, "音乐库", nilLookup)
	if err != nil {
		t.Fatalf("列出只读库根不应报错: %v", err)
	}
	if !readOnly {
		t.Error("只读库根的 readOnly 应为 true")
	}
	if len(entries) != 1 || entries[0].Name != "album" || !entries[0].ReadOnly {
		t.Fatalf("只读库根应只含只读目录 album，实际: %+v", entries)
	}

	// 只读库子目录：文件条目同样标记只读
	entries, readOnly, err = List(layout, "音乐库/album", nilLookup)
	if err != nil {
		t.Fatalf("列出只读库子目录不应报错: %v", err)
	}
	if !readOnly {
		t.Error("只读库子目录的 readOnly 应为 true")
	}
	if len(entries) != 1 || entries[0].Name != "1.mp3" || !entries[0].ReadOnly {
		t.Fatalf("只读库子目录应含只读文件 1.mp3，实际: %+v", entries)
	}
}

// TestListReadOnlyMountHidesStorageCollision 验证运行期存储根出现与只读库同名的条目时，
// 列表以只读库虚拟目录为准且只出现一次（配置层已禁止该冲突，此处是运行期兜底）。
func TestListReadOnlyMountHidesStorageCollision(t *testing.T) {
	storage, _, layout := readOnlyFixture(t)
	// 外部直接在存储根创建同名目录，模拟运行期绕过配置校验的改动
	if err := os.Mkdir(filepath.Join(storage, "音乐库"), 0o755); err != nil {
		t.Fatal(err)
	}

	entries, _, err := List(layout, "", nilLookup)
	if err != nil {
		t.Fatalf("列出存储根不应报错: %v", err)
	}

	var mounts int
	for _, e := range entries {
		if e.Name == "音乐库" {
			mounts++
			if !e.ReadOnly {
				t.Errorf("同名条目应让位于只读库，实际: %+v", e)
			}
		}
	}
	if mounts != 1 {
		t.Fatalf("同名条目应只出现一次，实际 %d 次: %+v", mounts, entries)
	}
}

// TestHandlerReadOnlyBrowse 验证 GET /api/files 对只读库返回 readOnly=true，
// 且顶层挂载条目带 readOnly=true，供前端隐藏写操作。
func TestHandlerReadOnlyBrowse(t *testing.T) {
	_, _, layout := readOnlyFixture(t)
	h := NewHandler(layout, nilLookup, nil, nil)

	// 根列表：找到只读库挂载条目并校验 readOnly 字段
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/files", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("根列表状态码应为 200，实际 %d: %s", rec.Code, rec.Body.String())
	}

	var root struct {
		Entries  []Entry `json:"entries"`
		ReadOnly bool    `json:"readOnly"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &root); err != nil {
		t.Fatalf("解析根列表响应失败: %v\nbody: %s", err, rec.Body.String())
	}
	if root.ReadOnly {
		t.Error("存储根响应的 readOnly 应为 false")
	}
	var mount *Entry
	for i := range root.Entries {
		if root.Entries[i].Name == "音乐库" {
			mount = &root.Entries[i]
			break
		}
	}
	if mount == nil || !mount.IsDir || !mount.ReadOnly || !mount.Mount {
		t.Fatalf("根列表应含只读库挂载目录（readOnly+mount），实际: %+v", root.Entries)
	}

	// 库内列表：readOnly 必须为 true
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/files?path="+url.QueryEscape("音乐库"), nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("只读库列表状态码应为 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Entries  []Entry `json:"entries"`
		ReadOnly bool    `json:"readOnly"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析只读库响应失败: %v\nbody: %s", err, rec.Body.String())
	}
	if !body.ReadOnly {
		t.Errorf("只读库列表响应的 readOnly 应为 true: %s", rec.Body.String())
	}
	if len(body.Entries) != 1 || !body.Entries[0].ReadOnly {
		t.Errorf("只读库列表条目应标记只读，实际: %+v", body.Entries)
	}
}

// TestHandlerReadOnlyAllowsMutations 验证只读库内允许全部修改操作：
// 只读库仅限制上传，库内的新建/重命名/移动/删除与其他目录一致。
func TestHandlerReadOnlyAllowsMutations(t *testing.T) {
	storage, lib, layout := readOnlyFixture(t)
	// 变更器必须注入布局，才能把「音乐库/...」解析到库的物理根
	mutator := NewMutatorWithLayout(layout)
	h := NewHandler(layout, nilLookup, mutator, nil)

	// 库内新建目录
	rec := postJSON(h, "/api/files/mkdir", `{"path":"音乐库/new"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("mkdir 只读库应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if info, err := os.Stat(filepath.Join(lib, "new")); err != nil || !info.IsDir() {
		t.Fatalf("库内应出现新建目录: %v", err)
	}

	// 库内重命名
	rec = postJSON(h, "/api/files/rename", `{"path":"音乐库/album/1.mp3","newName":"2.mp3"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("rename 只读库文件应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(lib, "album", "2.mp3")); err != nil {
		t.Fatalf("重命名后库内应出现新文件: %v", err)
	}

	// 从库内移动到存储根目录：跨目录（可能跨盘）移动应成功
	if err := os.Mkdir(filepath.Join(storage, "dest"), 0o755); err != nil {
		t.Fatal(err)
	}
	rec = postJSON(h, "/api/files/move", `{"paths":["音乐库/album/2.mp3"],"destDir":"dest"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("move 只读库文件应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var moved []MoveResult
	if err := json.Unmarshal(rec.Body.Bytes(), &moved); err != nil || len(moved) != 1 || !moved[0].Ok {
		t.Fatalf("库内文件应成功移出: %v body: %s", err, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(storage, "dest", "2.mp3")); err != nil {
		t.Fatalf("移动后存储根目标应存在: %v", err)
	}

	// 从库内移入回收站（软删除）
	if err := os.WriteFile(filepath.Join(lib, "album", "3.mp3"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	rec = postJSON(h, "/api/files/trash", `{"paths":["音乐库/album/3.mp3"]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("trash 只读库文件应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(storage, ".trash", "音乐库", "album", "3.mp3")); err != nil {
		t.Fatalf("库内文件应移入回收站: %v", err)
	}
}

// TestHandlerMountRootProtected 验证只读库的挂载根不可重命名/移动/删除：
// 挂载根是虚拟顶层目录的入口，操作它等于把整库从虚拟路径空间摘除。
func TestHandlerMountRootProtected(t *testing.T) {
	_, lib, layout := readOnlyFixture(t)
	h := NewHandler(layout, nilLookup, NewMutatorWithLayout(layout), nil)

	rec := postJSON(h, "/api/files/rename", `{"path":"音乐库","newName":"改名"}`)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("重命名挂载根应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}

	rec = postJSON(h, "/api/files/move", `{"paths":["音乐库"],"destDir":"local"}`)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("移动挂载根应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}

	rec = postJSON(h, "/api/files/trash", `{"paths":["音乐库"]}`)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("移入回收站挂载根应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 三次操作均未触碰库的物理根
	if _, err := os.Stat(filepath.Join(lib, "album", "1.mp3")); err != nil {
		t.Errorf("挂载根应保持不变: %v", err)
	}
}

// TestHandlerUploadsRejectReadOnly 验证上传仍被只读库拒绝：
// init 与 complete 覆盖路径两条入口都必须 403。
func TestHandlerUploadsRejectReadOnly(t *testing.T) {
	storage, lib, layout := readOnlyFixture(t)
	uploads := NewUploadManager(storage, t.TempDir())
	h := NewHandler(layout, nilLookup, NewMutatorWithLayout(layout), uploads)

	rec := postJSON(h, "/api/upload/init", `{"path":"音乐库","filename":"x.mp3","totalChunks":1}`)
	if rec.Code != http.StatusForbidden {
		t.Errorf("upload init 到只读库应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 先以存储根建会话，再用 complete 的 path 覆盖到只读库：同样 403
	rec = postJSON(h, "/api/upload/init", `{"path":"","filename":"ok.mp3","totalChunks":1}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("存储根 init 应成功，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var initResp struct {
		UploadID string `json:"uploadId"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &initResp); err != nil || initResp.UploadID == "" {
		t.Fatalf("解析 uploadId 失败: %v body: %s", err, rec.Body.String())
	}
	rec = postJSON(h, "/api/upload/complete", `{"uploadId":"`+initResp.UploadID+`","path":"音乐库"}`)
	if rec.Code != http.StatusForbidden {
		t.Errorf("upload complete 覆盖到只读库应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 上传未在库内留下任何文件
	if _, err := os.Stat(filepath.Join(lib, "ok.mp3")); !os.IsNotExist(err) {
		t.Errorf("只读库不应出现上传文件，stat err: %v", err)
	}
}

// TestHandlerReadOnlyAllowsDownload 验证只读库内文件可以正常下载（只读操作放行）。
func TestHandlerReadOnlyAllowsDownload(t *testing.T) {
	_, _, layout := readOnlyFixture(t)
	h := NewHandler(layout, nilLookup, nil, nil)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/files/download?path="+url.QueryEscape("音乐库/album/1.mp3"), nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("下载只读库文件应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if rec.Body.String() != "library" {
		t.Errorf("下载内容应为库内文件内容，实际 %q", rec.Body.String())
	}
}
