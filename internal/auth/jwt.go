package auth

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// 令牌类型常量：写入 JWT 的 typ 声明，用于区分访问令牌与刷新令牌，
// 防止刷新令牌被直接当作访问令牌使用（反之亦然）。
const (
	TokenTypeAccess  = "access"
	TokenTypeRefresh = "refresh"
)

// Claims 是自定义 JWT 载荷：在标准声明（sub/exp/jti）之外增加令牌类型 typ。
// jti 为每次签发都不同的随机 ID，便于日志排查与将来按令牌撤销。
type Claims struct {
	Type string `json:"typ"`
	jwt.RegisteredClaims
}

// IssueToken 使用 HS256 为 username 签发有效期为 ttl、类型为 tokenType 的 JWT。
// 每次签发都会生成新的随机 jti，因此轮换后的令牌即使载荷相同也不会重复。
func IssueToken(secret, username string, ttl time.Duration, tokenType string) (string, error) {
	id, err := randomTokenID()
	if err != nil {
		return "", err
	}

	claims := Claims{
		Type: tokenType,
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   username,
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(ttl)),
			ID:        id,
		},
	}

	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString([]byte(secret))
	if err != nil {
		return "", fmt.Errorf("签发 JWT: %w", err)
	}
	return signed, nil
}

// ParseToken 校验并解析 JWT，返回其 sub 声明（即用户名）。
// 仅接受 HS256 签名（防 alg 混淆攻击），且令牌类型必须与 expectedType 一致；
// 过期、签名不匹配或类型不符的 token 一律报错。
func ParseToken(secret, token, expectedType string) (string, error) {
	// keyFunc 返回验签密钥；WithValidMethods 将算法白名单锁定为 HS256
	parsed, err := jwt.ParseWithClaims(token, &Claims{}, func(t *jwt.Token) (any, error) {
		return []byte(secret), nil
	}, jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}))
	if err != nil {
		return "", fmt.Errorf("解析 JWT: %w", err)
	}

	claims, ok := parsed.Claims.(*Claims)
	if !ok {
		return "", fmt.Errorf("解析 JWT: 载荷类型异常")
	}
	// 类型不符（例如拿刷新令牌访问普通接口）一律视为无效凭证
	if claims.Type != expectedType {
		return "", fmt.Errorf("解析 JWT: 令牌类型应为 %s，实际 %q", expectedType, claims.Type)
	}

	// 提取 sub 声明；缺失时 GetSubject 返回错误
	sub, err := claims.GetSubject()
	if err != nil {
		return "", fmt.Errorf("读取 JWT sub 声明: %w", err)
	}
	return sub, nil
}

// randomTokenID 生成 16 字节密码学随机数的 32 位 hex 字符串，作为 JWT 的 jti。
func randomTokenID() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("生成令牌 ID: %w", err)
	}
	return hex.EncodeToString(buf), nil
}
