package auth

import (
	"errors"
	"net/http"
	"time"

	"music-online-service/internal/httpx"
)

// 会话 Cookie 名称与作用路径：
//   - 访问令牌作用于全站，所有 API、媒体流与下载都能携带；
//   - 刷新令牌只发送到 /api/auth/ 子树，减少随普通请求外泄的面。
const (
	accessCookieName  = "mos_token"
	refreshCookieName = "mos_refresh"
	refreshCookiePath = "/api/auth/"
)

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

// meResponse 是 /api/auth/me 与 /api/auth/refresh 的响应体结构。
type meResponse struct {
	Username string `json:"username"`
}

// issueSession 同时签发访问令牌与刷新令牌。
// 每次调用都会生成新的 jti，刷新时用于令牌轮换。
func issueSession(secret, username string, accessTTL, refreshTTL time.Duration) (access, refresh string, err error) {
	access, err = IssueToken(secret, username, accessTTL, TokenTypeAccess)
	if err != nil {
		return "", "", err
	}
	refresh, err = IssueToken(secret, username, refreshTTL, TokenTypeRefresh)
	if err != nil {
		return "", "", err
	}
	return access, refresh, nil
}

// setSessionCookies 把访问令牌与刷新令牌写入 HttpOnly Cookie。
// 二者均设置 SameSite=Lax；局域网 HTTP 部署故不设置 Secure。
func setSessionCookies(w http.ResponseWriter, access, refresh string, accessTTL, refreshTTL time.Duration) {
	http.SetCookie(w, &http.Cookie{
		Name:     accessCookieName,
		Value:    access,
		Path:     "/",
		MaxAge:   int(accessTTL / time.Second),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
	http.SetCookie(w, &http.Cookie{
		Name:     refreshCookieName,
		Value:    refresh,
		Path:     refreshCookiePath,
		MaxAge:   int(refreshTTL / time.Second),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
}

// clearSessionCookies 将两个会话 Cookie 置空并立即过期；
// 刷新令牌必须使用与其下发时相同的 Path，否则浏览器不会覆盖原 Cookie。
func clearSessionCookies(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     accessCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
	http.SetCookie(w, &http.Cookie{
		Name:     refreshCookieName,
		Value:    "",
		Path:     refreshCookiePath,
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
}

// NewHandler 创建认证路由处理器，注册（均带 /api 前缀）：
// POST /api/auth/login   登录：校验口令，签发访问令牌与刷新令牌并经 HttpOnly Cookie 下发；
// POST /api/auth/refresh 刷新：凭刷新令牌轮换出新的访问令牌与刷新令牌（滑动续期）；
// POST /api/auth/logout  登出：清除两个会话 Cookie（JWT 无状态，服务端不记黑名单）；
// GET  /api/auth/me      当前用户：受 RequireAuth 保护，回显已认证用户名。
func NewHandler(store *Store, secret string, accessTTL, refreshTTL time.Duration) http.Handler {
	mux := http.NewServeMux()

	// 登录
	mux.HandleFunc("POST /api/auth/login", func(w http.ResponseWriter, r *http.Request) {
		var req loginRequest
		if err := httpx.ReadJSON(r, &req); err != nil {
			httpx.WriteErr(w, http.StatusBadRequest, "请求体应为 JSON")
			return
		}

		// 等时化的凭证校验由 Authenticate 承担：两类凭证失败各执行恰好一次
		// bcrypt 比较，且统一返回 ErrInvalidCredentials，此处据此区分响应类别
		err := store.Authenticate(req.Username, req.Password)
		if err != nil {
			if errors.Is(err, ErrInvalidCredentials) {
				// 凭证类失败（用户不存在/口令错误）统一 401，不区分具体原因
				httpx.WriteErr(w, http.StatusUnauthorized, "用户名或密码错误")
				return
			}
			// 存储层等其他故障属服务器内部错误
			httpx.WriteErr(w, http.StatusInternalServerError, "登录失败")
			return
		}

		access, refresh, err := issueSession(secret, req.Username, accessTTL, refreshTTL)
		if err != nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "登录失败")
			return
		}
		setSessionCookies(w, access, refresh, accessTTL, refreshTTL)

		// 响应体仍返回访问令牌，便于命令行/脚本客户端使用；
		// 浏览器端只依赖 Cookie，不再把令牌写入 JS 可读的存储
		httpx.WriteJSON(w, http.StatusOK, loginResponse{Token: access, Username: req.Username})
	})

	// 刷新：只认刷新令牌，成功后同时轮换两个 Cookie，
	// 使访问令牌与刷新令牌的有效期都被续满（滑动窗口，可长期保持登录）
	mux.HandleFunc("POST /api/auth/refresh", func(w http.ResponseWriter, r *http.Request) {
		ck, err := r.Cookie(refreshCookieName)
		if err != nil || ck.Value == "" {
			httpx.WriteErr(w, http.StatusUnauthorized, "登录已过期")
			return
		}

		// 期望类型为 refresh：拿访问令牌来刷新会被拒绝
		user, err := ParseToken(secret, ck.Value, TokenTypeRefresh)
		if err != nil {
			httpx.WriteErr(w, http.StatusUnauthorized, "登录已过期")
			return
		}

		access, refresh, err := issueSession(secret, user, accessTTL, refreshTTL)
		if err != nil {
			httpx.WriteErr(w, http.StatusInternalServerError, "刷新失败")
			return
		}
		setSessionCookies(w, access, refresh, accessTTL, refreshTTL)
		httpx.WriteJSON(w, http.StatusOK, meResponse{Username: user})
	})

	// 登出：无需校验登录态，直接下发立即过期的空 Cookie 清除浏览器端双凭证
	mux.HandleFunc("POST /api/auth/logout", func(w http.ResponseWriter, r *http.Request) {
		clearSessionCookies(w)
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
