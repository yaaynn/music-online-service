#!/usr/bin/env bash
# 生成服务端「升级专用」包：只包含需要原地替换的文件。
#
# 与 package-release.sh 的区别：
#   - 完整包面向新部署，内含 Dockerfile、compose、部署脚本与运行时说明
#   - 升级包面向已部署的服务器，只含 music-server 二进制与校验文件
# 升级时数据、配置、证书留在原目录，不需要搬运或重新部署镜像。
#
# 用法：
#   VERSION=v0.1.3 scripts/package-upgrade.sh
#   ALLOW_DIRTY=1 scripts/package-upgrade.sh          # 本地试跑：允许有未提交改动
#   INCLUDE_PLUGINS=1 scripts/package-upgrade.sh      # 本版插件有更新时附带 plugins/
#   INCLUDE_DEPLOY=1 scripts/package-upgrade.sh       # 本版部署脚本有变化时附带
#
# 产物目录：bin/upgrade/v<版本>/{amd64,arm64,armv7}/music-server
set -euo pipefail

# 切到仓库根目录，保证相对路径与 CI/本地执行一致
cd "$(dirname "$0")/.."

# 版本号优先取显式传入值，否则使用 git describe（带 -dirty 便于识别非正式构建）
VERSION="${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo dev)}"
VERSION_NUM="${VERSION#v}"
OUT_DIR="${OUT_DIR:-bin/upgrade}"
# 支持的架构与完整包保持一致
ARCHES=(amd64 arm64 armv7)

# 与完整包一致的三类版本校验：
# 服务端版本与 VERSION 对齐，客户端两处彼此对齐（允许先行发版），协议版本两端必须相同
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
fi

# 升级包同样应对应已提交代码；web/dist 是构建产物，不计入脏工作区判断
if [ -n "$(git status --porcelain -- . ':(exclude)web/dist')" ] && [ "${ALLOW_DIRTY:-0}" != "1" ]; then
  echo "工作区有未提交改动，请先提交再用 ALLOW_DIRTY=1 试跑" >&2
  exit 1
fi

# 记录构建前 web/dist 是否干净，结束时恢复被覆盖的占位页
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

# 二进制内嵌前端：必须先构建，否则升级后仍是占位页（白屏）
echo "==> 构建 Web 前端"
(cd frontend && pnpm install --frozen-lockfile && pnpm build)

# 与完整包相同的产物校验，避免把坏包发出去
if ! grep -q '<div id="root"></div>' web/dist/index.html; then
  echo "前端构建产物无效：web/dist/index.html 不是应用入口（仍是占位页）" >&2
  exit 1
fi
missing_assets=0
while IFS= read -r ref; do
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

TARGET_DIR="${OUT_DIR}/v${VERSION_NUM}"
rm -rf "$TARGET_DIR"
mkdir -p "$TARGET_DIR"

# 按架构交叉编译单个二进制，并在该架构目录生成校验文件
build_upgrade() {
  local arch="$1" goarch goarm
  case "$arch" in
    amd64) goarch=amd64 ;;
    arm64) goarch=arm64 ;;
    armv7) goarch=arm; goarm=7 ;;
    *) echo "不支持的架构: $arch" >&2; return 1 ;;
  esac

  local stage="${TARGET_DIR}/${arch}"
  mkdir -p "$stage"
  echo "==> 编译升级包 ${arch}"

  if [ -n "${goarm:-}" ]; then
    env CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" GOARM="$goarm" \
      go build -trimpath -ldflags="-s -w" -o "${stage}/music-server" ./cmd/server
  else
    env CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" \
      go build -trimpath -ldflags="-s -w" -o "${stage}/music-server" ./cmd/server
  fi

  # 校验和用于服务器上确认传输完整
  (cd "$stage" && if command -v sha256sum >/dev/null 2>&1; then
    sha256sum music-server > SHA256SUMS
  else
    shasum -a 256 music-server > SHA256SUMS
  fi)
}

for arch in "${ARCHES[@]}"; do
  build_upgrade "$arch"
done

# 插件有更新时才附带：WASM 由运行时以只读方式挂载，需要与二进制同步替换
if [ "${INCLUDE_PLUGINS:-0}" = "1" ]; then
  echo "==> 附带插件目录"
  scripts/build-plugins.sh
  cp -R plugins "${TARGET_DIR}/plugins"
fi

# 部署脚本有变化时才附带，避免升级包变成完整包
if [ "${INCLUDE_DEPLOY:-0}" = "1" ]; then
  echo "==> 附带部署脚本"
  cp deploy/deploy.sh "${TARGET_DIR}/deploy.sh"
  cp deploy/runtime/Dockerfile deploy/runtime/docker-compose.yml "${TARGET_DIR}/"
  chmod 755 "${TARGET_DIR}/deploy.sh"
fi

# 升级说明随包生成，步骤与回滚写在同一处
cat > "${TARGET_DIR}/UPGRADE.md" <<EOF
# 服务端升级说明（${VERSION_NUM}）

协议版本：${META_COMPAT:-未知}（与客户端 1.1.1 兼容）

## 包内容

| 路径 | 说明 |
|---|---|
| \`amd64/music-server\` | x86_64 服务器用 |
| \`arm64/music-server\` | ARM64 服务器用（含苹果芯片虚拟机） |
| \`armv7/music-server\` | 32 位 ARM 服务器用 |
| \`amd64/SHA256SUMS\` 等 | 对应架构二进制的校验值 |

只替换 \`music-server\` 一个文件即可；数据、配置、证书、插件都保留在原目录。

## 升级步骤

\`\`\`bash
# 1. 选对架构（x86_64 → amd64，aarch64 → arm64，armv7l → armv7）
uname -m

# 2. 校验传输完整
cd 升级包目录/amd64 && sha256sum -c SHA256SUMS

# 3. 进入部署目录，停止服务并保留旧二进制用于回滚
cd /opt/现有部署目录
./deploy.sh          # 选 3) 停止服务
cp music-server music-server.bak.\$(date +%Y%m%d)

# 4. 替换并启动
cp 升级包目录/amd64/music-server ./music-server
chmod 755 ./music-server
./deploy.sh          # 选 2) 启动服务

# 5. 验证
./deploy.sh          # 选 5) 查看运行状态，确认端口
curl -k https://127.0.0.1:<端口>/api/version
\`\`\`

成功时返回类似：

\`\`\`json
{"appVersion":"${VERSION_NUM}","compat":{"current":1,"max":1,"min":1},"compatCode":"${META_COMPAT:-1.1.1}"}
\`\`\`

## 回滚

\`\`\`bash
cd /opt/现有部署目录
./deploy.sh          # 选 3) 停止服务
mv music-server.bak.<日期> music-server
./deploy.sh          # 选 2) 启动服务
\`\`\`

## 需要注意

- 升级前建议先执行菜单「8) 备份数据」；
- 如果本次更新包含插件（包内有 \`plugins/\`），需要一并替换部署目录下的 \`plugins/\`，然后重启服务；
- 如果本次更新包含 \`deploy.sh\` 或镜像文件，说明部署方式有变化，按完整包流程处理更稳妥。
EOF

echo "==> 升级包已生成：$(pwd)/${TARGET_DIR}"
find "$TARGET_DIR" -maxdepth 2 -type f | sort
