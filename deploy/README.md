# 家庭云音乐服务 · 部署指南

本文档覆盖三种服务端部署方式：

- **Docker 运行时包（推荐）**：解压后执行 `deploy.sh` 菜单，使用预编译二进制，无需在服务器上编译；
- **从源码构建**：适合开发者，使用仓库内 `deploy/` 的 Dockerfile 与 Compose 现场构建；
- **二进制直接运行**：不使用 Docker 时，直接运行包内 `music-server`。

桌面客户端（Electron）只负责连接服务端，不包含后端；安装后填写服务器地址即可。

---

## 0. 从 Release 下载部署包（推荐）

每个压缩包都是**预编译运行时包**：内含对应架构的 `music-server`（Web 前端已嵌入）、配置样例、`Dockerfile`、`docker-compose.yml` 与菜单式 `deploy.sh`。解压即可部署，不需要在服务器上安装 Go、Node 或编译源码。

先校验完整性：

```bash
sha256sum -c sha256sums.txt
```

| 产物 | 适用场景 |
| --- | --- |
| `*-linux-amd64.7z` | Intel / AMD x86_64 服务器 |
| `*-linux-arm64.7z` | ARM64 设备（64 位树莓派、鲲鹏、昇腾等） |
| `*-linux-armv7.7z` | 32 位 ARM 设备（老款树莓派等） |

### 0.1 解压与部署

树莓派 / Debian / Ubuntu 先安装 7z：

```bash
sudo apt install -y p7zip-full
```

```bash
7z x music-online-service-<版本>-linux-arm64.7z
cd music-online-service-<版本>-linux-arm64
./deploy.sh
```

菜单选择「1. 部署 / 升级服务」，健康检查通过后再选择「7. 创建 / 重置用户」。

> 如果 `deploy.sh` 解压后没有执行权限（例如在 Windows 上解压后上传），执行一次 `chmod +x deploy.sh`。

---

## 1. 架构与产物

- Web 前端构建后通过 `go:embed` 打进后端，最终**只有一个服务端二进制**；
- 服务端同时提供 `/api/*` 接口与 SPA 页面，默认以 HTTPS 在单一端口上访问；首次部署脚本会随机选择空闲端口并持久化到 `config.toml`；
- 运行期数据分三类：
  - `data/`：SQLite 用户库与 `jwt_secret`（**必须备份**）；
  - `storage/`：唯一可写文件根，上传/重命名/移动/回收站都在这里（**必须备份**）；
  - `cache/`：标签与封面缓存，删除后会自动重建（可不备份）。
- 需要联网时，服务端会访问 LRCLIB、网易云、QQ、酷狗等在线歌词源；无外网可在设置中开启「离线模式」。

---

## 2. Docker Compose 部署（推荐）

> 使用 Release 运行时包时请直接看第 0 节；本节面向从源码构建的开发者。

### 2.1 前置要求

- Linux 服务器（x86-64 / arm64 均可），已安装 Docker Engine 与 Compose v2；
- `openssl` 可用（用于生成自签名 HTTPS 证书）；
- 仓库代码已放到服务器上（`git clone` 或上传整个项目目录）。

### 2.2 准备目录、证书与端口

以下命令均在仓库的 `deploy/` 目录执行：

```bash
cd deploy
./deploy.sh
```

菜单选择「1. 部署 / 升级服务」，脚本会自动完成：

1. 从 `config.docker.toml.example` 生成 `config.toml`，并随机选择一个空闲端口写入 `listen`；
2. 生成自签名 HTTPS 证书到 `certs/`；
3. 把端口同步到 `.env`，创建并授权 `data/`、`storage/`、`cache/`；
4. 构建并后台启动，等待健康检查通过。

如需先修改只读库路径，可以在首次部署前手动复制配置：

```bash
cp config.docker.toml.example config.toml
# 按需修改 config.toml，然后执行 ./deploy.sh，已存在的配置不会被覆盖
```

> macOS / Windows 的 Docker Desktop 一般会自动处理属主映射；如果日志里出现权限错误，按脚本提示调整。

### 2.3 启动与查看状态

```bash
./deploy.sh                 # 菜单 1：部署 / 升级；菜单 5：查看状态；菜单 6：查看日志
```

