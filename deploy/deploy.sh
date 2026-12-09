#!/usr/bin/env bash
# 家庭云音乐服务 · 部署与运维菜单
#
# 用法：解压发布包后，在本目录执行 ./deploy.sh
# 菜单提供部署/升级、启动/停止/重启、状态、日志、创建用户、备份与证书重签。
# 服务只监听一个端口：配置 TLS 后该端口即 HTTPS，不额外开放明文 HTTP。
# 首次部署会随机选择一个空闲端口写入 config.toml，之后保持不变。
set -uo pipefail

# 以脚本所在目录为工作目录，避免从其它路径执行时找不到 compose 与配置
cd "$(dirname "$0")"

CONFIG_FILE="config.toml"
ENV_FILE=".env"
CERTS_DIR="certs"
COMPOSE="docker compose"
CONFIG_TEMPLATE=""

# 定位配置样例：运行时包为 config.toml.example，从源码部署的目录为 config.docker.toml.example
detect_template() {
  if [ -f config.toml.example ]; then
    CONFIG_TEMPLATE="config.toml.example"
  elif [ -f config.docker.toml.example ]; then
    CONFIG_TEMPLATE="config.docker.toml.example"
  else
    CONFIG_TEMPLATE=""
  fi
}

# 统一输出：绿色信息、黄色警告、红色错误
info() { printf '\033[32m[信息]\033[0m %s\n' "$1"; }
warn() { printf '\033[33m[警告]\033[0m %s\n' "$1"; }
error() { printf '\033[31m[错误]\033[0m %s\n' "$1" >&2; }

# 操作结束后暂停，让用户看清结果再回菜单
pause_menu() { read -r -p "按回车返回菜单..." _ || true; }

# 兼容 GNU sed（Linux）与 BSD sed（macOS 开发机）的原地替换
sed_in_place() {
  if sed --version >/dev/null 2>&1; then
    sed -i "$@"
  else
    sed -i '' "$@"
  fi
}

# 检查 Docker、Compose v2 与 compose 文件是否就绪
require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    error "未找到 docker，请先安装 Docker Engine"
    return 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    error "未找到 docker compose v2，请安装 Docker Compose 插件"
    return 1
  fi
  if [ ! -f docker-compose.yml ]; then
    error "当前目录缺少 docker-compose.yml，请在解压后的发布包目录执行"
    return 1
  fi
  return 0
}

# 读取目录属主 UID：兼容 GNU stat（Linux）与 BSD stat（macOS 开发机）
dir_owner() {
  if stat -c '%u' "$1" >/dev/null 2>&1; then
    stat -c '%u' "$1"
  else
    stat -f '%u' "$1"
  fi
}

# 从 20000-60000 中选择一个当前未被监听的端口；无法检测时回退到 8443
pick_port() {
  local port i
  for i in $(seq 1 50); do
    port="$(shuf -i 20000-60000 -n 1 2>/dev/null || true)"
    [ -n "$port" ] || break
    if ! ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${port}$"; then
      printf '%s' "$port"
      return 0
    fi
  done
  printf '8443'
}

# 从 config.toml 的 listen 读取端口；支持 ":8443" 与 "0.0.0.0:8443"
read_port() {
  local listen
  listen="$(awk -F'"' '/^[[:space:]]*listen[[:space:]]*=/{print $2; exit}' "$CONFIG_FILE" 2>/dev/null)"
  printf '%s' "${listen##*:}"
}

# 配置文件不存在时才复制样例，并写入一个随机端口；已存在则保留用户配置
ensure_config() {
  if [ -f "$CONFIG_FILE" ]; then
    info "检测到已有 $CONFIG_FILE，保留现有配置"
    ensure_config_tls || return 1
    return 0
  fi

  detect_template
  if [ -z "$CONFIG_TEMPLATE" ]; then
    error "未找到配置样例 config.toml.example"
    return 1
  fi

  cp "$CONFIG_TEMPLATE" "$CONFIG_FILE"
  local port
  port="$(pick_port)"
  # 模板中的 listen 行被替换为本次随机端口；后续以 config.toml 为准
  sed_in_place "s|^listen = .*|listen = \":${port}\"|" "$CONFIG_FILE"
  info "已生成 $CONFIG_FILE，监听端口 ${port}"
}

