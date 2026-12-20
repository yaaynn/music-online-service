#!/usr/bin/env bash
# 构建全部 WASM 插件：把 plugins/<id>/main.go 编译为同目录的 plugin.wasm。
#
# 用法：
#   scripts/build-plugins.sh
#
# 依赖 Go 1.21+（WASI 预览 1 目标）。发布包只携带编译产物，
# 服务器端不需要 Go；本脚本在打包机上执行。
set -euo pipefail

# 切到仓库根目录，保证相对路径与调用位置无关
cd "$(dirname "$0")/.."

built=0
for dir in plugins/*/; do
  # 只处理含 main.go 的插件目录（ui/ 等资源目录跳过）
  if [ ! -f "${dir}main.go" ]; then
    continue
  fi
  echo "==> 构建插件 $(basename "$dir")"
  (
    cd "$dir"
    # wasip1 命令模块：wazero 通过 _start 运行，stdin/stdout 即协议通道
    env CGO_ENABLED=0 GOOS=wasip1 GOARCH=wasm \
      go build -trimpath -ldflags="-s -w" -o plugin.wasm .
  )
  built=$((built + 1))
done

if [ "$built" = "0" ]; then
  echo "未发现需要构建的插件"
else
  echo "==> 已构建 ${built} 个插件"
fi
