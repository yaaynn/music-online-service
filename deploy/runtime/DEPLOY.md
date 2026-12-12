# 家庭云音乐服务 · Docker 运行时部署

本包已包含对应架构编译好的 `music-server`（Web 前端已嵌入）。运行只需要 Docker，**不需要安装 Go、Node，也不需要在服务器上编译源码**。

服务默认启用 HTTPS：只监听一个端口，避免 token 与音频流在局域网中以明文传输。

## 1. 环境要求

- Linux 服务器或树莓派（按下载的包选择 amd64 / arm64 / armv7）
- Docker Engine 与 Docker Compose v2
- 解压工具 7z：`sudo apt install -y p7zip-full`
- 证书生成工具：`sudo apt install -y openssl`（树莓派系统通常已自带）
- 建议至少 500 MB 可用磁盘（不含音乐文件本身）

检查环境：

```bash
docker --version
docker compose version
openssl version
```

## 2. 快速开始

```bash
# 1. 校验压缩包（可选但建议）
sha256sum -c sha256sums.txt

# 2. 解压并进入目录
7z x music-online-service-<版本>-linux-arm64.7z
cd music-online-service-<版本>-linux-arm64

# 3. 如果解压后没有执行权限（例如在 Windows 解压后上传），补一次
chmod +x deploy.sh

# 4. 启动菜单
./deploy.sh
```

在菜单中依次选择：

1. **1. 部署 / 升级服务**：自动生成配置、随机端口、HTTPS 证书与数据目录，构建镜像并启动
2. **7. 创建 / 重置用户**：输入用户名，按提示设置两遍密码
3. 按菜单输出的地址访问，例如 `https://192.168.1.20:38472`

> 首次部署会拉取 `alpine` 基础镜像并构建本地镜像；之后重启不会重复下载。

**首次访问会提示证书不受信任**，这是自签名证书的正常现象，按 5.2 节在客户端信任一次即可。

## 3. 菜单说明

| 选项 | 作用 | 使用场景 |
| --- | --- | --- |
| 1. 部署 / 升级服务 | 生成配置、证书、端口、目录，构建并启动，健康检查 | 首次部署、更新版本 |
| 2. 启动服务 | 启动已有容器 | 手动停止后恢复 |
| 3. 停止服务 | 停止容器，保留数据 | 维护、迁移前 |
| 4. 重启服务 | 同步端口后重建容器 | 修改端口、只读库或配置后 |
| 5. 查看运行状态 | 显示容器状态、健康检查与访问地址 | 确认服务是否正常 |
| 6. 查看日志 | 最近 200 行日志，可选择持续跟踪 | 启动失败、播放异常 |
| 7. 创建 / 重置用户 | 创建账号或覆盖同名账号密码 | 首次使用、忘记密码 |
| 8. 备份数据 | 停机打包配置与数据后自动恢复服务 | 升级前、定期备份 |
| 9. 重新签发 HTTPS 证书 | 重新生成证书并提示客户端重新信任 | 服务器 IP 变化、证书过期 |
| 0. 退出 | 退出菜单 | — |

所有操作完成后都会回到菜单；按 `Ctrl+C` 只会中断当前操作。

## 4. 目录与数据

| 宿主机路径 | 容器路径 | 说明 |
| --- | --- | --- |
| `config.toml` | `/config/config.toml` | 配置，首次部署自动生成 |
| `certs/` | `/certs` | HTTPS 证书与私钥，**不要外传** |
| `data/` | `/data` | SQLite 数据库、`jwt_secret` 与插件数据，**必须备份** |
| `storage/` | `/storage` | 上传文件与回收站，**必须备份** |
| `cache/` | `/cache` | 标签/封面缓存，可删除重建 |
| `plugins/` | `/plugins` | 插件清单、WASM 与页面，只读挂载 |

这些目录都在解压目录内。停止或删除容器不会丢数据，只有手动删除目录才会。

## 5. 端口与 HTTPS

### 5.1 端口规则

- 服务只监听一个端口，启用 TLS 后该端口就是 HTTPS，不再提供明文 HTTP
- 首次部署会从 `20000-60000` 中随机选择一个空闲端口，写入 `config.toml`：

```toml
listen = ":38472"
```

- 之后以 `config.toml` 为准，端口不会自己变化
- 修改端口：编辑 `config.toml` 的 `listen`，然后在菜单选择「4. 重启服务」；脚本会把端口同步到 `.env` 并重建容器
- 不要单独修改 `docker-compose.yml` 的端口，它使用 `.env` 中的 `MUSIC_PORT`

### 5.2 信任自签名证书

证书位于 `certs/cert.pem`。不信任时浏览器会拦截，桌面客户端也会拒绝连接。

**桌面客户端（推荐）**：连接 HTTPS 地址时，客户端会弹出证书确认框，显示主体、有效期与 SHA-256 指纹。确认是自家服务器后，可选择「仅本次信任」或「始终信任此证书」：

- 「仅本次」不落盘，退出客户端后失效；
- 「始终信任」只在当前客户端内按「地址 + 指纹」固定，不修改系统钥匙串；
- 服务器重新签发证书后指纹变化，客户端会重新要求确认；
- 可在「设置 → 服务器证书」查看已信任记录并撤销。

首次信任前，建议在服务器上核对指纹：

```bash
openssl x509 -noout -fingerprint -sha256 -in certs/cert.pem
```

**浏览器访问**：浏览器没有应用内信任入口，需要把证书加入系统信任，或使用受信任证书的反向代理。macOS 系统信任命令如下（影响整台机器，按需使用）：

