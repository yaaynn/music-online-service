# 协议版本约定

本文记录前后端的协议版本机制，避免两端各自维护版本号造成不兼容。

## 1. 两个版本号，用途不同

| 名称 | 示例 | 作用 |
|---|---|---|
| 产品版本 | `0.1.4` | 用于展示与发布，标识一次功能更新 |
| 协议版本 | `1.1.1` | 用于判断两端能否通信，只有接口契约变化时才需要调整 |

产品版本可以两端不同步（例如客户端先发 0.1.4、服务端仍是 0.1.3）；协议版本必须两端一致，否则无法协商。

## 2. 协议版本格式

采用 `current.max.min` 三位整数：

| 位 | 含义 |
|---|---|
| `current` | 当前实际使用的协议版本 |
| `max` | 能够兼容的最大协议版本 |
| `min` | 能够兼容的最小协议版本 |

约束：`min <= current <= max`。

例：`1.1.1` 表示当前版本为 1，兼容 1~1，也就是只支持协议 1。
例：`2.3.1` 表示当前使用 2，能兼容 1 到 3。

## 3. 兼容性判断

两端交换各自的 `current/max/min`，做双向检查：

```
需要升级客户端 = 客户端.current < 服务端.min  或  服务端.current > 客户端.max
需要升级服务端 = 服务端.current < 客户端.min  或  客户端.current > 服务端.max
```

结果对应三种动作：

| 情况 | 动作 |
|---|---|
| 仅客户端不满足 | 提示升级桌面客户端 |
| 仅服务端不满足 | 提示升级服务端 |
| 双方都不满足 | 双方都要升级，且应先升服务端 |

`current` 落在对方 `[min, max]` 区间内即视为兼容，此时只提示“版本不同”，不阻断使用。

## 4. 接口契约

```
GET /api/version
```

- 不鉴权：挂在根 mux 上，不能被 `/api/` 的鉴权中间件拦截；
- 不使用缓存：响应头 `Cache-Control: no-store`；
- 只允许 GET。

响应：

```json
{
  "appVersion": "0.1.4",
  "compat": { "current": 1, "max": 1, "min": 1 },
  "compatCode": "1.1.1",
  "capabilities": ["plugins", "version-negotiation"]
}
```

`capabilities` 是能力清单，与协议版本分开维护：新能力只追加到清单里，不因为新增能力就抬高协议版本。

## 5. 旧服务端的兜底

0.1.3 之前的服务端没有 `/api/version`。请求会落到鉴权中间件并返回 `401`（本机实测）或 `404`。两端都把这两种情况当作“服务端不支持版本协商”处理：

- Web 端：显示非阻断横幅，提示服务端过旧，不白屏；
- 桌面客户端：弹出原生提示，说明服务端需要升级。

## 6. 代码位置

| 位置 | 作用 |
|---|---|
| `internal/version/version.json` | 服务端产品版本与协议版本（唯一来源） |
| `internal/version/version.go` | 解析、双向协商、HTTP Handler |
| `frontend/package.json` | 客户端产品版本（`version`） |
| `frontend/electron/version.json` | 客户端产品版本与协议版本副本 |
| `frontend/src/version/compat.ts` | 前端解析与协商实现 |
| `frontend/src/version/VersionGate.tsx` | 前端版本门禁：阻断页、横幅与旧服务端提示 |
| `frontend/electron/compat.cjs` | 桌面壳解析与协商实现 |
| `frontend/electron/main.cjs` | 启动后请求 `/api/version`，不兼容时弹原生提示 |

前端构建时由 `vite.config.ts` 注入：

- `__APP_VERSION__` 取自 `frontend/package.json`；
- `__APP_COMPAT__` 取自 `internal/version/version.json` 的 `compat`。

## 7. 何时修改协议版本

只有**接口契约发生不兼容变化**时才调整：

| 变化类型 | 处理 |
|---|---|
| 新增可选字段、新增接口 | 不动协议版本，必要时追加 `capabilities` |
| 删除字段、改变字段语义、必填校验收紧 | 抬高 `current`，并按需要调整 `max`/`min` |
| 需要同时支持新旧两套行为 | 扩大 `max`（向后兼容），`min` 保持不变 |
| 决定不再兼容旧版本 | 抬高 `min` |

调整后必须同步服务端与客户端两份协议版本，并在发布说明中写清升级顺序。

## 8. 发布顺序

1. 先升服务端：新服务端同时提供 `/api/version` 与旧接口兼容能力；
2. 再升客户端：此时协商直接通过，不会出现“服务端过旧”的提示；
3. 只有在服务端已经放弃旧协议（抬高 `min`）时，才需要强制客户端升级。

发布检查由 `scripts/package-release.sh` 执行：

- 服务端版本：`VERSION` 必须与 `internal/version/version.json` 一致；
- 客户端版本：`frontend/package.json` 与 `frontend/electron/version.json` 必须彼此一致，允许与服务端不同（客户端可先行发版，服务端代码未动时不必跟着升版本）；
- 协议版本：两端 `compat` 必须相同，错配直接阻断发布。

## 9. 当前状态

| 项 | 值 |
|---|---|
| 客户端产品版本 | `0.1.5` |
| 服务端产品版本 | `0.1.5` |
| 两端协议版本 | `1.1.1` |

0.1.5 包含：服务端新增 `/client-update/` 下发客户端前端热更新（清单 + 逐文件 SHA-256），客户端后台下载校验、下次启动生效；新增接口属增量能力，协议版本保持 `1.1.1`。

0.1.4 包含：列表切歌时高亮并定位当前曲目；桌面客户端改为加载内置前端（`/api` 由本地服务转发）；版本门禁只在协议不兼容时提示。

### 客户端页面加载方式

| 场景 | 页面来源 | 接口 |
|---|---|---|
| 桌面客户端（0.1.5 起） | 已校验的热更新缓存 `userData/client-update/<版本>/`，无缓存时用客户端内置的 `dist/`，经本地回环 `http://127.0.0.1:<随机端口>` 加载 | 由本地服务转发到当前服务器 |
| 浏览器访问服务端 | 服务端内嵌的 `web/dist` | 服务端自身 |
| 开发模式（`pnpm dev`） | Vite 开发服务器 | Vite 代理到后端 |

客户端内置资源在打包前由 `frontend/scripts/sync-dist.cjs` 从 `web/dist` 同步；资源缺失时自动回退到服务端页面。

### 客户端前端热更新

服务端把自身内嵌的前端产物挂到 `/client-update/`（免鉴权，位于 `/api` 鉴权之外）：

| 路径 | 内容 |
|---|---|
| `/client-update/manifest.json` | `{schema, version, compat, builtAt, files:[{path,size,sha256}]}` |
| `/client-update/<相对路径>` | 清单内的单个文件，`ETag` 为内容摘要 |

客户端启动时的行为：

1. 先选本地缓存：`userData/client-update/` 下带 `.ready` 标记且版本高于内置版本的目录优先，否则用内置 `dist/`；
2. 后台拉清单：仅在 `compat` 一致且 `version` 更高时下载，逐文件校验大小与 SHA-256；
3. 校验全部通过后原子改名为正式目录并清理旧版本；本次启动不切换界面（避免打断播放），下次启动生效；
4. 任何一步失败都按普通启动继续，删除 `userData/client-update/` 即回到安装包内置前端。

