package files

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"music-online-service/internal/media"
	"music-online-service/internal/roots"
)

// nilLookup 是恒返回 nil 的 TagLookup 桩：
// 模拟"没有媒体标签服务"的场景，用于验证 media 字段的空值行为。
// 任务 11 的 CachedTagger.Lookup 才是真身。
func nilLookup(absPath string) *media.MediaInfo { return nil }

// TestListBasic 验证目录列表的核心行为：
// 目录排前、其余按名称字节序升序；size/modTime 与文件系统一致；
// 桩 lookup 恒返回 nil 时所有条目的 media 字段为 nil。
// 数据刻意与 os.ReadDir 的天然输出（按文件名字典序返回）冲突：
//   - 目录 z 的名字字典序最大，ReadDir 会把它排最后，而契约要求目录排最前；
//   - 文件 B.txt 与 a.txt 同类，字节序要求 'B'(0x42) < 'a'(0x61) 即 B.txt 在前，
//     而 ReadDir 天然输出恰好相反（a.txt 在 B.txt 前）。
//
// 因此若删掉 List 内的排序逻辑，本测试必然失败，"目录在前 + 字节序"规则被真正钉死。
func TestListBasic(t *testing.T) {
	root := t.TempDir()

	// 布置条目：目录 z/、2 字节的 B.txt、3 字节的 a.txt、5 字节的 c.mp3。
	// 创建顺序故意与期望顺序不同，验证排序由 List 自身保证。
	if err := os.Mkdir(filepath.Join(root, "z"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "B.txt"), []byte("up"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "c.mp3"), []byte("music"), 0o644); err != nil {
		t.Fatal(err)
	}

	entries, _, err := List(roots.NewSingle(root), "", nilLookup)
	if err != nil {
		t.Fatalf("列出根目录不应报错: %v", err)
	}

	// 期望顺序：目录在前，其余按名称字节序升序（B.txt 的 'B' 字节小于 a.txt 的 'a'）
	wantNames := []string{"z", "B.txt", "a.txt", "c.mp3"}
	if len(entries) != len(wantNames) {
		t.Fatalf("应返回 %d 个条目，实际 %d 个: %+v", len(wantNames), len(entries), entries)
	}
	for i, want := range wantNames {
		if entries[i].Name != want {
			t.Errorf("第 %d 个条目应为 %q，实际 %q（完整顺序: %v）", i, want, entries[i].Name, wantNames)
		}
	}

	// isDir 断言：z 是目录，其余是文件
	if !entries[0].IsDir {
		t.Error(`条目 "z" 应标记为目录`)
	}
	if entries[1].IsDir || entries[2].IsDir || entries[3].IsDir {
		t.Error(`条目 "B.txt"/"a.txt"/"c.mp3" 不应标记为目录`)
	}

	// size/modTime 断言：与 os.Stat 结果一致
	for _, name := range []string{"B.txt", "a.txt", "c.mp3"} {
		info, err := os.Stat(filepath.Join(root, name))
		if err != nil {
			t.Fatal(err)
		}
		var got *Entry
		for i := range entries {
			if entries[i].Name == name {
				got = &entries[i]
				break
			}
		}
		if got == nil {
			t.Fatalf("列表中找不到条目 %q", name)
		}
		if got.Size != info.Size() {
			t.Errorf("%q 的 size 应为 %d，实际 %d", name, info.Size(), got.Size)
		}
		if !got.ModTime.Equal(info.ModTime()) {
			t.Errorf("%q 的 modTime 应为 %v，实际 %v", name, info.ModTime(), got.ModTime)
		}
	}

	// media 断言：桩恒返回 nil，所有条目的 media 都应为 nil
	for _, e := range entries {
		if e.Media != nil {
			t.Errorf("条目 %q 的 media 应为 nil，实际: %+v", e.Name, e.Media)
		}
	}
}

// TestListHidesTrash 验证根目录列表隐藏约定回收站目录 .trash，
// 普通目录不受影响。
func TestListHidesTrash(t *testing.T) {
	root := t.TempDir()

	if err := os.Mkdir(filepath.Join(root, TrashDirName), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "x"), 0o755); err != nil {
		t.Fatal(err)
	}

	entries, _, err := List(roots.NewSingle(root), "", nilLookup)
	if err != nil {
		t.Fatalf("列出根目录不应报错: %v", err)
	}

	if len(entries) != 1 || entries[0].Name != "x" {
		t.Fatalf("根列表应只含普通目录 x，实际: %+v", entries)
	}
}

