# 家庭云音乐服务 · 部署指南

本文档覆盖两种服务端部署方式：

- **Docker Compose（推荐）**：适合有 Docker 的 Linux 服务器或 NAS，升级、迁移都最省事；
- **二进制 + systemd**：适合没有 Docker、希望直接跑单个静态二进制的机器。

桌面客户端（Electron）只负责连接服务端，不包含后端；安装后填写服务器地址即可。

---

## 0. 从 Release 下载部署包（推荐）

在仓库的 Releases 页面下载所需压缩包，先校验完整性：

```bash
sha256sum -c sha256sums.txt
```

| 产物 | 适用场景 |
| --- | --- |
| `*-docker-src.tar.gz` | 已安装 Docker，在服务器上现场构建镜像（任意 CPU 架构） |
| `*-linux-amd64.tar.gz` | Intel / AMD 的 x86_64 服务器，不使用 Docker |
| `*-linux-arm64.tar.gz` | ARM64 服务器（鲲鹏、昇腾、64 位树莓派等），不使用 Docker |
| `*-linux-armv7.tar.gz` | 32 位 ARM 设备（老款树莓派等），不使用 Docker |

### 0.1 Docker 源码包

1. 解压：`tar -xzf music-online-service-<版本>-docker-src.tar.gz`
2. 进入 `music-online-service-<版本>/deploy`
3. 按第 2.2 节准备 `config.toml` 与 `data/`、`storage/`、`cache/`
4. 构建并启动：`docker compose up -d --build`
5. 按第 2.4 节创建登录用户

> 首次构建会下载基础镜像并编译前端/后端，耗时较长；升级时重新下载源码包后再次 `docker compose up -d --build` 即可。
> 32 位 ARM（armv7）能否用 Docker 源码包构建，取决于 `node` / `golang` 基础镜像是否提供 armv7 变体；若不支持，请改用 `linux-armv7` 二进制包。

### 0.2 二进制包

压缩包内包含 `music-server`、`config.example.toml`、`music.service.example` 与 `DEPLOY.md`，按第 3 节安装即可。

---

## 1. 架构与产物

- Web 前端构建后通过 `go:embed` 打进后端，最终**只有一个服务端二进制**；
- 服务端同时提供 `/api/*` 接口与 SPA 页面，浏览器直接访问 `http://<服务器>:8080`；
- 运行期数据分三类：
  - `data/`：SQLite 用户库与 `jwt_secret`（**必须备份**）；
  - `storage/`：唯一可写文件根，上传/重命名/移动/回收站都在这里（**必须备份**）；
  - `cache/`：标签与封面缓存，删除后会自动重建（可不备份）。
- 需要联网时，服务端会访问 LRCLIB、网易云、QQ、酷狗等在线歌词源；无外网可在设置中开启「离线模式」。

---

## 2. Docker Compose 部署（推荐）

### 2.1 前置要求

- Linux 服务器（x86-64 / arm64 均可），已安装 Docker Engine 与 Compose v2；
- 宿主机端口 `8080` 可用（被占用时可改 `docker-compose.yml` 的端口映射）；
- 仓库代码已放到服务器上（`git clone` 或上传整个项目目录）。

### 2.2 准备目录与配置

以下命令均在仓库的 `deploy/` 目录执行：

```bash
cd deploy

# 1. 生成配置文件（按需修改，尤其只读库路径）
cp config.docker.toml.example config.toml

# 2. 创建运行数据目录
mkdir -p data storage cache

# 3. Linux 宿主机上把目录交给容器内的 music 用户（UID/GID 10001）
#    否则上传、重命名、删除会报 permission denied
sudo chown -R 10001:10001 data storage cache
```

> macOS / Windows 的 Docker Desktop 一般会自动处理属主映射；如果日志里出现权限错误，仍按上面的方式调整。

### 2.3 启动服务

```bash
# 构建镜像并后台启动（首次会下载 Node/Go 基础镜像并编译，耗时较长）
docker compose up -d --build

# 查看状态：STATUS 列出现 healthy 即正常
docker compose ps

# 跟踪日志（Ctrl+C 退出，不会停止服务）
docker compose logs -f music-server
```

### 2.4 创建登录用户

服务端不提供网页注册，首个用户通过命令行创建（会提示输入两遍口令）：

```bash
docker compose run --rm music-server -config /config/config.toml -adduser alice
```

> `run` 会复用同一份配置与数据卷；`-adduser` 执行完毕后容器自动退出。

### 2.5 验证

1. 浏览器打开 `http://<服务器IP>:8080`，用刚创建的用户登录；
2. 确认可以浏览、播放、上传；
3. 桌面客户端中打开「设置 → 服务器地址」，填写 `http://<服务器IP>:8080`：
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
docker compose up -d --build
docker compose ps            # 确认状态为 healthy
```

数据都在 `deploy/data`、`deploy/storage` 与 `config.toml` 中，重建容器不会丢失。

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

### 2.9 可选：反向代理与 HTTPS

服务端默认只监听 HTTP。需要域名/HTTPS 时，可在前面放 Nginx，示例：

```nginx
server {
    listen 443 ssl;
    server_name music.example.com;

    # 证书路径按实际修改
    ssl_certificate     /etc/letsencrypt/live/music.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/music.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        # 上传是分片请求，预留足够大
        client_max_body_size 64m;
    }
}
```

启用后，桌面客户端的服务器地址填 `https://music.example.com`（只支持纯 origin，不能带路径）。

