# music-online-service

家庭云盘服务：局域网内的音乐/文件自托管后端，提供认证、目录浏览、上传/下载、流式播放、回收站、标签与封面等能力。Go 实现，SQLite 存储（纯 Go 驱动，无 CGO 依赖），前端经 embed 一并编译进单个二进制。

## 本地开发

```bash
# 运行全部单元测试
make test

# 直接启动服务（默认读取当前目录 config.toml，可复制 config.example.toml 改名）
go run ./cmd/server

# 交互式创建用户（同样需 -config 指定配置）
go run ./cmd/server -adduser alice
```

## 部署服务端

服务端只有一个二进制，Web 前端已嵌入其中。支持两种部署方式：

- **Docker Compose（推荐）**：镜像构建、目录挂载、升级与备份见 [deploy/README.md](deploy/README.md)；
- **二进制 + systemd**：`make package` 生成发布包，安装步骤同样见 [deploy/README.md](deploy/README.md)。

```bash
# Docker Compose 快速开始（在服务器仓库目录执行）
cd deploy
cp config.docker.toml.example config.toml
mkdir -p data storage cache
sudo chown -R 10001:10001 data storage cache
docker compose up -d --build
# 创建首个登录用户
docker compose run --rm music-server -config /config/config.toml -adduser alice
```

浏览器访问 `http://<服务器IP>:8080`，用创建的用户登录即可。

完整的配置说明、只读库、端口调整、升级、备份与排错见 [deploy/README.md](deploy/README.md)。

## 插件

服务支持 WASM 插件：插件在独立沙箱中运行，可通过受控能力下载外部音频并导入音乐库。侧栏「插件」页面提供启停、配置、日志与插件自定义页面入口，仓库内置一个默认停用的示例下载器。

插件安装、清单字段、事件协议、REST API 与页面桥接的完整说明见 [PLUGINS.md](PLUGINS.md)。

## 打包 Windows 桌面客户端

桌面客户端只连接已运行的服务（默认 `http://localhost:8080`，可用 `MOS_SERVER` 覆盖），不内置后端。

```bash
cd frontend
pnpm install
pnpm electron:build:win
# 产物：frontend/release/家庭云音乐-<version>-win-x64.exe
```

国内网络首次打包若下载 Electron/NSIS 超时，可设置镜像后重试：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
pnpm electron:build:win
```

macOS 交叉构建 Windows NSIS 安装包已验证；Linux 未验证。安装包未签名，Windows SmartScreen 可能提示未知发布者。