# 旧版本配置没有 TLS 字段时为它补上，避免升级后仍以明文 HTTP 运行。
# 已有任一 TLS 字段但不成对时不做自动修改，交给用户或报错处理。
ensure_config_tls() {
  local has_cert=0 has_key=0
  grep -qE '^[[:space:]]*tls_cert[[:space:]]*=' "$CONFIG_FILE" && has_cert=1
  grep -qE '^[[:space:]]*tls_key[[:space:]]*=' "$CONFIG_FILE" && has_key=1

  if [ "$has_cert" = "1" ] && [ "$has_key" = "1" ]; then
    return 0
  fi
  if [ "$has_cert" = "1" ] || [ "$has_key" = "1" ]; then
    error "config.toml 的 tls_cert 与 tls_key 不完整，请同时配置或都留空"
    return 1
  fi

  # 备份后追加：证书路径与 compose 的 /certs 挂载一致
  cp "$CONFIG_FILE" "${CONFIG_FILE}.bak"
  cat >> "$CONFIG_FILE" <<'EOF'

# 由 deploy.sh 自动补充：启用 HTTPS（证书目录挂载在 /certs）
tls_cert = "/certs/cert.pem"
tls_key = "/certs/key.pem"
EOF
  info "已为现有配置补充 HTTPS 设置，原文件备份为 ${CONFIG_FILE}.bak"
}

# 把 config.toml 中的端口同步到 .env，供 docker compose 的端口映射使用
sync_port() {
  if [ ! -f "$CONFIG_FILE" ]; then
    error "未找到 $CONFIG_FILE，请先选择「1. 部署 / 升级服务」"
    return 1
  fi

  local port
  port="$(read_port)"
  case "$port" in
    ''|*[!0-9]*)
      error "无法从 config.toml 的 listen 解析端口，请检查 listen = \":端口\""
      return 1
      ;;
  esac
  if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    error "端口 $port 超出 1-65535 范围"
    return 1
  fi

  printf 'MUSIC_PORT=%s\n' "$port" > "$ENV_FILE"
  info "已同步端口 ${port} 到 .env"
}

# 生成自签名 HTTPS 证书：SAN 覆盖 localhost、主机名与当前局域网 IP
ensure_cert() {
  mkdir -p "$CERTS_DIR"

  if [ -s "$CERTS_DIR/cert.pem" ] && [ -s "$CERTS_DIR/key.pem" ]; then
    info "检测到已有 HTTPS 证书，跳过生成"
    return 0
  fi

  if ! command -v openssl >/dev/null 2>&1; then
    error "未找到 openssl，请先安装（sudo apt install -y openssl）"
    return 1
  fi

  local ip host san
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  host="$(hostname 2>/dev/null || echo localhost)"
  san="DNS:localhost,DNS:${host},IP:127.0.0.1"
  if [ -n "$ip" ]; then
    san="${san},IP:${ip}"
  fi

  info "正在生成自签名 HTTPS 证书（SAN: ${san}）"
  if ! openssl req -x509 -nodes -newkey rsa:2048 -sha256 -days 3650 \
    -keyout "$CERTS_DIR/key.pem" -out "$CERTS_DIR/cert.pem" \
    -subj "/CN=music-online-service" -addext "subjectAltName=${san}" >/dev/null 2>&1; then
    error "生成证书失败，请确认 openssl 支持 -addext（1.1.1 及以上）"
    rm -f "$CERTS_DIR/cert.pem" "$CERTS_DIR/key.pem"
    return 1
  fi

  chmod 644 "$CERTS_DIR/cert.pem"
  chmod 640 "$CERTS_DIR/key.pem"

  # 容器内以 UID 10001 运行，需要能读取证书与私钥
  if [ "$(id -u)" = "0" ]; then
    chown 10001:10001 "$CERTS_DIR/cert.pem" "$CERTS_DIR/key.pem"
  elif command -v sudo >/dev/null 2>&1; then
    if ! sudo chown 10001:10001 "$CERTS_DIR/cert.pem" "$CERTS_DIR/key.pem"; then
      error "无法修改证书属主，请手动执行：sudo chown 10001:10001 $CERTS_DIR/*"
      return 1
    fi
  fi

  info "证书已生成：$CERTS_DIR/cert.pem"
  print_trust_hint
}

