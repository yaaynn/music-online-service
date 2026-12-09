# 家庭云音乐服务 · 运行时镜像
# 发布包内已包含对应架构的 music-server，这里只复制二进制，不在目标机器上编译源码。
# 构建上下文为发布包根目录：
#   docker build -t music-online-service:local .
FROM alpine:3.21

# ca-certificates：访问在线歌词源（HTTPS）必需；tzdata：日志与元数据时间正确
RUN apk add --no-cache ca-certificates tzdata

# 专用低权限用户：UID/GID 固定 10001，便于宿主机目录授权
RUN addgroup -S -g 10001 music \
    && adduser -S -D -H -u 10001 -G music music

WORKDIR /app
# 仅复制已编译好的二进制；无需 Go/Node 工具链
COPY music-server /app/music-server

# 运行期目录：实际数据通过 compose 从宿主机映射
RUN mkdir -p /config /data /storage /cache /libraries \
    && chown -R music:music /data /storage /cache /libraries

USER music
# 监听端口由配置决定，镜像不声明固定 EXPOSE；
# 健康检查由 docker-compose.yml 使用同一个 MUSIC_PORT 发起 HTTPS 请求。

ENTRYPOINT ["/app/music-server"]
CMD ["-config", "/config/config.toml"]
