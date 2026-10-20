package auth

import (
	"fmt"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// IssueToken 使用 HS256 为 username 签发有效期为 ttl 的 JWT。
// claims 仅包含最小化字段：sub（用户名）与 exp（过期时间），
// 由调用方（登录处理器）持有 secret 与 ttl。
func IssueToken(secret, username string, ttl time.Duration) (string, error) {
	claims := jwt.RegisteredClaims{
		Subject:   username,
		ExpiresAt: jwt.NewNumericDate(time.Now().Add(ttl)),
	}

	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString([]byte(secret))
	if err != nil {
		return "", fmt.Errorf("签发 JWT: %w", err)
	}
	return signed, nil
}

// ParseToken 校验并解析 JWT，返回其 sub 声明（即用户名）。
// 仅接受 HS256 签名（防 alg 混淆攻击），过期或签名不匹配的 token 一律报错。
func ParseToken(secret, token string) (string, error) {
	// keyFunc 返回验签密钥；WithValidMethods 将算法白名单锁定为 HS256
	parsed, err := jwt.Parse(token, func(t *jwt.Token) (any, error) {
		return []byte(secret), nil
	}, jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}))
	if err != nil {
		return "", fmt.Errorf("解析 JWT: %w", err)
	}

	// 提取 sub 声明；缺失时 GetSubject 返回错误
	sub, err := parsed.Claims.GetSubject()
	if err != nil {
		return "", fmt.Errorf("读取 JWT sub 声明: %w", err)
	}
	return sub, nil
}