对应的底层命令（需要脚本已经生成 `.env` 与证书）：

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f music-server
```

### 2.4 创建登录用户

服务端不提供网页注册，首个用户通过菜单创建（会提示输入两遍口令）：

```bash
./deploy.sh                 # 菜单 7：创建 / 重置用户
```

等价的底层命令：

```bash
docker compose run --rm music-server -config /config/config.toml -adduser alice
```

> `run` 会复用同一份配置与数据卷；`-adduser` 执行完毕后容器自动退出。

### 2.5 验证

1. 在菜单「5. 查看运行状态」中记下访问地址，例如 `https://192.168.1.20:38472`；
2. 首次访问浏览器会提示证书不受信任，按第 5.2 节信任 `certs/cert.pem`；
3. 用刚创建的用户登录，确认可以浏览、播放、上传；
4. 桌面客户端中打开「设置 → 服务器地址」，填写同一个 `https://<IP>:<端口>`：
   - 先点「测试连接」，应提示「连接成功」；
   - 再点「保存并连接」，客户端会自动重连；
   - 地址填错导致打不开时，可从应用菜单「服务器 → 服务器地址…」或托盘菜单重新设置。

### 2.6 只读库（可选）

适合把已有音乐目录挂进来浏览/播放，但不允许通过本服务上传或修改：

1. 在 `docker-compose.yml` 中增加只读挂载：

   ```yaml
   volumes:
     - /mnt/music:/libraries/music:ro
   ```

2. 在 `deploy/config.toml` 中增加：

   ```toml
   [[libraries]]
   name = "音乐库"
   path = "/libraries/music"
   ```

3. 重启：

   ```bash
   docker compose up -d
   ```

名称必须是单层目录名、忽略大小写不重复，路径不能与 `/storage` 重叠。

### 2.7 升级

```bash
# 升级前先备份（见 2.8）
cd deploy
git pull                     # 或重新上传项目目录
./deploy.sh                  # 菜单 1：部署 / 升级服务
```

数据都在 `deploy/data`、`deploy/storage`、`deploy/certs` 与 `config.toml` 中，重建容器不会丢失。

### 2.8 备份与恢复

```bash
# 备份：先停服务，保证 SQLite 文件一致
cd deploy
docker compose stop music-server
tar -czf backup-$(date +%F).tar.gz config.toml data storage
docker compose start music-server
```

- `data/` 里的 `jwt_secret` 丢失会导致所有客户端登录失效；
- `cache/` 不需要备份，删除后会自动重建；
- 恢复：停服务 → 解压覆盖 `config.toml`、`data`、`storage` → 重新启动。

### 2.9 可选：使用域名与受信任证书

默认部署已使用脚本签发的自签名证书。如果希望通过域名访问并避免手动信任证书，可在前面放 Nginx，由 Nginx 终止 TLS：

1. 编辑 `deploy/config.toml`，注释或删除 `tls_cert` 与 `tls_key`，让后端恢复 HTTP（仅在容器网络或本机回环内使用）；
2. 在 `docker-compose.yml` 中把端口映射改为只绑定本机：`"127.0.0.1:<端口>:<端口>"`；
3. Nginx 示例：

```nginx
server {
    listen 443 ssl;
    server_name music.example.com;

    # 证书路径按实际修改
    ssl_certificate     /etc/letsencrypt/live/music.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/music.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:<端口>;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        # 上传是分片请求，预留足够大
        client_max_body_size 64m;
    }
}
```

启用后，桌面客户端的服务器地址填 `https://music.example.com`（只支持纯 origin，不能带路径）。

---

## 3. 不使用 Docker 直接运行二进制

运行时包里的 `music-server` 是静态二进制，也可以不经过 Docker 直接运行；需要开机自启时，可自行用 systemd 包装启动命令。

### 3.1 解压与配置

```bash
7z x music-online-service-<版本>-linux-amd64.7z
cd music-online-service-<版本>-linux-amd64
cp config.toml.example config.toml
```

把 `config.toml` 中的容器路径改为本机绝对路径，并配置证书：

```toml
listen = ":8443"
tls_cert = "/opt/music-server/certs/cert.pem"
tls_key = "/opt/music-server/certs/key.pem"
storage_dir = "/opt/music-server/storage"
cache_dir = "/opt/music-server/cache"
db_path = "/opt/music-server/data/users.db"
```

生成自签名证书（SAN 按实际 IP/主机名修改）：

```bash
mkdir -p certs
openssl req -x509 -nodes -newkey rsa:2048 -sha256 -days 3650 \
  -keyout certs/key.pem -out certs/cert.pem \
  -subj "/CN=music-online-service" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:<服务器IP>"
chmod 600 certs/key.pem
```

### 3.2 创建用户并启动

