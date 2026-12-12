# 插件框架使用文档

本文档面向两类读者：

- **使用者**：安装、启用、配置插件，查看日志与排查问题；
- **插件开发者**：编写 `plugin.toml`、实现 WASM 事件协议、调用受控能力与前端桥接。

插件框架的目标是：让第三方能力（例如从第三方站点下载音频）以插件形式接入，同时不把服务器文件系统、网络与登录令牌直接暴露给插件代码。

---

## 1. 安全模型

插件是标准的 **WASI 命令模块**（WebAssembly），由后端通过 wazero 在进程内沙箱运行：

- 每次动作调用都会新起一个 WASM 实例，调用结束即销毁，不保留常驻进程；
- 沙箱内只能看到插件自己的数据目录（挂载为 `/data`），看不到存储根、其他插件或宿主文件系统；
- 插件不能直接发起网络请求，只能向核心申请 `http` 能力，由核心校验后代理下载；
- 插件不能直接写音乐库，只能向核心申请 `import` 能力，由核心校验路径后导入；
- 插件拿不到登录令牌；插件页面的动作由前端父页面代为调用后端接口。

因此，**仍建议只安装可信来源的插件**：插件虽然无法越权访问宿主，但可以在其被授予的主机白名单内下载任意内容，并把这些内容导入音乐库。

---

## 2. 目录与配置

### 2.1 配置项

| 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `plugins_dir` | `./plugins` | 插件代码目录，只读；每个子目录是一个插件 |
| `plugin_data_dir` | `./data/plugins` | 插件数据根目录，可写；每个插件有独立子目录 |

Docker 部署示例（见 `deploy/runtime/docker-compose.yml`）：

```yaml
volumes:
  # 插件代码只读挂载；数据目录在 /data 下，随数据一起备份
  - ./plugins:/plugins:ro
  - ./data:/data
```

对应 `config.toml`：

```toml
plugins_dir = "/plugins"
plugin_data_dir = "/data/plugins"
```

### 2.2 目录结构

```text
plugins/
└── example-downloader/       # 插件目录，目录名可与 id 不同
    ├── plugin.toml           # 必需：插件清单
    ├── plugin.wasm           # 必需：WASI 命令模块（entry 可改名）
    └── ui/
        └── index.html        # 可选：插件自定义页面（清单 ui 字段声明入口）
```

运行期数据：

```text
data/plugins/
├── state.json                # 全部插件的启用状态与配置值
└── example-downloader/
    └── downloads/            # 插件通过 http 能力下载的临时文件
```

`state.json` 由服务自动维护，手工编辑前请先停止服务。

---

## 3. 快速使用

### 3.1 启用插件

1. 确认插件目录已放入 `plugins/`（发布包自带示例插件）；
2. 启动或重启服务（当前版本在启动时扫描插件目录）；
3. 登录后点击侧栏「插件」；
4. 确认插件来源与权限后，打开卡片右上角开关。

停用立即生效；停用后动作接口返回 `403 插件未启用`，插件页面仍可打开查看。

### 3.2 使用示例下载器

内置示例插件 `example-downloader` 默认停用，启用后：

1. 在插件卡片点击「打开插件页面」；
2. 输入音频 URL，可选填写文件名与保存目录；
3. 点击「下载并导入」。

执行过程：

1. 插件请求核心下载 URL，核心按白名单与大小限制下载到 `data/plugins/example-downloader/downloads/`；
2. 插件请求核心把该文件导入存储根；
3. 核心检查目标路径不存在、不是回收站后复制文件，并刷新音乐库缓存；
4. 页面显示最终导入路径，例如 `Downloads/song.mp3`。

### 3.3 查看日志

插件卡片点击「查看日志」，可看到：

- 动作开始/完成；
- 插件输出的 `log` 事件；
- 下载被拒绝、导入被拒绝的原因；
- 插件 stderr 与执行失败信息。

日志保存在内存中，每个插件最多 200 条，服务重启后清空。

---

## 4. 插件清单 `plugin.toml`

一个最小清单：

```toml
id = "demo"
name = "演示插件"
version = "0.1.0"
description = "演示插件协议"
author = "示例作者"
permissions = ["http"]
allowed_hosts = ["example.com"]

[[actions]]
id = "run"
name = "运行"
description = "执行一次"

[[config]]
key = "dir"
label = "保存目录"
type = "string"
default = "Downloads"
description = "相对存储根"
```

### 4.1 顶层字段

