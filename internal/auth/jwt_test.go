package auth

import (
	"testing"
	"time"
)

// TestIssueAndParse 验证 JWT 签发与解析的三条核心路径：
// 正常签发后可解析出同一用户名；篡改 token 解析失败；过期 token 解析失败。
func TestIssueAndParse(t *testing.T) {
	const secret = "test-secret"

	// 正常签发并解析：应还原出同一用户名
	token, err := IssueToken(secret, "alice", 5*time.Minute)
	if err != nil {
		t.Fatalf("IssueToken: %v", err)
	}
	got, err := ParseToken(secret, token)
	if err != nil {
		t.Fatalf("ParseToken(有效token): %v", err)
	}
	if got != "alice" {
		t.Fatalf("ParseToken 应返回 alice，实际 %q", got)
	}

	// 篡改 token：翻转 token 中段的一个字符后必须解析失败
	b := []byte(token)
	i := len(b) / 2
	if b[i] == 'A' {
		b[i] = 'B'
	} else {
		b[i] = 'A'
	}
	if _, err := ParseToken(secret, string(b)); err == nil {
		t.Fatal("ParseToken(篡改token) 应返回 error，实际为 nil")
	}

	// 过期 token：ttl 为负即已过期，解析必须失败
	expired, err := IssueToken(secret, "alice", -time.Minute)
	if err != nil {
		t.Fatalf("IssueToken(过期): %v", err)
	}
	if _, err := ParseToken(secret, expired); err == nil {
		t.Fatal("ParseToken(过期token) 应返回 error，实际为 nil")
	}
}