# 打印 macOS 客户端信任自签名证书的命令
print_trust_hint() {
  cat <<EOF
如需在 macOS 客户端信任该证书：
  1) 把证书复制到 Mac：scp <用户>@<服务器IP>:$(pwd)/$CERTS_DIR/cert.pem .
  2) 执行：sudo security add-trusted-cert -d -r trustRoot \\
       -k /Library/Keychains/System.keychain cert.pem
EOF
}

# 创建运行目录；容器内用户 UID/GID 为 10001，属主不一致时用 sudo 修正
ensure_dirs() {
  # plugins 存放只读插件代码（发布包自带），不需要容器用户写权限
  mkdir -p data storage cache plugins

  local need_chown=0 dir
  for dir in data storage cache; do
    if [ "$(dir_owner "$dir")" != "10001" ]; then
      need_chown=1
    fi
  done

  if [ "$need_chown" = "1" ]; then
    if [ "$(id -u)" = "0" ]; then
      chown -R 10001:10001 data storage cache
    elif command -v sudo >/dev/null 2>&1; then
      sudo chown -R 10001:10001 data storage cache
    else
      error "需要把 data/storage/cache 属主改为 10001:10001，请用 root 或安装 sudo 后重试"
      return 1
    fi
    info "已将 data/storage/cache 属主调整为 10001:10001"
  fi
}

# 轮询容器健康状态；超时则输出最近日志便于排查
wait_healthy() {
  local retries="${1:-60}" i cid
  info "等待服务健康检查通过..."
  for i in $(seq 1 "$retries"); do
    cid="$($COMPOSE ps -q music-server 2>/dev/null || true)"
    if [ -n "$cid" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null)" = "healthy" ]; then
      info "服务已就绪"
      return 0
    fi
    sleep 2
  done

  warn "健康检查超时，最近日志如下："
  $COMPOSE logs --tail=50 music-server || true
  return 1
}

# 打印当前访问地址：优先使用局域网 IP，端口来自配置
print_url() {
  local ip port
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  port="$(read_port)"
  if [ -n "$ip" ] && [ -n "$port" ]; then
    info "访问地址：https://$ip:$port"
  else
    info "访问地址：https://<服务器IP>:<端口>（端口见 config.toml 的 listen）"
  fi
}

# 首次部署或升级：生成证书与端口，构建镜像并启动
do_deploy() {
  require_docker || return 1
  ensure_config || return 1
  ensure_cert || return 1
  sync_port || return 1
  ensure_dirs || return 1

  info "开始构建并启动服务（首次构建会下载基础镜像，请稍候）"
  if ! $COMPOSE up -d --build; then
    error "构建或启动失败，请查看上面的输出"
    return 1
  fi

  if ! wait_healthy; then
    error "服务未能通过健康检查"
    return 1
  fi

  info "部署完成"
  print_url
  info "如果还没有账号，请选择菜单「7. 创建 / 重置用户」"
}

# 启动已部署的服务（容器不存在时会按 compose 创建）
do_start() {
  require_docker || return 1
  sync_port || return 1
  if ! $COMPOSE up -d; then
    error "启动失败，请查看上面的输出"
    return 1
  fi
  info "服务已启动"
  print_url
}

# 停止服务（不删除容器与数据）
do_stop() {
  require_docker || return 1
  if ! $COMPOSE stop music-server; then
    error "停止失败，请查看上面的输出"
    return 1
  fi
  info "服务已停止"
}

# 重启服务：先同步端口，再让 compose 按最新配置重建（端口变化时 restart 不会更新映射）
do_restart() {
  require_docker || return 1
  sync_port || return 1
  if ! $COMPOSE up -d; then
    error "重启失败；若容器尚未创建，请先选择「1. 部署 / 升级服务」"
    return 1
  fi
  wait_healthy || return 1
  info "服务已重启"
  print_url
}

# 查看容器状态与健康检查结果
do_status() {
  require_docker || return 1
  $COMPOSE ps

  local cid
  cid="$($COMPOSE ps -q music-server 2>/dev/null || true)"
  if [ -n "$cid" ]; then
    docker inspect -f '容器健康状态: {{if .State.Health}}{{.State.Health.Status}}{{else}}未配置健康检查{{end}}' "$cid"
    print_url
  else
    warn "容器尚未创建，请先选择「1. 部署 / 升级服务」"
  fi
}

