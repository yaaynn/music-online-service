// 标签修复工具接口封装与类型定义：
// 扫描目录并分级（clean/auto/review/broken），再按人工抉择与写入方式执行。
// 后端保证 review/broken 字段不会自动写入，必须由用户显式抉择。
import { api } from './client'

// 字段分级：正常 / 可自动修复 / 需人工抉择 / 字节损坏不可恢复
export type TagKind = 'clean' | 'auto' | 'review' | 'broken'

// 字段名：与后端 decisions 的 field 取值一致
export type TagFieldName = 'title' | 'artist' | 'album'

// 单个编码候选（仅 review 字段返回）
export interface TagCandidate {
  encoding: string        // gb18030 / big5 等
  text: string            // 候选文本
  commonHanRatio: number  // 常用汉字占比（0~1）
  acceptable: boolean     // 是否达到可信门槛
}

// 单个标签字段的计划
export interface TagField {
  field: TagFieldName
  raw: string              // 解析得到的原始文本（可能是乱码）
  kind: TagKind
  fixed?: string           // kind=auto 时的修复值
  candidates?: TagCandidate[] // kind=review 时的候选
  reason?: string          // 分级原因
  decision?: string        // 人工抉择后的最终值
  decided: boolean         // 是否已由人工给出决定
}

// 单个文件的扫描结果与写入结果
export interface TagFile {
  path: string             // 虚拟路径（如 影音/old_music/song.mp3）
  relPath: string          // 相对扫描根的路径（输出副本按此落位）
  readOnly: boolean        // 是否位于只读库（仅作来源标记：库内文件可改写，但不能上传）
  hasID3v2: boolean
  id3Version?: number
  fields: TagField[]
  error?: string           // 扫描失败原因
  result?: string          // 写入结果：fixed/unchanged/failed
  writeError?: string      // 写入失败原因
}

// 扫描汇总
export interface TagSummary {
  filesScanned: number
  filesToWrite: number
  autoFields: number
  reviewFields: number
  brokenFields: number
  cleanFields: number
  scanErrors: number
}

// 扫描接口响应：files 只包含需要关注的条目（自动修复/待抉择/损坏/出错）
export interface TagScanResponse {
  root: string             // 扫描的虚拟根路径（"." 表示存储根）
  readOnly: boolean
  summary: TagSummary
  files: TagFile[]
}

// 一条人工抉择：path 为文件的虚拟路径，value 为空串表示不修改
export interface TagDecision {
  path: string
  field: TagFieldName
  value: string
}

// 执行接口请求体
export interface TagApplyRequest {
  path: string
  mode: 'out' | 'in-place'
  outDir?: string
  backupDir?: string
  decisions: TagDecision[]
}

// 执行结果统计
export interface TagWriteResult {
  fixed: number
  unchanged: number
  failed: number
}

// 执行接口响应：files 携带写入结果（result/writeError）
export interface TagApplyResponse {
  root: string
  result: TagWriteResult
  decisionsApplied: number
  summary: TagSummary
  files: TagFile[]
}

// 扫描目录（只读操作，path 为空串表示存储根）
export function scanTags(path: string): Promise<TagScanResponse> {
  const query = path === '' ? '' : `?path=${encodeURIComponent(path)}`
  return api<TagScanResponse>(`/api/tools/tagfix/scan${query}`)
}

// 执行写入：out 输出副本（源文件不动）或 in-place 原地改写（后端强制要求备份目录）
export function applyTags(req: TagApplyRequest): Promise<TagApplyResponse> {
  return api<TagApplyResponse>('/api/tools/tagfix/apply', {
    method: 'POST',
    body: JSON.stringify(req),
  })
}