```bash
# 在树莓派上把证书复制到 Mac
scp <用户>@<服务器IP>:<解压目录>/certs/cert.pem .

# 在 Mac 上导入为受信任根证书
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain cert.pem
```

也可以双击 `cert.pem`，在「钥匙串访问」中添加到「系统」，并把信任设置为「始终信任」。

Windows / iOS / Android 浏览器同理，需要把 `cert.pem` 安装到系统证书存储并设为受信任。

> 证书的 SAN 包含生成时的服务器 IP、主机名与 localhost。通过其他地址访问会提示证书不匹配。

### 5.3 重新签发证书

服务器 IP 变化、证书过期或需要重置信任关系时：

1. 菜单选择「9. 重新签发 HTTPS 证书」
2. 选择「4. 重启服务」
3. 所有客户端重新执行 5.2 的信任步骤

建议在路由器上给树莓派设置固定 IP（DHCP 保留），减少重签次数。

### 5.4 时区

容器已安装 `tzdata`，默认使用 UTC。需要固定时区时，在 `docker-compose.yml` 的服务下增加：

```yaml
environment:
  - TZ=Asia/Shanghai
```

### 5.5 只读音乐库

1. 在 `docker-compose.yml` 中取消注释并改成实际路径：

```yaml
volumes:
  - /mnt/music:/libraries/music:ro
```

2. 在 `config.toml` 末尾增加：

```toml
[[libraries]]
name = "音乐库"
path = "/libraries/music"
```

3. 菜单选择「4. 重启服务」。

只读库支持浏览、播放和下载，不接受上传或修改；`:ro` 挂载可避免服务端误写。

### 5.6 插件

发布包自带 `plugins/` 目录（只读挂载到容器的 `/plugins`），内置一个默认停用的示例下载器。

- 在网页侧栏进入「插件」，确认来源可信后手动启用
- 插件在独立 WASM 沙箱中运行，只能使用清单声明的 `http`（下载代理）与 `import`（导入存储）能力
- 网络访问由 `allowed_hosts` 白名单约束；下载文件先落在 `data/plugins/<插件id>/`，再由主程序校验后导入
- 停用插件立即生效；插件代码更新后重启容器即可重新加载
- 自行安装插件：把插件目录（含 `plugin.toml`、`plugin.wasm`）放入 `plugins/`，重启服务

## 6. 备份与恢复

菜单「8. 备份数据」会自动停机、打包 `config.toml`、`data/`、`storage/`、`plugins/`，然后恢复服务，生成 `backup-日期-时间.tar.gz`。

手动备份：

```bash
docker compose stop music-server
tar -czf backup-$(date +%F).tar.gz config.toml data storage
docker compose start music-server
```

恢复：

```bash
docker compose stop music-server
tar -xzf backup-日期-时间.tar.gz
docker compose start music-server
```

恢复前建议先备份当前数据；`cache/` 与 `certs/` 不必备份，证书可重新签发。

## 7. 升级

1. 下载新版本包，解压到新目录
2. 把旧目录的 `config.toml`、`certs/`、`data/`、`storage/`、`cache/` 复制到新目录
3. 在新目录执行 `./deploy.sh`，选择「1. 部署 / 升级服务」
4. 验证正常后再删除旧目录

跨较大版本升级前，先执行菜单「8. 备份数据」。旧版配置如果没有 `tls_cert` / `tls_key`，部署脚本会备份原文件并自动补充 HTTPS 配置。

## 8. 客户端连接

macOS 客户端安装后打开「设置 → 服务器地址」：

- 填写 `https://<服务器IP>:<端口>`，端口以菜单「5. 查看运行状态」输出为准
- 先点「测试连接」，成功后再保存连接
- 只填协议、IP 和端口，不要带 `/路径`
- 未信任证书时连接会失败，先完成 5.2

## 9. 常见问题

**提示 `7z: command not found`**

```bash
sudo apt update && sudo apt install -y p7zip-full
```

**提示缺少 `docker compose`**

安装 Docker Compose v2 插件后重试；`docker-compose`（v1）不受支持。

**提示缺少 `openssl`**

```bash
sudo apt install -y openssl
```

**`deploy.sh` 没有执行权限**

```bash
chmod +x deploy.sh
```

**浏览器提示「您的连接不是私密连接」或客户端证书错误**

自签名证书尚未被信任：桌面客户端在证书确认框中选择信任；浏览器按 5.2 安装 `certs/cert.pem`。IP 变化后需重新签发并重新确认。

**修改了端口但访问不了**

确认修改的是 `config.toml` 的 `listen`，并通过菜单「4. 重启服务」重建容器；不要只改 `docker-compose.yml`。

**容器状态 unhealthy**

菜单「6. 查看日志」。常见原因：证书文件不可读、`config.toml` 路径错误、端口被占用。

**上传、重命名、删除报 permission denied**

```bash
sudo chown -R 10001:10001 data storage cache
```

然后菜单「4. 重启服务」。

**忘记登录密码**

菜单「7. 创建 / 重置用户」，输入同名账号即可覆盖密码。

**在线歌词搜索失败**

容器需要访问外网 HTTPS；不需要在线歌词时，可在网页「设置 → 离线模式」开启。

## 10. 安全建议

- 不要使用明文 HTTP 访问；本包默认只提供 HTTPS
- 不要把服务端口直接暴露到公网，外网访问建议使用 VPN 或带受信任证书的反向代理
- 使用强密码，并定期备份 `data/` 与 `storage/`
- `config.toml`、`certs/key.pem` 与 `data/jwt_secret` 不要提交到版本库或发给他人
- 只读音乐库使用 `:ro` 挂载
- 不需要在线歌词时开启「离线模式」，减少对外请求
