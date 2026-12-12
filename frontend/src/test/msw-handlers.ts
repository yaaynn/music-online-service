// MSW 默认 handlers：覆盖后端全部端点的默认 200 响应，
// 各测试用例可经 server.use() 覆盖任意端点以模拟失败分支
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'

// 固定时间戳：歌单相关默认响应共用，避免用例依赖真实时钟
const FIXED_TIME = '2026-10-22T00:00:00Z'

// 构造歌单摘要默认响应；id/name 可按用例需要覆盖
function playlistSummary(id: number, name: string) {
  return { id, name, count: 0, createdAt: FIXED_TIME, updatedAt: FIXED_TIME }
}

export const server = setupServer(
  // ===== 认证 =====
  // 登录：默认一律成功，返回固定令牌与用户名（需要失败分支的用例自行覆盖）
  http.post('*/api/auth/login', () =>
    HttpResponse.json({ token: 'test-token', username: 'alice' })),
  // 刷新：默认成功轮换（浏览器端只关心状态码与 Set-Cookie）
  http.post('*/api/auth/refresh', () =>
    HttpResponse.json({ username: 'alice' })),
  // 登出：默认成功
  http.post('*/api/auth/logout', () =>
    HttpResponse.json({ message: '已登出' })),
  // 当前用户：默认返回已登录用户 alice
  http.get('*/api/auth/me', () =>
    HttpResponse.json({ username: 'alice' })),
  // 版本协商：默认与当前前端/客户端协议一致，避免 App 级测试出现未处理请求
  http.get('*/api/version', () =>
    HttpResponse.json({
      appVersion: '0.1.3',
      compat: { current: 1, max: 1, min: 1 },
      compatCode: '1.1.1',
      capabilities: ['plugins', 'version-negotiation'],
    })),

  // ===== 文件 =====
  // 目录列表：默认空目录（契约为 {entries, readOnly}）
  http.get('*/api/files', () => HttpResponse.json({ entries: [], readOnly: false })),
  // 新建目录：默认成功
  http.post('*/api/files/mkdir', () => HttpResponse.json({})),
  // 重命名：默认返回新相对路径
  http.post('*/api/files/rename', () => HttpResponse.json({ path: 'renamed.txt' })),
  // 移动：默认全部成功（空结果）
  http.post('*/api/files/move', () => HttpResponse.json([])),
  // 移入回收站：默认空结果
  http.post('*/api/files/trash', () => HttpResponse.json([])),
  // 回收站列表：以 .trash 为根，默认为空
  http.get('*/api/trash', () => HttpResponse.json([])),
  // 下载：默认返回一段文本字节流（attachment）
  http.get('*/api/files/download', () =>
    new HttpResponse('文件内容', { headers: { 'Content-Type': 'application/octet-stream' } })),

  // ===== 分片上传 =====
  // 初始化上传：默认返回固定 uploadId
  http.post('*/api/upload/init', () =>
    HttpResponse.json({ uploadId: 'test-upload-id' })),
  // 上传分片：默认成功
  http.post('*/api/upload/chunk', () => HttpResponse.json({})),
  // 完成上传：默认返回落位路径
  http.post('*/api/upload/complete', () =>
    HttpResponse.json({ path: 'upload-finished.bin' })),
  // 上传会话状态：默认无会话（404），续传用例自行覆盖
  http.get('*/api/upload/status', () =>
    HttpResponse.json({ error: '上传任务不存在' }, { status: 404 })),
  // 取消上传：默认成功
  http.post('*/api/upload/cancel', () => HttpResponse.json({ ok: true })),

  // ===== 媒体 =====
  // 音频流：默认返回一段音频字节（生产环境支持 Range）
  http.get('*/api/media/stream', () =>
    new HttpResponse('音频字节', { headers: { 'Content-Type': 'audio/mpeg' } })),
  // 音频流存在性探测：播放器用 HEAD 区分「文件不存在」与「格式不支持」，默认文件存在
  http.head('*/api/media/stream', () => new HttpResponse(null, { status: 200 })),
  // 封面：默认返回一段图片字节
  http.get('*/api/media/cover', () =>
    new HttpResponse('图片字节', { headers: { 'Content-Type': 'image/jpeg' } })),
  // 歌词：默认无歌词（含歌词的页面/组件用例自行覆盖）
  http.get('*/api/media/lyrics', () =>
    HttpResponse.json({ synced: false, source: 'none', lines: [] })),
  // 视频字幕存在性探测：默认无字幕（404），需要字幕的用例自行覆盖为 200
  http.head('*/api/media/subtitle', () => new HttpResponse(null, { status: 404 })),

  // ===== 音乐库 =====
  // 音乐库扫描结果：默认空库（需要聚合数据的用例自行覆盖）
  http.get('*/api/library', () =>
    HttpResponse.json({
      scannedAt: '2026-10-22T00:00:00Z',
      trackCount: 0,
      albums: [],
      artists: [],
    })),

  // ===== 歌单 =====
  // 歌单列表：默认空
  http.get('*/api/playlists', () => HttpResponse.json({ playlists: [] })),
  // 新建歌单：默认成功并回显请求名称
  http.post('*/api/playlists', async ({ request }) => {
    const body = await request.json() as { name?: string }
    return HttpResponse.json(playlistSummary(1, body.name ?? '新歌单'), { status: 201 })
  }),
  // 歌单详情：默认空条目
  http.get('*/api/playlists/:id', ({ params }) =>
    HttpResponse.json({ ...playlistSummary(Number(params.id), '测试歌单'), items: [] })),
  // 重命名：默认成功返回新名称
  http.patch('*/api/playlists/:id', async ({ request, params }) => {
    const body = await request.json() as { name?: string }
    return HttpResponse.json(playlistSummary(Number(params.id), body.name ?? '测试歌单'))
  }),
  // 删除歌单：默认成功
  http.delete('*/api/playlists/:id', () => HttpResponse.json({ message: '已删除歌单' })),
  // 批量加曲：默认返回含一条目的详情（需要真实条目的用例自行覆盖）
  http.post('*/api/playlists/:id/items', ({ params }) =>
    HttpResponse.json({ ...playlistSummary(Number(params.id), '测试歌单'), items: [] })),
  // 移除条目：默认返回空条目详情
  http.delete('*/api/playlists/:id/items/:itemId', ({ params }) =>
    HttpResponse.json({ ...playlistSummary(Number(params.id), '测试歌单'), items: [] })),
  // 按目录批量移除：默认删除 0 条并返回空条目详情（需要数量断言的用例自行覆盖）
  http.delete('*/api/playlists/:id/items', ({ params }) =>
    HttpResponse.json({
      removed: 0,
      playlist: { ...playlistSummary(Number(params.id), '测试歌单'), items: [] },
    })),

  // ===== 收藏 =====
  // 收藏列表：默认空
  http.get('*/api/favorites', () => HttpResponse.json({ items: [] })),
  // 新增收藏：默认成功（幂等由后端保证）
  http.put('*/api/favorites', () => HttpResponse.json({ message: '已收藏' })),
  // 取消收藏：默认成功
  http.delete('*/api/favorites', () => HttpResponse.json({ message: '已取消收藏' })),

  // ===== 播放状态（跨端同步） =====
  // 读取播放快照：默认服务端尚无记录（revision 0），客户端以本机队列作为种子
  http.get('*/api/player', () =>
    HttpResponse.json({ queue: [], index: -1, mode: 'ordered', position: 0, revision: 0 })),
  // 进度上报：默认视为当前曲未变、进度已采纳
  http.put('*/api/player/position', () => HttpResponse.json({ updated: true })),
  // 整份快照写入：默认返回递增后的 revision
  http.put('*/api/player', () => HttpResponse.json({ revision: 1 })),

  // ===== 应用设置 =====
  // 读取设置：默认离线模式关闭、自动加载歌词开启（与后端默认值一致）
  http.get('*/api/settings', () =>
    HttpResponse.json({ offlineMode: false, autoLoadLyrics: true })),
  // 保存设置：默认回显请求体
  http.put('*/api/settings', async ({ request }) => {
    const body = await request.json() as { offlineMode: boolean; autoLoadLyrics: boolean }
    return HttpResponse.json(body)
  }),
)