// TestListHidesTrashCaseVariants 验证根目录列表对回收站名做大小写不敏感隐藏：
// 创建 ".TRASH"（macOS 大小写不敏感 APFS 下即真实回收站目录；Linux 上是独立目录），
// 根列表同样必须隐藏它——与 IsUnderTrash 的 fail-closed 语义保持一致。
func TestListHidesTrashCaseVariants(t *testing.T) {
	root := t.TempDir()

	// 用大写变体名建目录：两种文件系统下本测试都验证 EqualFold 隐藏逻辑
	if err := os.Mkdir(filepath.Join(root, ".TRASH"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "x"), 0o755); err != nil {
		t.Fatal(err)
	}

	entries, _, err := List(roots.NewSingle(root), "", nilLookup)
	if err != nil {
		t.Fatalf("列出根目录不应报错: %v", err)
	}

	if len(entries) != 1 || entries[0].Name != "x" {
		t.Fatalf("根列表应隐藏大小写变体 .TRASH，只含普通目录 x，实际: %+v", entries)
	}
}

// TestListRejectsTrashPath 验证 rel 命中回收站（含 Clean 后落点在回收站内的写法、
// 以及 ".TRASH"/".Trash" 等大小写变体）时 List 返回 ErrTrashPath 错误——
// handler 层据此转换为 404。
func TestListRejectsTrashPath(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, TrashDirName), 0o755); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{
		TrashDirName,
		TrashDirName + "/a.mp3",
		"x/../" + TrashDirName,
		".TRASH",       // 大写变体：APFS 大小写不敏感下会打开真实回收站，必须拒绝
		".Trash/a.mp3", // 混合大小写变体的子路径，同理拒绝
	} {
		entries, _, err := List(roots.NewSingle(root), rel, nilLookup)
		if err == nil {
			t.Fatalf("List(%q) 应返回错误，实际返回条目: %+v", rel, entries)
		}
		if !errors.Is(err, ErrTrashPath) {
			t.Errorf("List(%q) 的错误应为 ErrTrashPath，实际: %v", rel, err)
		}
	}
}

// TestHandlerFiles 验证 GET /api/files 的端到端行为：
// 缺省 path 视为根目录；响应字段名与 API 契约一致（media 为 null、modTime 为 RFC3339）；
// 错误映射：回收站路径 404、穿越路径 400、不存在的目录 404。
func TestHandlerFiles(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "b.txt"), []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, TrashDirName), 0o755); err != nil {
		t.Fatal(err)
	}

	// 本文件只测 GET 浏览，不涉及变更操作，mutator 传 nil 即可
	h := NewHandler(roots.NewSingle(root), nilLookup, nil, nil)

	cases := []struct {
		name   string
		query  string // 追加在 /api/files 之后的查询串（可为空）
		status int    // 期望的 HTTP 状态码
	}{
		{name: "缺省path列出根目录", query: "", status: http.StatusOK},
		{name: "回收站路径404", query: "?path=.trash", status: http.StatusNotFound},
		{name: "回收站大小写变体404", query: "?path=.TRASH", status: http.StatusNotFound},
		{name: "穿越路径400", query: "?path=../x", status: http.StatusBadRequest},
		{name: "不存在的目录404", query: "?path=nope", status: http.StatusNotFound},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/api/files"+tc.query, nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != tc.status {
				t.Fatalf("状态码应为 %d，实际 %d，body: %s", tc.status, rec.Code, rec.Body.String())
			}
			if tc.status != http.StatusOK {
				return
			}

			// 成功响应必须是 {entries:[...], readOnly:bool} 对象，且 Content-Type 正确
			if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
				t.Errorf("Content-Type 应为 application/json，实际 %q", ct)
			}

			// 用 map 反序列化以钉住 JSON 字段名（结构体标签错了也能被发现）
			var body struct {
				Entries  []map[string]any `json:"entries"`
				ReadOnly bool             `json:"readOnly"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("响应体应为 JSON 对象: %v\nbody: %s", err, rec.Body.String())
			}
			// .trash 被隐藏，根列表应只含 a 与 b.txt；根目录位于存储根，readOnly 必须为 false
			if len(body.Entries) != 2 {
				t.Fatalf("根列表应含 2 个条目，实际 %d 个: %s", len(body.Entries), rec.Body.String())
			}
			if body.ReadOnly {
				t.Errorf("存储根目录的 readOnly 应为 false，实际响应: %s", rec.Body.String())
			}
			first := body.Entries[0]
			if first["name"] != "a" || first["isDir"] != true {
				t.Errorf("第一个条目应为目录 a，实际: %v", first)
			}

			// 契约字段齐全性检查
			for _, key := range []string{"name", "isDir", "size", "modTime", "media", "readOnly"} {
				if _, ok := first[key]; !ok {
					t.Errorf("条目缺少契约字段 %q: %v", key, first)
				}
			}

			// modTime 必须是 RFC3339 字符串
			mt, ok := first["modTime"].(string)
			if !ok {
				t.Fatalf("modTime 应为字符串，实际: %v", first["modTime"])
			}
			if _, err := time.Parse(time.RFC3339, mt); err != nil {
				t.Errorf("modTime 应为 RFC3339 格式，实际 %q: %v", mt, err)
			}

			// 桩恒返回 nil，media 字段应存在且为 null
			if v, ok := first["media"]; !ok || v != nil {
				t.Errorf("media 字段应存在且为 null，实际: %v", first["media"])
			}
		})
	}
}
