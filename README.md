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

## 部署到 Ubuntu 服务器

目标机为 x86-64 老机（2012 年、16G 内存）。先在本机交叉编译：

```bash
make build-linux   # 产物：bin/music-server-linux-amd64（静态编译，目标机零依赖）
```

以下第 1 步在本机执行，其余步骤均在服务器上执行：

**1. 上传编译产物到服务器**（本机执行，在仓库根目录）

```bash
# 把二进制、配置样例与 systemd 单元样例一起传到服务器家目录
scp bin/music-server-linux-amd64 config.example.toml deploy/music.service.example user@服务器IP:~/
```

**2. 创建系统用户与目录**

```bash
# 创建无法登录的专用低权限用户 music
sudo useradd -r -s /usr/sbin/nologin music
# 建程序目录与配置目录，程序目录归 music 用户（存放二进制与运行数据）
sudo mkdir -p /opt/music-server /etc/music
sudo chown -R music:music /opt/music-server
```

**3. 放置二进制与 config.toml**

```bash
# 安装二进制并加执行权限（第 1 步已传到家目录）
sudo install -m 755 ~/music-server-linux-amd64 /opt/music-server/music-server
# 复制配置样例为 /etc/music/config.toml 后按需修改
sudo cp ~/config.example.toml /etc/music/config.toml
sudo nano /etc/music/config.toml
```

`config.toml` 建议用绝对路径（均在 music 用户可写的 /opt/music-server 下）：

```toml
listen = ":8080"                                # 局域网监听地址
storage_dir = "/opt/music-server/storage"       # 文件存储目录
cache_dir = "/opt/music-server/cache"           # 标签/封面缓存目录
db_path = "/opt/music-server/data/users.db"     # 用户库与 jwt_secret 所在目录
```

创建首个登录用户（读两遍口令，写入上述数据库）：

```bash
sudo -u music /opt/music-server/music-server -config /etc/music/config.toml -adduser alice
```

**4. rsync 存量文件进存储目录**

```bash
# 在任一有旧文件的机器上执行，把存量音乐/文件迁入存储目录（40G 级别可断点续传）
rsync -av --progress /path/to/旧文件目录/ user@服务器IP:/opt/music-server/storage/
# rsync 以普通用户执行时，迁入内容的属主是执行者而非 music，
# 必须回改属主，否则服务无法写入（重命名/移动/回收站/上传都会 permission denied）
sudo chown -R music:music /opt/music-server/storage
```

**5. systemd 启用**

```bash
# 单元样例第 1 步已传到家目录
sudo cp ~/music.service.example /etc/systemd/system/music.service
sudo systemctl daemon-reload
sudo systemctl enable --now music   # 开机自启并立即拉起，崩溃自动重启
```

**6. 局域网访问验证**

浏览器打开 `http://<服务器IP>:8080`，用步骤 3 创建的用户登录，确认能浏览、播放、上传即部署成功。