# 查看日志：先输出最近 200 行，再询问是否持续跟踪
do_logs() {
  require_docker || return 1
  if ! $COMPOSE logs --tail=200 music-server; then
    error "无法读取日志，请确认服务已创建"
    return 1
  fi

  local follow
  read -r -p "是否持续跟踪日志？按 Ctrl+C 返回菜单 [y/N]: " follow || return 0
  case "$follow" in
    y|Y)
      # 捕获 Ctrl+C：只结束日志跟踪，不退出整个菜单
      trap 'echo; info "已停止跟踪日志"' INT
      $COMPOSE logs -f music-server || true
      trap - INT
      ;;
  esac
}

# 创建或重置登录用户：-adduser 会交互提示输入两遍密码
do_adduser() {
  require_docker || return 1
  if [ ! -f "$CONFIG_FILE" ]; then
    error "未找到 $CONFIG_FILE，请先选择「1. 部署 / 升级服务」"
    return 1
  fi

  local username
  read -r -p "请输入要创建或重置的用户名: " username || return 0
  # 拒绝空值、空白与以 - 开头的名字，避免被当成命令行参数
  case "$username" in
    ""|*[[:space:]]*|-*)
      error "用户名不能为空、不能包含空白，也不能以 - 开头"
      return 1
      ;;
  esac

  info "接下来会提示输入两遍密码"
  if ! $COMPOSE run --rm music-server -config /config/config.toml -adduser "$username"; then
    error "创建用户失败，请查看上面的输出"
    return 1
  fi
  info "用户 $username 已创建或密码已更新"
}

# 重新签发证书：IP 变化或需要更换证书时使用，所有客户端都需重新信任
regen_cert() {
  if [ -f "$CERTS_DIR/cert.pem" ] || [ -f "$CERTS_DIR/key.pem" ]; then
    warn "重新签发后，所有客户端都需要重新信任新证书"
    local confirm
    read -r -p "确认重新签发？[y/N]: " confirm || return 0
    case "$confirm" in
      y|Y) ;;
      *) info "已取消"; return 0 ;;
    esac
    rm -f "$CERTS_DIR/cert.pem" "$CERTS_DIR/key.pem"
  fi

  ensure_cert || return 1
  info "如服务正在运行，请选择「4. 重启服务」以加载新证书"
}

# 停机备份：SQLite 在停机状态下复制才能保证一致性
do_backup() {
  require_docker || return 1
  if [ ! -f "$CONFIG_FILE" ]; then
    error "未找到 $CONFIG_FILE，请先选择「1. 部署 / 升级服务」"
    return 1
  fi

  local name rc=0
  name="backup-$(date +%F-%H%M%S).tar.gz"

  info "停止服务以保证数据一致"
  $COMPOSE stop music-server >/dev/null 2>&1 || true

  # 插件代码也纳入备份：恢复后无需重新安装插件
  tar -czf "$name" "$CONFIG_FILE" data storage plugins || rc=$?

  info "重新启动服务"
  $COMPOSE start music-server >/dev/null 2>&1 || true

  if [ "$rc" != "0" ]; then
    error "备份失败，请检查磁盘空间后重试"
    return 1
  fi
  info "备份完成：$(pwd)/$name"
}

# 主菜单
show_menu() {
  cat <<'EOF'
========================================
  家庭云音乐服务 · 部署与运维
========================================
  1) 部署 / 升级服务
  2) 启动服务
  3) 停止服务
  4) 重启服务
  5) 查看运行状态
  6) 查看日志
  7) 创建 / 重置用户
  8) 备份数据
  9) 重新签发 HTTPS 证书
  0) 退出
========================================
EOF
}

while true; do
  show_menu
  read -r -p "请选择 [0-9]: " choice || exit 0
  case "$choice" in
    1) do_deploy; pause_menu ;;
    2) do_start; pause_menu ;;
    3) do_stop; pause_menu ;;
    4) do_restart; pause_menu ;;
    5) do_status; pause_menu ;;
    6) do_logs; pause_menu ;;
    7) do_adduser; pause_menu ;;
    8) do_backup; pause_menu ;;
    9) regen_cert; pause_menu ;;
    0) info "已退出"; exit 0 ;;
    *) warn "无效选项，请重新输入"; sleep 1 ;;
  esac
done
