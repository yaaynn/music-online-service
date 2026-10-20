package auth

import (
	"net/http"
	"time"

	"golang.org/x/crypto/bcrypt"

	"music-online-service/internal/httpx"
)

// dummyBcryptHash 是登录失败分支用于 dummy 比较的固定 bcrypt 哈希（对应明文无意义）。
// 让"用户不存在"与"口令错误"两类失败分支的耗时一致，抹平时序差、防止用户枚举。
const dummyBcryptHash = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy"

// loginRequest 是登录接口的请求体结构。
type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// loginResponse 是登录接口的响应体结构。
type loginResponse struct {
	Token    string `json:"token"`
	Username string `json:"username"`
}

// meResponse 是 /api/auth/me 的响应体结构。
type meResponse struct {
	Username string `json:"username"`
}

// NewHandler 创建认证路由处理器，注册（均带 /api 前缀）：
// POST /api/auth/login  登录：校验口令，签发 JWT 并经 HttpOnly Cookie 下发；
// POST /api/auth/logout 登出：将 mos_token Cookie 置空并立即过期（JWT 无状态，服务端不记黑名单）；
// GET  /api/auth/me     当前用户：受 RequireAuth 保护，回显已认证用户名。
func NewHandler(store *Store, secret string, ttl time.Duration) http.Handler {
	mux := http.NewServeMux()

	// 登录
	mux.HandleFunc("POST /api/auth/login", func(w http.ResponseWriter, r *http.Request) {
		var req loginRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体应为 JSON")
			return
		}

		ok, err := store.Verify(req.Username, req.Password)
		if err != nil {
			// 存储层故障属服务器内部错误，不区分用户名/密码细节
			httpx.WriteErr(w, http.StatusInternalServerError, "登录失败")
			return
		}
		if !ok {
			// 失败分支统一补一次 dummy bcrypt 比较，使"用户不存在"与"口令错误"耗时一致
			_ = bcrypt.CompareHashAndPassword([]byte(dummyBcryptHash), []byte(req.Password))
			httpx.WriteErr(w, http.StatusUnauthorized, "用户名或密码错误")
			return
		}

		token, err := IssueToken(secret, req.Username, ttl)
		if err != nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "登录失败")
			return
		}

		// 经 HttpOnly Cookie 下发 token，浏览器端免手动携带 Authorization 头；
		// 第一期部署在局域网 HTTP 环境，故不设置 Secure
		http.SetCookie(w, &http.Cookie{
			Name:     "mos_token",
			Value:    token,
			Path:     "/",
			MaxAge:   int(ttl / time.Second),
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
		})
		httpx.WriteJSON(w, http.StatusOK, loginResponse{Token: token, Username: req.Username})
	})

	// 登出：无需校验登录态，直接下发立即过期的空 Cookie 清除浏览器端凭证
	mux.HandleFunc("POST /api/auth/logout", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{
			Name:     "mos_token",
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
		})
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"message": "已登出"})
	})

	// me：受保护接口，中间件验签后从 context 取用户名回显
	mux.Handle("GET /api/auth/me", RequireAuth(secret, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := UserFrom(r.Context())
		if !ok {
			// 中间件保证到达此处的请求必然已认证，此分支仅为兜底
			httpx.WriteErr(w, http.StatusUnauthorized, "未登录")
			return
		}
		httpx.WriteJSON(w, http.StatusOK, meResponse{Username: user})
	})))

	return mux
}
