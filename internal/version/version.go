// Package version 统一管理产品版本、前后端兼容协议与能力清单。
// 协议格式为 current.max.min：
//   - current：本端实现的协议版本；
//   - max：愿意接受的对方最高协议版本；
//   - min：愿意接受的对方最低协议版本。
//
// 兼容性必须双向判断：双方都要能接受对方的 current。
package version

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

//go:embed version.json
var metaJSON []byte

// Compat 是协议兼容三元组，字段含义见包注释。
type Compat struct {
	Current int `json:"current"` // 本端当前协议版本
	Max     int `json:"max"`     // 可接受的对方最高协议版本
	Min     int `json:"min"`     // 可接受的对方最低协议版本
}

// ParseCompat 解析 "1.1.1" 形式的协议编码。
// 三位都必须是整数，且满足 min <= current <= max。
func ParseCompat(code string) (Compat, error) {
	parts := strings.Split(strings.TrimSpace(code), ".")
	if len(parts) != 3 {
		return Compat{}, fmt.Errorf("协议版本 %q 必须是 current.max.min 三段格式", code)
	}
	values := [3]int{}
	for i, part := range parts {
		value, err := strconv.Atoi(part)
		if err != nil || value < 0 {
			return Compat{}, fmt.Errorf("协议版本 %q 的第 %d 段不是非负整数", code, i+1)
		}
		values[i] = value
	}
	result := Compat{Current: values[0], Max: values[1], Min: values[2]}
	if result.Min > result.Current || result.Current > result.Max {
		return Compat{}, fmt.Errorf("协议版本 %q 必须满足 min <= current <= max", code)
	}
	return result, nil
}

// String 返回 current.max.min 形式的协议编码。
func (c Compat) String() string {
	return fmt.Sprintf("%d.%d.%d", c.Current, c.Max, c.Min)
}

// Supports 判断本端是否接受对方版本：对方 current 必须落在本端 [min, max] 内。
func (c Compat) Supports(peer Compat) bool {
	return peer.Current >= c.Min && peer.Current <= c.Max
}

// 升级动作：用于告诉客户端到底该升级哪一端。
const (
	ActionNone          = ""
	ActionUpgradeClient = "upgrade-client"
	ActionUpgradeServer = "upgrade-server"
	ActionUpgradeBoth   = "upgrade-both"
)

// Negotiation 是双向兼容判断结果。
type Negotiation struct {
	Compatible bool   `json:"compatible"` // 双方是否兼容
	Action     string `json:"action"`     // 不兼容时建议升级的一端
	Client     Compat `json:"client"`     // 客户端协议
	Server     Compat `json:"server"`     // 服务端协议
}

// Negotiate 同时从客户端与服务端视角检查兼容性。
// 任何一端无法接受对方的 current 都视为不兼容，并给出升级方向。
func Negotiate(client, server Compat) Negotiation {
	// 服务端要求更新的客户端：客户端过旧，或服务端超出客户端声明的最高版本
	needUpgradeClient := client.Current < server.Min || server.Current > client.Max
	// 客户端要求更新的服务端：服务端过旧，或客户端超出服务端声明的最高版本
	needUpgradeServer := server.Current < client.Min || client.Current > server.Max

	action := ActionNone
	switch {
	case needUpgradeClient && needUpgradeServer:
		action = ActionUpgradeBoth
	case needUpgradeClient:
		action = ActionUpgradeClient
	case needUpgradeServer:
		action = ActionUpgradeServer
	}

	return Negotiation{
		Compatible: !needUpgradeClient && !needUpgradeServer,
		Action:     action,
		Client:     client,
		Server:     server,
	}
}

// InfoResponse 是 /api/version 的响应体。
type InfoResponse struct {
	AppVersion   string   `json:"appVersion"`   // 产品版本，例如 0.1.3
	Compat       Compat   `json:"compat"`       // 协议三元组
	CompatCode   string   `json:"compatCode"`   // 协议编码，例如 1.1.1
	Capabilities []string `json:"capabilities"` // 可选能力清单
}

var (
	// AppVersion 是当前产品版本，来自 version.json。
	AppVersion string
	// Protocol 是当前协议版本，来自 version.json。
	Protocol Compat
	// Capabilities 是服务端可选能力清单，来自 version.json。
	Capabilities []string
)

func init() {
	var meta struct {
		AppVersion   string   `json:"appVersion"`
		Compat       string   `json:"compat"`
		Capabilities []string `json:"capabilities"`
	}
	if err := json.Unmarshal(metaJSON, &meta); err != nil {
		panic(fmt.Sprintf("解析 version.json: %v", err))
	}
	protocol, err := ParseCompat(meta.Compat)
	if err != nil {
		panic(fmt.Sprintf("解析 version.json 协议版本: %v", err))
	}
	if strings.TrimSpace(meta.AppVersion) == "" {
		panic("version.json 的 appVersion 不能为空")
	}
	AppVersion = meta.AppVersion
	Protocol = protocol
	Capabilities = meta.Capabilities
}

// Info 返回当前服务端版本信息。
func Info() InfoResponse {
	return InfoResponse{
		AppVersion:   AppVersion,
		Compat:       Protocol,
		CompatCode:   Protocol.String(),
		Capabilities: Capabilities,
	}
}

// Handler 提供无需登录的 GET /api/version。
// 登录页在未认证时也需要读取版本信息，因此该接口不能挂在鉴权路由下。
func Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "只支持 GET", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if err := json.NewEncoder(w).Encode(Info()); err != nil {
			// 响应头已发出，无法再改状态码；记录到标准错误便于排查
			fmt.Printf("写入版本响应失败: %v\n", err)
		}
	})
}
