#!/usr/bin/env bash
# 生成发布产物：
#   1) Docker 源码包：含仓库源码与 deploy/，用户在服务器上执行 docker compose up -d --build；
#   2) 二进制包：linux/amd64、linux/arm64、linux/armv7，各自的首页前端已通过 go:embed 打入；
#   3) sha256sums.txt：所有压缩包的校验和。
#
# 用法：
#   scripts/package-release.sh
#   VERSION=v0.1.0 scripts/package-release.sh
#   ALLOW_DIRTY=1 scripts/package-release.sh   # 仅本地试跑：允许工作区有未提交改动
#
# 依赖：go、node、pnpm、git、tar、sha256sum 或 shasum（macOS）。
set -euo pipefail

# 切到仓库根目录，保证相对路径与 CI/本地执行一致
cd "$(dirname "$0")/.."

# 版本号优先取显式传入值，否则使用 git describe（带 -dirty 便于识别非正式构建）
VERSION="${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo dev)}"
# 产物输出目录：bin/ 已被 .gitignore 忽略
OUT_DIR="${OUT_DIR:-bin/release}"
# 支持的架构：amd64 覆盖 Intel/AMD，arm64 覆盖 ARM64/鲲鹏/昇腾，armv7 覆盖 32 位 ARM
ARCHES=(amd64 arm64 armv7)

# 发布包必须对应已提交代码；否则包内容与版本号可能不一致。
# web/dist 是前端构建产物，会在下方构建时被覆盖，因此不计入「脏工作区」判断。
if [ -n "$(git status --porcelain -- . ':(exclude)web/dist')" ] && [ "${ALLOW_DIRTY:-0}" != "1" ]; then
  echo "工作区有未提交改动，请先提交再用 ALLOW_DIRTY=1 试跑" >&2
  exit 1
fi

# 记录构建前 web/dist 是否干净：结束时恢复被构建覆盖的占位页，
# 避免本地连续执行两次 release 时因 index.html 被改写而误判为脏工作区。
WEB_DIST_WAS_CLEAN=0
if git diff --quiet -- web/dist/index.html; then
  WEB_DIST_WAS_CLEAN=1
fi
restore_web_dist() {
  if [ "$WEB_DIST_WAS_CLEAN" = "1" ]; then
    git checkout -- web/dist/index.html 2>/dev/null || true
  fi
}
trap restore_web_dist EXIT

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

# 前端只需构建一次：产物 web/dist 会被各架构的 go:embed 复用
echo "==> 构建 Web 前端"
(cd frontend && pnpm install --frozen-lockfile && pnpm build)

# 按架构编译二进制并组装发布包
build_binary() {
  local arch="$1" goarch goarm
  case "$arch" in
    amd64) goarch=amd64 ;;
    arm64) goarch=arm64 ;;
    armv7) goarch=arm; goarm=7 ;;
    *) echo "不支持的架构: $arch" >&2; return 1 ;;
  esac

  local pkg="music-online-service-${VERSION}-linux-${arch}"
  local stage="${OUT_DIR}/${pkg}"
  mkdir -p "$stage"

  echo "==> 编译 ${pkg}"
  if [ -n "${goarm:-}" ]; then
    env CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" GOARM="$goarm" \
      go build -trimpath -ldflags="-s -w" -o "${stage}/music-server" ./cmd/server
  else
    env CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "${stage}/music-server" ./cmd/server
  fi

  # 二进制包同时带上配置样例、systemd 单元与部署文档，解压即可按文档安装
  cp config.example.toml "$stage/"
  cp deploy/music.service.example "$stage/"
  cp deploy/README.md "$stage/DEPLOY.md"

  tar -czf "${OUT_DIR}/${pkg}.tar.gz" -C "$OUT_DIR" "$pkg"
  rm -rf "$stage"
}

for arch in "${ARCHES[@]}"; do
  build_binary "$arch"
done

# Docker 源码包：使用 git archive 只打包已跟踪文件，
# 自动排除 node_modules、运行数据、本地配置等未入库内容。
DOCKER_PKG="music-online-service-${VERSION}-docker-src"
echo "==> 生成 ${DOCKER_PKG}.tar.gz"
git archive --format=tar.gz --prefix="${DOCKER_PKG}/" -o "${OUT_DIR}/${DOCKER_PKG}.tar.gz" HEAD

# 校验和：Linux 使用 sha256sum，macOS 回退到 shasum -a 256
echo "==> 生成 sha256sums.txt"
(
  cd "$OUT_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum ./*.tar.gz > sha256sums.txt
  else
    shasum -a 256 ./*.tar.gz > sha256sums.txt
  fi
)

echo "==> 发布产物已生成："
ls -lh "$OUT_DIR"