| 字段 | 必需 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `id` | 是 | — | 插件唯一标识，`^[a-z0-9][a-z0-9_-]{0,63}$`，也是数据目录名 |
| `name` | 是 | — | 界面显示名称 |
| `version` | 否 | `0.0.0` | 版本号，仅展示 |
| `description` | 否 | 空 | 插件说明 |
| `author` | 否 | 空 | 作者 |
| `entry` | 否 | `plugin.wasm` | WASM 入口，必须是插件目录内的相对路径 |
| `ui` | 否 | 空 | 自定义页面入口，必须位于 `ui/` 下且为 `.html` |
| `permissions` | 否 | 空 | 能力列表，可选 `http`、`import` |
| `allowed_hosts` | 条件必需 | 空 | 声明 `http` 时必填，支持 `*` 与 `*.example.com` |
| `timeout_seconds` | 否 | `30` | 单次动作超时，范围 `1-300` |
| `max_download_mb` | 否 | `256` | 单次下载上限（MB），范围 `1-4096` |
| `default_enabled` | 否 | `false` | 首次发现时是否默认启用 |

> 同一 `id` 只能出现一次；清单解析或 WASM 编译失败的插件会被跳过，并在服务端 stderr 输出原因，不影响其他插件与服务启动。

### 4.2 动作 `[[actions]]`

| 字段 | 说明 |
| --- | --- |
| `id` | 动作标识，规则同插件 id；调用时通过请求的 `action` 字段匹配 |
| `name` | 显示名称，缺省为 id |
| `description` | 动作说明 |

至少声明一个动作。

### 4.3 配置项 `[[config]]`

| 字段 | 说明 |
| --- | --- |
| `key` | 配置键，`^[A-Za-z][A-Za-z0-9_-]{0,63}$` |
| `label` | 表单标签，缺省为 key |
| `type` | `string` / `bool` / `number` |
| `default` | 默认值，类型必须与 `type` 一致 |
| `description` | 配置说明 |

配置值由用户在插件页保存，持久化到 `state.json`，每次动作调用时随请求下发。用户未保存时使用清单默认值。

---

## 5. 运行协议

插件通过 **stdin/stdout 的 JSON 行**与核心交互。核心启动插件时先写入一行请求，之后插件每输出一行事件，核心按需回写一行响应。

### 5.1 启动请求（插件从 stdin 读取）

```json
{
  "action": "download",
  "config": { "defaultDir": "Downloads" },
  "input": { "url": "https://example.com/song.mp3", "filename": "song.mp3" },
  "dataDir": "/data"
}
```

| 字段 | 说明 |
| --- | --- |
| `action` | 要执行的动作 id |
| `config` | 合并后的插件配置（默认值 + 用户保存值） |
| `input` | 前端/API 传入的动作参数，空对象表示无参数 |
| `dataDir` | 插件数据目录在沙箱内的固定路径 `/data` |

### 5.2 插件输出事件（stdout，每行一个 JSON）

#### 日志

```json
{"type":"log","level":"info","message":"开始下载"}
```

`level` 可为 `info` / `warn` / `error`。输出非 JSON 行时按 info 日志记录。

#### 下载代理

```json
{
  "type": "http",
  "method": "GET",
  "url": "https://example.com/song.mp3",
  "saveAs": "song.mp3",
  "headers": { "User-Agent": "demo/1.0" },
  "maxBytes": 104857600
}
```

字段说明：

- `method`：仅支持 `GET` / `HEAD`，缺省 `GET`；
- `url`：仅支持 `http` / `https`，主机必须在 `allowed_hosts` 内；
- `saveAs`：保存文件名，只取单段文件名；缺省从 URL 路径推导；
- `headers`：可选请求头，`Host` 与 `Connection` 会被忽略；
- `maxBytes`：可选，实际上限取它与清单 `max_download_mb` 的较小值。

成功后插件从 stdin 读到：

```json
{"type":"http-result","ok":true,"path":"downloads/song.mp3","bytes":12345}
```

失败时：

```json
{"type":"http-result","ok":false,"error":"主机不在 allowed_hosts 白名单内: example.org"}
```

`path` 是相对插件数据目录的路径。下载文件先写入 `downloads/` 下的临时文件，成功后再重命名，避免半截文件。

#### 导入存储

```json
{"type":"import","path":"downloads/song.mp3","dest":"Downloads/song.mp3"}
```

- `path`：源文件，相对插件数据目录；也接受 `/data/downloads/song.mp3` 形式；
- `dest`：目标路径，相对存储根；不能是绝对路径、不能包含 `..`、不能位于回收站 `.trash`。

响应：

```json
{"type":"import-result","ok":true,"path":"Downloads/song.mp3"}
```

