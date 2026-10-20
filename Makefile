# 家庭云盘服务 Makefile
#
# 常用目标：
#   make test        —— 运行全部 Go 单元测试
#   make build-linux —— 交叉编译 Linux x86-64 部署二进制（bin/music-server-linux-amd64）
#   make clean       —— 清理编译产物
#
# 说明：SQLite 驱动为 modernc.org/sqlite（纯 Go 实现），
# 交叉编译时以 CGO_ENABLED=0 关闭 CGO，产物为静态二进制，
# 目标机（2012 年 x86 Ubuntu 老机）无需安装 C 工具链或任何依赖库。

# 编译产物输出路径（bin/ 已在 .gitignore 中，不入库）
BIN := bin/music-server-linux-amd64

# 交叉编译环境变量：目标为 Linux 64 位 x86（amd64）
CROSS_ENV := CGO_ENABLED=0 GOOS=linux GOARCH=amd64

# 声明伪目标：不与同名文件冲突
.PHONY: test build-linux clean

# 运行全部单元测试（./... 覆盖 cmd 与 internal 所有包）
test:
	go test ./...

# 交叉编译 Linux amd64 部署二进制，输出到 bin/ 目录
build-linux:
	$(CROSS_ENV) go build -o $(BIN) ./cmd/server

# 清理编译产物目录
clean:
	rm -rf bin
