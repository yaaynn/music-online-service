# 家庭云音乐服务镜像：三阶段构建
#   1) web：Node 构建 SPA，产物输出到 /src/web/dist；
#   2) build：Go 编译静态二进制，go:embed 会把 SPA 一并打包；
#   3) runtime：最小 Alpine 运行层，非 root 用户 + 健康检查。
#
# 构建上下文为仓库根目录：
#   docker build -f deploy/Dockerfile -t music-online-service:local .

# ===== 阶段 1：构建前端 =====
FROM node:22-alpine AS web
WORKDIR /src/frontend

# 固定与本地一致的 pnpm 版本，避免 corepack 自动下载不可控版本
RUN npm install -g pnpm@12.8.1

# 先只复制依赖清单：依赖未变化时可复用缓存层
COPY frontend/package.json frontend/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

# 再复制源码并构建；vite 配置把产物输出到 ../web/dist
COPY frontend/ ./
RUN pnpm build

# ===== 阶段 2：编译 Go 服务 =====
FROM golang:1.26-alpine AS build
WORKDIR /src

# 关闭 CGO：SQLite 使用纯 Go 驱动，产物可在最小运行层直接运行
ENV CGO_ENABLED=0

# 先下载模块，利用缓存层
COPY go.mod go.sum ./
RUN go mod download

# 复制后端源码；web/dist 由前端阶段提供，保证镜像内始终是最新构建
COPY . .
COPY --from=web /src/web/dist ./web/dist

# -trimpath 去掉本机路径；-s -w 去掉符号表与调试信息，减小体积
RUN go build -trimpath -ldflags="-s -w" -o /out/music-server ./cmd/server

# ===== 阶段 3：运行时 =====
FROM alpine:3.21

# ca-certificates：访问在线歌词源（HTTPS）必需；
# tzdata：容器内本地时间正确（日志与元数据时间）；
# 其余保持最小，不安装 shell 工具链
RUN apk add --no-cache ca-certificates tzdata

# 专用低权限用户：UID/GID 固定为 10001，便于宿主机目录授权
RUN addgroup -S -g 10001 music \
    && adduser -S -D -H -u 10001 -G music music

WORKDIR /app
COPY --from=build /out/music-server /app/music-server

# 数据目录预先创建并授权：使用命名卷时可直接写入；
# 使用宿主机 bind mount 时仍需在宿主机把目录属主改为 10001（见部署文档）
RUN mkdir -p /config /data /storage /cache /libraries \
    && chown -R music:music /data /storage /cache /libraries

USER music
EXPOSE 8080

# 健康检查：根路径返回 SPA 首页（200）即视为服务可用
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1

ENTRYPOINT ["/app/music-server"]
# 默认读取挂载进来的配置；docker compose run 传参可覆盖（如 -adduser）
CMD ["-config", "/config/config.toml"]
