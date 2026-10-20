package auth

import (
	"errors"
	"path/filepath"
	"testing"
)

// openTestStore 基于临时目录创建一个测试用 Store，测试结束后自动清理。
// 使用真实文件库（而非 :memory:），同时覆盖 OpenStore 建表与目录创建的路径。
func openTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := OpenStore(filepath.Join(t.TempDir(), "users.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	return s
}

// TestAddAndVerify 验证：添加用户后，正确密码通过校验，错误密码被拒绝。
func TestAddAndVerify(t *testing.T) {
	s := openTestStore(t)

	// 添加用户 alice
	if err := s.AddUser("alice", "pw123456"); err != nil {
		t.Fatalf("AddUser(alice): %v", err)
	}

	// 正确密码应校验通过
	ok, err := s.Verify("alice", "pw123456")
	if err != nil {
		t.Fatalf("Verify(alice, 正确密码): %v", err)
	}
	if !ok {
		t.Fatal("Verify(alice, pw123456) 应为 true，实际为 false")
	}

	// 错误密码应被拒绝
	ok, err = s.Verify("alice", "wrong")
	if err != nil {
		t.Fatalf("Verify(alice, 错误密码): %v", err)
	}
	if ok {
		t.Fatal("Verify(alice, wrong) 应为 false，实际为 true")
	}
}

// TestAuthenticate 验证登录路径的 Authenticate 语义：
// 正确口令返回 nil；口令错误与用户不存在均返回同一哨兵错误 ErrInvalidCredentials
// （两者不可区分原因），且错误非 nil 满足"任何失败都返回错误"的契约。
func TestAuthenticate(t *testing.T) {
	s := openTestStore(t)

	if err := s.AddUser("alice", "pw123456"); err != nil {
		t.Fatalf("AddUser(alice): %v", err)
	}

	// 正确口令应通过
	if err := s.Authenticate("alice", "pw123456"); err != nil {
		t.Fatalf("Authenticate(alice, 正确密码) 应为 nil，实际: %v", err)
	}

	// 口令错误应返回 ErrInvalidCredentials
	if err := s.Authenticate("alice", "wrong-pass"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("Authenticate(alice, 错误密码) 应返回 ErrInvalidCredentials，实际: %v", err)
	}

	// 用户不存在也应返回相同的 ErrInvalidCredentials（与口令错误不可区分）
	if err := s.Authenticate("nobody", "pw123456"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("Authenticate(nobody) 应返回 ErrInvalidCredentials，实际: %v", err)
	}
}

// TestDuplicateUser 验证：重复添加同名用户必须返回 error。
func TestDuplicateUser(t *testing.T) {
	s := openTestStore(t)

	// 第一次添加应成功
	if err := s.AddUser("alice", "pw123456"); err != nil {
		t.Fatalf("首次 AddUser(alice): %v", err)
	}

	// 第二次添加同名用户应返回 error
	if err := s.AddUser("alice", "other123456"); err == nil {
		t.Fatal("重复 AddUser(alice) 应返回 error，实际为 nil")
	}
}

// TestUnknownUser 验证：查询不存在的用户时返回 false 且不报错。
func TestUnknownUser(t *testing.T) {
	s := openTestStore(t)

	ok, err := s.Verify("nobody", "x")
	if err != nil {
		t.Fatalf("Verify(nobody) 不应返回 error，实际: %v", err)
	}
	if ok {
		t.Fatal("Verify(nobody, x) 应为 false，实际为 true")
	}
}
