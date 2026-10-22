package auth

import (
	"context"
	"net/http"
	"strings"

	"music-online-service/internal/httpx"
)

// ctxUserKey 是 context 中存放已认证用户名的未导出键类型。
// 采用未导出结构体类型可防止其他包伪造同名键写入 context。
type ctxUserKey struct{}

// UserFrom 从请求 context 中取回 RequireAuth 写入的已认证用户名。
// 第二个返回值表明 context 中是否存在该用户名。
func UserFrom(ctx context.Context) (string, bool) {
	user, ok := ctx.Value(ctxUserKey{}).(string)
	return user, ok
}

// RequireAuth 返回双通道鉴权中间件：
// 请求携带有效的 Authorization: Bearer <token> 头或 mos_token Cookie（任一）即可通过；
// 校验通过后将用户名写入 context 再调用 next，否则统一返回 401 {"error":"未登录"}。
func RequireAuth(secret string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 双通道取凭证：优先 Bearer 头，其次 mos_token Cookie
		token := bearerToken(r)
		if token == "" {
			if ck, err := r.Cookie("mos_token"); err == nil {
				token = ck.Value
			}
		}

		// 期望类型为 access：刷新令牌不能用于访问普通接口
		user, err := ParseToken(secret, token, TokenTypeAccess)
		if err != nil {
			// 无凭证、签名伪造、过期等所有失败情形统一返回，避免泄露失败细节
			httpx.WriteErr(w, http.StatusUnauthorized, "未登录")
			return
		}

		// 将已认证用户名注入 context，供下游处理器经 UserFrom 读取
		ctx := context.WithValue(r.Context(), ctxUserKey{}, user)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// bearerToken 从 Authorization 头中提取 Bearer token；
// 头缺失或格式不符时返回空串。
func bearerToken(r *http.Request) string {
	const prefix = "Bearer "
	auth := r.Header.Get("Authorization")
	// 用 EqualFold 兼容 "bearer" 等大小写变体（RFC 7235 认证方案不区分大小写）
	if len(auth) > len(prefix) && strings.EqualFold(auth[:len(prefix)], prefix) {
		return auth[len(prefix):]
	}
	return ""
}