```bash
sudo mkdir -p /opt/music-server/{data,storage,cache,certs}
sudo chown -R "$(id -u):$(id -g)" /opt/music-server
cp certs/cert.pem certs/key.pem /opt/music-server/certs/

# 首次创建登录用户（按提示输入两遍密码）
./music-server -config config.toml -adduser alice

# 前台启动
./music-server -config config.toml
```

### 3.3 迁入存量文件（可选）

```bash
rsync -av --progress /path/to/旧文件目录/ user@服务器IP:/opt/music-server/storage/
sudo chown -R "$(id -u):$(id -g)" /opt/music-server/storage
```

首次访问前需在客户端信任 `cert.pem`，然后用 `https://<服务器IP>:8443` 访问。

---

## 4. 配置项说明

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `listen` | `:8080` | 监听地址；只监听一个端口，配置 TLS 后该端口即 HTTPS。发布包首次部署会写入随机端口 |
| `tls_cert` | 空 | HTTPS 证书路径；与 `tls_key` 同时配置时启用 HTTPS |
| `tls_key` | 空 | HTTPS 私钥路径；与 `tls_cert` 必须成对配置 |
| `storage_dir` | `./storage` | 唯一可写根；上传/改名/移动/回收站都在此目录内 |
| `cache_dir` | `./cache` | 标签与封面缓存，可删除重建 |
| `db_path` | `./data/users.db` | SQLite 路径；同目录会生成 `jwt_secret` |
| `access_ttl_hours` | `720` | 访问令牌有效期（30 天） |
| `refresh_ttl_hours` | `1440` | 刷新令牌有效期（60 天） |
| `upload_ttl_hours` | `24` | 上传会话空闲过期时间 |
| `jwt_secret` | 空 | 留空则自动生成到数据库同目录；请勿泄露 |
| `[[libraries]]` | 无 | 只读库：`name` 为挂载名，`path` 为容器/宿主机绝对路径 |

---

## 5. 常见问题

**上传、重命名、删除报 permission denied**

宿主机目录属主不是容器用户。Docker 方式执行：

```bash
# 在解压后的发布包根目录执行
sudo chown -R 10001:10001 data storage cache
```

直接运行二进制时执行：

```bash
sudo chown -R "$(id -u):$(id -g)" /opt/music-server/storage
```

**端口被占用**

修改 `config.toml` 的 `listen`（例如改成 `":18080"`），然后在发布包目录执行 `./deploy.sh`，选择「4. 重启服务」；脚本会同步端口映射。不要只改 `docker-compose.yml`。

**容器状态 unhealthy**

```bash
docker compose logs --tail=100 music-server
```

常见原因：`config.toml` 不存在（Docker 会把缺失的 bind mount 建成目录）、证书文件不可读、配置路径写错、数据目录无权限。

**在线歌词搜索失败**

容器需要能访问外网 HTTPS。检查 DNS/代理；不需要在线歌词时，在网页「设置 → 离线模式」开启后只使用本地歌词。

**桌面客户端连不上**

- 设置页先点「测试连接」，区分「无法连接」与「不是音乐服务」；
- 确认协议、IP、端口正确，且只填到端口，不带 `/路径`；
- 地址保存后主窗口打不开，可从菜单「服务器 → 服务器地址…」或托盘菜单恢复。

**浏览器能打开但无法登录**

用户尚未创建，按菜单「7. 创建 / 重置用户」或 2.4 节创建；忘记密码可重新创建（同名用户会覆盖密码）。

---

## 6. 安全建议

- 不要把服务直接暴露到公网；外网访问使用 VPN 或带受信任证书的反向代理；
- 使用强口令，并定期备份 `data/` 与 `storage/`；
- `config.toml`、`certs/key.pem` 与 `data/jwt_secret` 不要提交到版本库或发给他人；
- 只读库使用 `:ro` 挂载，避免服务端误写；
- 不需要在线歌词的机器开启「离线模式」，减少对外请求。

---

## 7. 菜单式部署与运维脚本

运行时包根目录的 `deploy.sh` 采用菜单操作，解压后直接执行：

```bash
cd music-online-service-<版本>-linux-arm64
./deploy.sh
```

菜单包含：部署 / 升级、启动、停止、重启、查看状态、查看日志、创建 / 重置用户、备份数据、退出。

脚本会自动生成 `config.toml`、创建数据目录并在需要时用 `sudo` 修正属主；只读音乐库仍需先编辑 `config.toml` 与 `docker-compose.yml`（见 2.6 节）。如果解压后没有执行权限，先执行 `chmod +x deploy.sh`。