失败时 `ok=false`，`error` 说明原因（源文件不存在、目标已存在、路径越界等）。导入成功后源文件会被删除，并触发音乐库缓存刷新。

#### 最终结果

```json
{"type":"result","ok":true,"data":{"path":"Downloads/song.mp3","bytes":12345}}
```

失败：

```json
{"type":"result","ok":false,"error":"下载失败: HTTP 404"}
```

`result` 必须是最后一行事件。核心把 `data` 原样作为动作接口的 `data` 返回；`ok=false` 会转换为 `502` 与对应错误消息。

### 5.3 一次下载的时序

```text
核心                        插件
 | -- stdin: action/config/input --> |
 |                                   | 解析 URL、生成文件名
 | <-- stdout: log ----------------- |
 | <-- stdout: http ---------------- |
 | 校验权限/白名单/大小，下载到 /data |
 | -- stdin: http-result ----------> |
 | <-- stdout: import -------------- |
 | 校验路径、复制到存储根、刷新音乐库  |
 | -- stdin: import-result --------> |
 | <-- stdout: result -------------- |
 | 插件退出，实例销毁                 |
```

### 5.4 限制与行为

- 单次动作默认 30 秒超时（清单可调，上限 300 秒），超时后实例被取消；
- 单个插件实例内存上限 256 MiB；
- 同一插件的动作串行执行，避免多个调用同时写同一数据目录；
- 插件 stderr 会写入日志，单次最多保留 64 KiB；
- 插件输出单行上限 4 MiB，超长行视为协议错误；
- 服务重启后插件重新编译加载，`plugin.wasm` 更新需要重启。

---

## 6. 开发插件

### 6.1 语言与编译目标

任何能生成 **WASI preview1 命令模块** 的工具链都可以使用。仓库示例使用 Go：

```bash
cd plugins/example-downloader
CGO_ENABLED=0 GOOS=wasip1 GOARCH=wasm \
  go build -trimpath -ldflags="-s -w" -o plugin.wasm .
```

批量构建全部插件：

```bash
scripts/build-plugins.sh
```

发布脚本 `scripts/package-release.sh` 会先执行该脚本，再把 `plugins/` 复制进各架构发布包；服务器端不需要安装 Go。

### 6.2 最小实现要点

1. 从 `os.Stdin` 读取第一行 JSON 请求；
2. 处理 `action`，校验 `input`；
3. 需要下载时输出 `http` 事件，然后**继续从 stdin 读取一行响应**；
4. 需要导入时输出 `import` 事件，再读取一行响应；
5. 最后输出 `result` 并退出；
6. 输出使用 `os.Stdout` 逐行 JSON，不要加日志前缀，否则会被当作普通日志。

示例插件的完整实现见 `plugins/example-downloader/main.go`，自定义页面见 `plugins/example-downloader/ui/index.html`。

### 6.3 调试建议

- 先用 `{"type":"log"}` 输出关键变量，再在「查看日志」中确认；
- 本地直接构建并替换 `plugins/<id>/plugin.wasm`，重启服务后生效；
- 下载失败优先检查：是否声明 `http` 权限、`allowed_hosts` 是否包含目标主机、离线模式是否开启；
- 导入失败优先检查：是否声明 `import` 权限、目标文件是否已存在、`dest` 是否越界或位于 `.trash`。

---

## 7. REST API

