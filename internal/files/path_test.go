package files

import (
	"path/filepath"
	"strings"
	"testing"
)

// TestResolve 表驱动验证 Resolve 的合法与非法输入。
// 关键安全断言：任何解析结果都必须位于 root 之内（以 root 为前缀），
// 这是后续所有文件接口防路径穿越的唯一守门逻辑。
func TestResolve(t *testing.T) {
	// root 使用临时目录，测试结束后自动清理
	root := t.TempDir()

	tests := []struct {
		name    string
		rel     string // 用户提供的相对路径
		want    string // 期望的解析结果；wantErr 为 true 时忽略
		wantErr bool   // 是否期望返回 error
	}{
		{name: "空路径返回根目录", rel: "", want: root},
		{name: "普通相对路径", rel: "a/./b", want: filepath.Join(root, "a", "b")},
		{name: "上级目录穿越", rel: "../x", wantErr: true},
		{name: "绝对路径拒绝", rel: "/etc/passwd", wantErr: true},
		{name: "多层穿越", rel: "a/../../x", wantErr: true},
		{name: "纯点穿越", rel: "..", wantErr: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Resolve(root, tt.rel)

			if tt.wantErr {
				// 非法输入必须返回 error，且不得给出结果
				if err == nil {
					t.Fatalf("rel=%q 应返回 error，实际返回结果: %q", tt.rel, got)
				}
				return
			}

			if err != nil {
				t.Fatalf("rel=%q 不应返回 error，实际: %v", tt.rel, err)
			}

			// 关键断言：结果路径必须以 root 为前缀
			if !strings.HasPrefix(got, root) {
				t.Fatalf("结果 %q 必须以 root %q 为前缀", got, root)
			}
			if got != tt.want {
				t.Fatalf("结果应为 %q，实际: %q", tt.want, got)
			}
		})
	}
}

// TestIsUnderTrash 验证：仅当 rel 为回收站目录本身或位于其下时返回 true。
// 输入会先经 filepath.Clean，因此含 ".." 的写法若实际落点在回收站内也返回 true。
// 比较为大小写不敏感（strings.EqualFold）：macOS 默认 APFS 大小写不敏感，
// ".TRASH" 与 ".trash" 是同一真实目录，按字节精确比较会绕过回收站隔离（fail-closed）。
func TestIsUnderTrash(t *testing.T) {
	tests := []struct {
		rel  string // 待判断的相对路径
		want bool   // 期望结果
	}{
		{".trash", true},        // 回收站目录本身
		{".trash/a", true},      // 回收站内的内容
		{".TRASH", true},        // 大写变体：APFS 大小写不敏感下与回收站是同一目录，必须拦截
		{".Trash/x", true},      // 混合大小写变体的子路径，同理拦截
		{".trashx", false},      // 仅前缀相似，不是回收站
		{".TRASHX", false},      // 大写变体的"前缀相似"同样不得误判（EqualFold 回归）
		{"a/.trash", false},     // 嵌套在普通目录下的同名目录不算
		{"a/../.trash", true},   // Clean 后落点为回收站本身，不得成为绕过缺口
		{"a/../.trash/x", true}, // Clean 后落点为回收站内部，同理
	}

	for _, tt := range tests {
		if got := IsUnderTrash(tt.rel); got != tt.want {
			t.Errorf("IsUnderTrash(%q) 应为 %v，实际: %v", tt.rel, tt.want, got)
		}
	}
}
