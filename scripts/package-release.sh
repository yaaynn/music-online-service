#!/usr/bin/env bash
# 生成发布产物：面向预编译二进制的 Docker 运行时包。
#
# 每个架构包内含：
#   music-server            已嵌入 Web 前端的静态二进制（对应架构）
#   config.toml.example     容器路径的配置样例
#   Dockerfile              运行时镜像：只复制二进制，不编译源码
#   docker-compose.yml      端口、配置与数据目录映射
#   .dockerignore           避免把数据目录发给 Docker 守护进程
#   deploy.sh               菜单式部署与运维脚本
#   DEPLOY.md               本包部署说明
#
# 用法：
#   scripts/package-release.sh
#   VERSION=v0.1.0 scripts/package-release.sh
#   ALLOW_DIRTY=1 scripts/package-release.sh   # 仅本地试跑：允许工作区有未提交改动
#
# 依赖：go、node、pnpm、7z、sha256sum 或 shasum（macOS）。
set -euo pipefail

# 切到仓库根目录，保证相对路径与 CI/本地执行一致
cd "$(dirname "$0")/.."

# 版本号优先取显式传入值，否则使用 git describe（带 -dirty 便于识别非正式构建）
VERSION="${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo dev)}"
# 产物输出目录：bin/ 已被 .gitignore 忽略
OUT_DIR="${OUT_DIR:-bin/release}"
# 支持的架构：amd64 覆盖 Intel/AMD，arm64 覆盖 ARM64/鲲鹏/昇腾/64 位树莓派，armv7 覆盖 32 位 ARM
ARCHES=(amd64 arm64 armv7)

# 发布包对应三类版本，校验规则分开处理：
#   - 服务端软件版本：VERSION 必须与 internal/version/version.json 一致
#   - 客户端软件版本：frontend/package.json 与 frontend/electron/version.json 必须彼此一致，
#     但允许与服务端不同（客户端可先行发版，服务端代码未动时不必跟着升版本）
#   - 协议版本：两端 compat 必须相同，接口契约错配会直接阻断
# 非数字版本（如 dev、git describe 的 -dirty 后缀）跳过强制校验，仅用于本地试跑。
VERSION_NUM="${VERSION#v}"
if [[ "$VERSION_NUM" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  META_VERSION=$(node -p "require('./internal/version/version.json').appVersion")
  FRONTEND_VERSION=$(node -p "require('./frontend/package.json').version")
  ELECTRON_VERSION=$(node -p "require('./frontend/electron/version.json').appVersion")
  META_COMPAT=$(node -p "require('./internal/version/version.json').compat")
  ELECTRON_COMPAT=$(node -p "require('./frontend/electron/version.json').compat")
  if [ "$VERSION_NUM" != "$META_VERSION" ]; then
    echo "服务端版本不一致：VERSION=$VERSION_NUM，服务端=$META_VERSION" >&2
    exit 1
  fi
  if [ "$FRONTEND_VERSION" != "$ELECTRON_VERSION" ]; then
    echo "客户端版本不一致：前端=$FRONTEND_VERSION，桌面壳=$ELECTRON_VERSION" >&2
    exit 1
  fi
  if [ "$META_COMPAT" != "$ELECTRON_COMPAT" ]; then
    echo "协议版本不一致：服务端=$META_COMPAT，客户端=$ELECTRON_COMPAT" >&2
    exit 1
  fi
  # 客户端先行发版属于正常情况：只提示，不阻断
  if [ "$VERSION_NUM" != "$FRONTEND_VERSION" ]; then
    echo "提示：服务端 $VERSION_NUM 与客户端 $FRONTEND_VERSION 版本不同，协议 $META_COMPAT 一致，允许发布" >&2
  fi
fi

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

# 选择可用的 7z 命令：p7zip 通常为 7z/7za，官方新版为 7zz
if command -v 7z >/dev/null 2>&1; then
  SEVEN_ZIP=7z
elif command -v 7zz >/dev/null 2>&1; then
  SEVEN_ZIP=7zz
elif command -v 7za >/dev/null 2>&1; then
  SEVEN_ZIP=7za
else
  echo "未找到 7z 命令，请安装 p7zip（macOS: brew install p7zip）" >&2
  exit 1
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

# 前端只需构建一次：产物 web/dist 会被各架构的 go:embed 复用
echo "==> 构建 Web 前端"
(cd frontend && pnpm install --frozen-lockfile && pnpm build)

# 发布包必须内嵌真实前端：占位页或缺失资源都会导致正式版白屏。
# 这里在编译 Go 之前做硬校验，避免把坏包发出去。
if ! grep -q '<div id="root"></div>' web/dist/index.html; then
  echo "前端构建产物无效：web/dist/index.html 不是应用入口（仍是占位页）" >&2
  exit 1
fi
missing_assets=0
while IFS= read -r ref; do
  # 去掉引号，映射到 web/dist 下的真实文件
  ref="${ref//\"/}"
  if [ ! -f "web/dist/${ref#/}" ]; then
    echo "前端构建产物缺少资源：${ref}" >&2
    missing_assets=1
  fi
done < <(grep -oE '"/assets/[^"]+"' web/dist/index.html || true)
if [ "$missing_assets" = "1" ]; then
  echo "前端构建产物不完整，已中止打包" >&2
  exit 1
fi

# 插件 WASM 只需构建一次：产物 plugins/*/plugin.wasm 会复制进每个架构包，
# 服务器端无需安装 Go 即可运行插件
echo "==> 构建插件 WASM"
scripts/build-plugins.sh

# 按架构编译二进制并组装运行时 Docker 包
build_package() {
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

  echo "==> 编译并组装 ${pkg}"
  if [ -n "${goarm:-}" ]; then
    env CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" GOARM="$goarm" \
      go build -trimpath -ldflags="-s -w" -o "${stage}/music-server" ./cmd/server
  else
    env CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "${stage}/music-server" ./cmd/server
  fi

  # 运行时包：预编译二进制 + 配置样例 + 运行时镜像与编排 + 菜单脚本
  cp deploy/runtime/Dockerfile deploy/runtime/docker-compose.yml "${stage}/"
  cp deploy/runtime/config.toml.example "${stage}/"
  cp deploy/runtime/.dockerignore "${stage}/"
  cp deploy/runtime/DEPLOY.md "${stage}/DEPLOY.md"
  cp deploy/deploy.sh "${stage}/deploy.sh"
  # 插件：清单、WASM 与自定义页面，运行时以只读方式挂载到 /plugins
  cp -R plugins "${stage}/plugins"
  chmod 755 "${stage}/deploy.sh" "${stage}/music-server"

  # 7z 会保留 Unix 可执行权限，解压后可直接运行 deploy.sh
  (cd "$OUT_DIR" && "$SEVEN_ZIP" a -bso0 -bsp0 "${pkg}.7z" "$pkg")
  rm -rf "$stage"
}

for arch in "${ARCHES[@]}"; do
  build_package "$arch"
done

# 校验和：Linux 使用 sha256sum，macOS 回退到 shasum -a 256
echo "==> 生成 sha256sums.txt"
(
  cd "$OUT_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum ./*.7z > sha256sums.txt
  else
    shasum -a 256 ./*.7z > sha256sums.txt
  fi
)

echo "==> 发布产物已生成："
ls -lh "$OUT_DIR"