---

## 3. 二进制 + systemd 部署

### 3.1 生成发布包

在开发机的仓库根目录执行：

```bash
make package
# 产物：bin/music-online-service-<版本>-linux-amd64.tar.gz
```

压缩包内包含：

- `music-server`：已嵌入 Web 前端的静态二进制；
- `config.example.toml`：配置样例；
- `music.service.example`：systemd 单元样例；
- `DEPLOY.md`：本文档。

### 3.2 上传并安装

以下第 1 步在开发机执行，其余在服务器执行：

```bash
# 开发机：上传发布包
scp bin/music-online-service-*-linux-amd64.tar.gz user@服务器IP:~/
```

```bash
# 服务器：解压并安装
tar -xzf ~/music-online-service-*-linux-amd64.tar.gz
cd ~/music-online-service-*-linux-amd64

# 创建专用低权限用户与目录
sudo useradd -r -s /usr/sbin/nologin music
sudo mkdir -p /opt/music-server /etc/music
sudo chown -R music:music /opt/music-server

# 安装二进制与配置
sudo install -m 755 music-server /opt/music-server/music-server
sudo cp config.example.toml /etc/music/config.toml
sudo nano /etc/music/config.toml
```

`config.toml` 建议使用绝对路径：

```toml
listen = ":8080"
storage_dir = "/opt/music-server/storage"
cache_dir = "/opt/music-server/cache"
db_path = "/opt/music-server/data/users.db"
```

### 3.3 创建用户并启动

```bash
# 创建首个登录用户
sudo -u music /opt/music-server/music-server -config /etc/music/config.toml -adduser alice

# 安装并启用 systemd 单元
sudo cp music.service.example /etc/systemd/system/music.service
sudo systemctl daemon-reload
sudo systemctl enable --now music
sudo systemctl status music      # active (running)
journalctl -u music -f           # 跟踪日志
```

### 3.4 迁入存量文件（可选）

```bash
rsync -av --progress /path/to/旧文件目录/ user@服务器IP:/opt/music-server/storage/
# rsync 以普通用户执行时属主不是 music，必须回改，否则无法写入
sudo chown -R music:music /opt/music-server/storage
```

浏览器访问 `http://<服务器IP>:8080` 验证即可。

---

## 4. 配置项说明

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `listen` | `:8080` | HTTP 监听地址；Docker 内固定 `:8080`，由 compose 映射宿主机端口 |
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
sudo chown -R 10001:10001 deploy/data deploy/storage deploy/cache
```

systemd 方式执行：

```bash
sudo chown -R music:music /opt/music-server/storage
```

**端口 8080 被占用**

修改 `deploy/docker-compose.yml` 的映射，例如 `"18080:8080"`，然后 `docker compose up -d`；客户端地址相应改成 `http://<IP>:18080`。

**容器状态 unhealthy**

```bash
docker compose logs --tail=100 music-server
```

常见原因：`config.toml` 不存在（Docker 会把缺失的 bind mount 建成目录）、配置路径写错、数据目录无权限。

**在线歌词搜索失败**

容器需要能访问外网 HTTPS。检查 DNS/代理；不需要在线歌词时，在网页「设置 → 离线模式」开启后只使用本地歌词。

**桌面客户端连不上**

- 设置页先点「测试连接」，区分「无法连接」与「不是音乐服务」；
- 确认协议、IP、端口正确，且只填到端口，不带 `/路径`；
- 地址保存后主窗口打不开，可从菜单「服务器 → 服务器地址…」或托盘菜单恢复。

**浏览器能打开但无法登录**

用户尚未创建，按 2.4 / 3.3 创建用户；忘记密码可重新执行 `-adduser`（同名用户会覆盖密码）。

---

## 6. 安全建议

- 不要把服务直接暴露到公网；需要外网访问时使用 HTTPS 反向代理；
- 使用强口令，并定期备份 `data/` 与 `storage/`；
- `config.toml` 与 `data/jwt_secret` 不要提交到版本库或发给他人；
- 只读库使用 `:ro` 挂载，避免服务端误写；
- 不需要在线歌词的机器开启「离线模式」，减少对外请求。

---

## 7. 树莓派一键部署脚本（可选）

适用于 64 位 Raspberry Pi OS，脚本位于部署包的 `deploy/deploy.sh`，需与 `docker-compose.yml` 位于同一目录：

```bash
cd music-online-service-<版本>/deploy
chmod +x deploy.sh          # 若解压后权限丢失
./deploy.sh                 # 首次部署或升级
./deploy.sh adduser         # 创建/重置登录用户
./deploy.sh status          # 查看容器与健康状态
./deploy.sh logs            # 跟踪日志
./deploy.sh backup          # 停机备份配置与数据
```

脚本会检查 Docker 与 Compose、保留已有的 `config.toml`、创建数据目录并在需要时用 `sudo` 修正属主；构建完成后等待健康检查通过并打印访问地址。只读音乐库仍需先编辑 `config.toml` 与 `docker-compose.yml`（见 2.6 节）。
