#!/usr/bin/env bash
# 树莓派部署脚本（64 位 Raspberry Pi OS + Docker Compose v2）
#
# 用法（在解压后的 deploy 目录执行）：
#   ./deploy.sh            首次部署或升级：准备配置/目录，构建并启动，等待健康检查
#   ./deploy.sh adduser    创建或重置登录用户（交互输入两遍密码）
#   ./deploy.sh status     查看容器状态与健康检查结果
#   ./deploy.sh logs       跟踪服务日志
#   ./deploy.sh backup     停机备份 config.toml、data、storage，然后恢复服务
#
# 说明：脚本必须与 docker-compose.yml、config.docker.toml.example 位于同一目录，
# 且上层目录保留完整源码（compose 的构建上下文是仓库根目录）。
set -euo pipefail

# 以脚本所在目录为工作目录，避免用户在其它路径执行时找不到文件
cd "$(dirname "$0")"

# 固定文件名与 Compose 命令，后续统一引用
CONFIG_FILE="config.toml"
COMPOSE="docker compose"

# 统一输出：绿色信息、黄色警告、红色错误
info() { printf '\033[32m[信息]\033[0m %s\n' "$1"; }
warn() { printf '\033[33m[警告]\033[0m %s\n' "$1"; }
fail() { printf '\033[31m[错误]\033[0m %s\n' "$1" >&2; exit 1; }

# 打印用法
usage() {
  cat <<'EOF'
用法：./deploy.sh [命令]

命令：
  deploy   首次部署或升级（默认）
  adduser  创建或重置登录用户
  status   查看容器状态
  logs     跟踪日志
  backup   停机备份配置与数据
EOF
}

# 检查 Docker 与 Compose v2 是否存在
require_docker() {
  command -v docker >/dev/null 2>&1 || fail "未找到 docker，请先安装 Docker Engine"
  docker compose version >/dev/null 2>&1 || fail "未找到 docker compose v2，请安装 Docker Compose 插件"
}

# 检查 CPU 架构：脚本按 64 位 ARM 设计，其它架构只提示不阻止
check_arch() {
  local arch
  arch="$(uname -m)"
  case "$arch" in
    aarch64|arm64) ;;
    *) warn "当前架构为 $arch，本脚本按 64 位 ARM 编写，请确认镜像可在本机运行" ;;
  esac
}

# 配置文件不存在时才复制样例，避免升级时覆盖用户已有的只读库配置
ensure_config() {
  if [ -f "$CONFIG_FILE" ]; then
    info "检测到已有 $CONFIG_FILE，保留现有配置"
  else
    cp config.docker.toml.example "$CONFIG_FILE"
    info "已生成 $CONFIG_FILE，如需挂载只读音乐库请先编辑后再重新执行"
  fi
}

# 创建运行目录；容器内用户 UID/GID 为 10001，属主不一致时用 sudo 修正
ensure_dirs() {
  mkdir -p data storage cache

  local need_chown=0 dir
  for dir in data storage cache; do
    if [ "$(stat -c '%u' "$dir")" != "10001" ]; then
      need_chown=1
    fi
  done

  if [ "$need_chown" = "1" ]; then
    if [ "$(id -u)" = "0" ]; then
      chown -R 10001:10001 data storage cache
    elif command -v sudo >/dev/null 2>&1; then
      sudo chown -R 10001:10001 data storage cache
    else
      fail "需要把 data/storage/cache 属主改为 10001:10001，请用 root 或安装 sudo 后重试"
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

# 首次部署或升级：构建镜像并启动
deploy() {
  require_docker
  check_arch
  ensure_config
  ensure_dirs

  info "开始构建并启动服务（首次构建需要下载基础镜像，耗时较长）"
  $COMPOSE up -d --build

  wait_healthy || fail "服务未能通过健康检查，请按上面的日志排查"

  # 尽量给出可直接访问的局域网地址；取不到时退化为提示
  local ip
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  if [ -n "$ip" ]; then
    info "部署完成，可在浏览器访问 http://$ip:8080"
  else
    info "部署完成，可在浏览器访问 http://<树莓派IP>:8080"
  fi
  info "首次使用请执行：./deploy.sh adduser"
}

# 创建或重置登录用户：-adduser 会交互提示输入两遍密码
create_user() {
  require_docker
  [ -f "$CONFIG_FILE" ] || fail "未找到 $CONFIG_FILE，请先执行 ./deploy.sh"

  local username
  read -r -p "请输入要创建或重置的用户名: " username
  [ -n "$username" ] || fail "用户名不能为空"

  info "接下来会提示输入两遍密码"
  $COMPOSE run --rm music-server -config /config/config.toml -adduser "$username"
  info "用户 $username 已创建或密码已更新"
}

# 查看容器状态与健康检查详情
show_status() {
  require_docker
  $COMPOSE ps

  local cid
  cid="$($COMPOSE ps -q music-server 2>/dev/null || true)"
  if [ -n "$cid" ]; then
    docker inspect -f '容器健康状态: {{if .State.Health}}{{.State.Health.Status}}{{else}}未配置健康检查{{end}}' "$cid"
  else
    warn "容器尚未创建，请先执行 ./deploy.sh"
  fi
}

# 跟踪日志
show_logs() {
  require_docker
  $COMPOSE logs -f --tail=100 music-server
}

# 停机备份：SQLite 在停机状态下复制才能保证一致性
backup() {
  require_docker
  [ -f "$CONFIG_FILE" ] || fail "未找到 $CONFIG_FILE，请先执行 ./deploy.sh"

  local name rc=0
  name="backup-$(date +%F-%H%M%S).tar.gz"

  info "停止服务以保证数据一致"
  $COMPOSE stop music-server

  tar -czf "$name" "$CONFIG_FILE" data storage || rc=$?

  info "重新启动服务"
  $COMPOSE start music-server || true

  [ "$rc" = "0" ] || fail "备份失败，请检查磁盘空间后重试"
  info "备份完成：$(pwd)/$name"
}

# 命令分发：默认执行部署
case "${1:-deploy}" in
  deploy) deploy ;;
  adduser) create_user ;;
  status) show_status ;;
  logs) show_logs ;;
  backup) backup ;;
  -h|--help|help) usage ;;
  *) fail "未知命令：$1（可用：deploy|adduser|status|logs|backup）" ;;
esac
