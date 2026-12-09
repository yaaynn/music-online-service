# 家庭云盘服务 Makefile
#
# 常用目标：
#   make test        —— 运行全部 Go 单元测试
#   make web         —— 安装前端依赖并构建 Web 前端（产物 web/dist）
#   make build-linux —— 构建前端并交叉编译 Linux x86-64 二进制
#   make package     —— 生成三架构 Docker 运行时发布包（含校验和）
#   make release     —— 与 package 相同，保留给 CI 与文档引用
#   make clean       —— 清理编译产物
#
# 说明：SQLite 驱动为 modernc.org/sqlite（纯 Go 实现），
# 交叉编译时以 CGO_ENABLED=0 关闭 CGO，产物为静态二进制，
# 目标机无需安装 C 工具链或任何依赖库。

# 版本号：优先使用 git tag，无标签时回退到提交号（带 -dirty 表示工作区有改动）
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)

# 编译产物输出路径（bin/ 已在 .gitignore 中，不入库）
BIN := bin/music-server-linux-amd64

# 交叉编译环境变量：目标为 Linux 64 位 x86（amd64）
CROSS_ENV := CGO_ENABLED=0 GOOS=linux GOARCH=amd64

# 声明伪目标：不与同名文件冲突
.PHONY: test web build-linux package release clean

# 运行全部单元测试（./... 覆盖 cmd 与 internal 所有包）
test:
	go test ./...

# 构建 Web 前端：锁定依赖版本安装后产出到 web/dist，
# 后端通过 go:embed 把该目录打进二进制，因此必须先于 Go 编译执行
web:
	cd frontend && pnpm install --frozen-lockfile && pnpm build

# 交叉编译 Linux amd64 部署二进制，输出到 bin/ 目录
build-linux: web
	$(CROSS_ENV) go build -trimpath -ldflags="-s -w" -o $(BIN) ./cmd/server

# 生成发布产物：三架构 Docker 运行时包（预编译二进制 + 配置 + Dockerfile + Compose）
# 具体逻辑在脚本中，CI 与本地共用同一实现，避免两套打包流程出现差异
package: release

release:
	VERSION=$(VERSION) ./scripts/package-release.sh

# 清理编译产物目录
clean:
	rm -rf bin
