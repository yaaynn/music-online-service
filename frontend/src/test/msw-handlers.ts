// MSW 默认 handlers：覆盖后端全部 18 个端点的默认 200 响应，
// 各测试用例可经 server.use() 覆盖任意端点以模拟失败分支
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'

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

  // ===== 文件 =====
  // 目录列表：默认空目录
  http.get('*/api/files', () => HttpResponse.json([])),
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

  // ===== 媒体 =====
  // 音频流：默认返回一段音频字节（生产环境支持 Range）
  http.get('*/api/media/stream', () =>
    new HttpResponse('音频字节', { headers: { 'Content-Type': 'audio/mpeg' } })),
  // 封面：默认返回一段图片字节
  http.get('*/api/media/cover', () =>
    new HttpResponse('图片字节', { headers: { 'Content-Type': 'image/jpeg' } })),
  // 歌词：默认无歌词（含歌词的页面/组件用例自行覆盖）
  http.get('*/api/media/lyrics', () =>
    HttpResponse.json({ synced: false, source: 'none', lines: [] })),

  // ===== 音乐库 =====
  // 音乐库扫描结果：默认空库（需要聚合数据的用例自行覆盖）
  http.get('*/api/library', () =>
    HttpResponse.json({
      scannedAt: '2026-10-22T00:00:00Z',
      trackCount: 0,
      albums: [],
      artists: [],
    })),
)