以下接口均位于 `/api` 下，需要登录态（与现有 API 相同的 Cookie/Bearer 鉴权）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/plugins` | 插件列表，响应 `{plugins:[Info]}` |
| `GET` | `/api/plugins/{id}` | 插件详情 |
| `POST` | `/api/plugins/{id}/enable` | 启用，返回更新后的 Info |
| `POST` | `/api/plugins/{id}/disable` | 停用，返回更新后的 Info |
| `PUT` | `/api/plugins/{id}/config` | 保存配置，body `{values:{key:value}}` |
| `GET` | `/api/plugins/{id}/logs` | 最近日志，响应 `{logs:[{time,level,message}]}` |
| `POST` | `/api/plugins/{id}/actions/{action}` | 执行动作，body 为 JSON 对象，响应 `{ok:true,data:...}` |

`Info` 结构：

```json
{
  "id": "example-downloader",
  "name": "示例下载器",
  "version": "0.1.0",
  "description": "...",
  "author": "...",
  "enabled": false,
  "permissions": ["http", "import"],
  "allowedHosts": ["*"],
  "hasUI": true,
  "actions": [{ "id": "download", "name": "下载音频", "description": "..." }],
  "config": [
    {
      "key": "defaultDir",
      "label": "默认保存目录",
      "type": "string",
      "description": "...",
      "default": "Downloads",
      "value": "Downloads"
    }
  ]
}
```

错误映射：

| 状态码 | 场景 |
| --- | --- |
| `400` | 配置键未知、类型不匹配、动作参数不是 JSON 对象 |
| `403` | 插件未启用 |
| `404` | 插件或动作不存在 |
| `502` | 插件返回失败、超时、崩溃或协议异常 |

---

## 8. 插件自定义页面

带 `ui` 的插件会在「插件」卡片上显示「打开插件页面」，页面通过 sandbox iframe 加载：

```html
<iframe sandbox="allow-scripts" src="/plugin-ui/<插件id>/"></iframe>
```

- iframe 不开启 `allow-same-origin`，插件页面是独立的不透明源，无法读取父页面 DOM、Cookie 或令牌；
- `/plugin-ui/{id}/` 不需要登录即可加载，但处理器只允许访问清单 `ui` 目录内的普通文件，并阻止路径穿越与符号链接越界；
- 页面内的脚本、样式、图片等资源都相对于该目录解析。

### 8.1 消息协议

插件页面向父页面请求动作：

```js
parent.postMessage({
  type: 'mos-plugin-action',
  requestId: '1',                       // 请求标识，用于匹配响应
  action: 'download',                   // 清单中声明的动作 id
  input: { url: 'https://example.com/song.mp3' }
}, '*')
```

父页面校验消息来源是当前 iframe 后调用后端动作接口，并回传：

```js
// 成功
{ type: 'mos-plugin-result', requestId: '1', ok: true, data: { path: 'Downloads/song.mp3' } }
// 失败
{ type: 'mos-plugin-result', requestId: '1', ok: false, error: '插件未启用' }
```

注意：

- 由于 iframe 源为 `null`，父页面回传时使用 `targetOrigin: '*'`；
- 插件页面不要尝试直接 `fetch('/api/...')`，sandbox 下不会带上登录态，且动作必须经过桥接；
- 不要使用 `localStorage` 等需要同源权限的 API。

---

## 9. 部署与升级

- 发布包已包含 `plugins/`，Compose 以只读方式挂载到 `/plugins`；
- 插件数据位于 `data/plugins`，随 `data/` 一起备份与恢复；
- 菜单「8. 备份数据」已把 `plugins/` 纳入备份；
- 升级插件：替换 `plugins/<id>/` 下文件后重启服务；
- 卸载插件：停用后删除对应目录并重启；其数据目录可按需保留或手动清理。

---

## 10. 故障排查

### 插件没有出现在列表中

1. 目录下必须有 `plugin.toml`；
2. `id` 必须合法且不与已有插件重复；
3. `entry` 指向的 WASM 必须存在且能编译；
4. 查看服务端 stderr，跳过的插件会输出具体原因；
5. 新增插件后需要重启服务（启动时扫描）。

### 动作返回 502

表示插件侧失败，常见原因：

- 插件输出 `result` 时 `ok=false`，消息在响应中；
- 动作超时（默认 30 秒）；
- WASM 崩溃或未输出 `result`；
- 插件输出协议错误（例如请求下载后没有读取响应就继续）。

先看「查看日志」中的错误与 stderr。

### 下载被拒绝

- 插件未声明 `http` 权限；
- 系统设置开启了离线模式；
- 目标主机不在 `allowed_hosts`；
- URL 不是 http/https；
- 响应非 2xx；
- 文件超过 `max_download_mb` 或响应中的 `maxBytes`。

### 导入失败

- 插件未声明 `import` 权限；
- 源文件不存在（需要先成功下载）；
- 目标文件已存在（不会覆盖）；
- `dest` 是绝对路径、包含 `..`、位于 `.trash` 或越出存储根。

### 配置保存失败

- 请求里出现清单未声明的配置键；
- 值类型与 `type` 不一致（例如 number 收到字符串）；
- `state.json` 不可写（检查 `plugin_data_dir` 权限）。

---

## 11. 当前限制

- 仅支持 WASI 命令模块，不支持常驻进程、后台任务或原始 socket；
- 插件之间不能互相调用，也不能共享数据目录；
- 同一插件动作串行执行，长任务会阻塞该插件的其他调用；
- 日志仅保存在内存，重启后清空；
- 插件清单与 WASM 在服务启动时加载，变更需重启；
- 下载代理只支持 GET/HEAD，不支持上传或任意 HTTP 方法。

后续如需扩展（例如更多能力、持久任务、插件市场），可在现有能力代理模型上增加事件类型与权限声明，保持插件无法直接触达宿主资源。
