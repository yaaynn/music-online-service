// 标签修复工具页：扫描指定目录，把乱码标签分成「可自动修复 / 需人工抉择 / 不可恢复」，
// 用户逐条抉择后，以「输出副本」或「原地改写（强制备份）」两种方式写回。
// 只读库只是来源标记（该库无法上传），库内文件同样可以原地改写（仍强制备份）。
import { useMemo, useState } from 'react'
import { ConfirmDialog } from '../files/Dialogs'
import { notifyFilesChanged } from '../files/events'
import {
  applyTags,
  scanTags,
  type TagApplyResponse,
  type TagCandidate,
  type TagField,
  type TagFieldName,
  type TagFile,
  type TagKind,
  type TagScanResponse,
} from '../api/tagfix'

// 字段中文名
const FIELD_LABEL: Record<TagFieldName, string> = {
  title: '标题',
  artist: '歌手',
  album: '专辑',
}

// 分级中文名
const KIND_LABEL: Record<TagKind, string> = {
  clean: '正常',
  auto: '可自动修复',
  review: '需人工抉择',
  broken: '不可恢复',
}

// 文件筛选：全部 / 可自动修复 / 需人工抉择 / 不可恢复 / 解析错误
type Filter = 'all' | 'auto' | 'review' | 'broken' | 'error'

// 抉择在界面中的键：文件路径 + 字段名（路径内不含 NUL，可安全拼接）
function decisionKey(path: string, field: TagFieldName): string {
  return `${path}\u0000${field}`
}

// 判断文件是否包含指定分级字段
function hasKind(file: TagFile, kind: TagKind): boolean {
  return file.fields.some((f) => f.kind === kind)
}

// 判断文件是否需要写入：有自动修复字段，或对非自动字段给出了非空抉择
function needsWrite(file: TagFile, decisions: Record<string, string>): boolean {
  if (file.error !== undefined) return false
  // 本次执行已修复的文件不再计入待写入：避免执行完成后按钮仍可重复点击，
  // 也能让「待写入」统计立即归零（如需再次处理请重新扫描）
  if (file.result === 'fixed') return false
  return file.fields.some((f) => {
    if (f.kind === 'auto') return true
    const value = decisions[decisionKey(file.path, f.field)]
    return value !== undefined && value !== ''
  })
}

// 统计文件中需要写入的字段数（用于确认弹窗文案）
function writeFieldCount(file: TagFile, decisions: Record<string, string>): number {
  return file.fields.filter((f) => {
    if (f.kind === 'auto') return true
    const value = decisions[decisionKey(file.path, f.field)]
    return value !== undefined && value !== ''
  }).length
}

// 候选按钮：显示编码与常用字占比，点击即填入抉择输入框
function CandidateButton({ candidate, active, onPick }: {
  candidate: TagCandidate
  active: boolean
  onPick: (text: string) => void
}) {
  return (
    <button
      type="button"
      className={`tagfix-candidate${active ? ' active' : ''}`}
      onClick={() => onPick(candidate.text)}
      title="点击选用该候选"
    >
      <span className="tagfix-candidate-text">{candidate.text || '（空）'}</span>
      <span className="tagfix-candidate-meta">
        {candidate.encoding} · {Math.round(candidate.commonHanRatio * 100)}%
        {candidate.acceptable ? '' : ' · 低可信'}
      </span>
    </button>
  )
}

// 单个字段行：展示原文、修复值或候选，并提供抉择输入框
function FieldRow({ field, value, onChange }: {
  field: TagField
  value: string
  onChange: (value: string) => void
}) {
  // 正常字段不展示，减少列表噪音
  if (field.kind === 'clean') return null
  const selected = value === field.decision && field.decided
  return (
    <div className="tagfix-field">
      <div className="tagfix-field-head">
        <span className="tagfix-field-name">{FIELD_LABEL[field.field]}</span>
        <span className={`tagfix-kind tagfix-kind-${field.kind}`}>{KIND_LABEL[field.kind]}</span>
        <span className="tagfix-raw" title="解析得到的原始文本">{field.raw || '（空）'}</span>
      </div>

      {/* 自动修复字段直接展示目标值；无需用户输入 */}
      {field.kind === 'auto' && (
        <div className="tagfix-field-fixed">
          <span className="tagfix-arrow">→</span>
          <span>{field.fixed || '（空）'}</span>
        </div>
      )}

      {/* 需抉择字段列出候选；不可恢复字段只提供手动输入 */}
      {field.kind === 'review' && field.candidates !== undefined && field.candidates.length > 0 && (
        <div className="tagfix-candidates">
          {field.candidates.map((c) => (
            <CandidateButton
              key={c.encoding + c.text}
              candidate={c}
              active={value === c.text}
              onPick={onChange}
            />
          ))}
        </div>
      )}

      {field.kind !== 'auto' && (
        <div className="tagfix-decision">
          <input
            className="tagfix-input"
            value={value}
            placeholder={field.kind === 'broken' ? '字节已损坏，可手动填写正确文本' : '选用候选或手动填写正确文本'}
            onChange={(e) => onChange(e.target.value)}
          />
          {/* 已落盘的抉择给出提示；再次修改后提交会覆盖 */}
          {selected && <span className="tagfix-decided">已写入</span>}
          {value !== '' && !selected && <span className="tagfix-decided">将写入</span>}
        </div>
      )}

      {/* 分级原因：让用户理解为什么需要抉择/为什么不可恢复 */}
      {field.reason !== undefined && field.reason !== '' && (
        <p className="tagfix-reason">{field.reason}</p>
      )}
    </div>
  )
}

// 单个文件卡片：展示路径、标签版本与所有需要关注的字段
function FileCard({ file, decisions, onDecide }: {
  file: TagFile
  decisions: Record<string, string>
  onDecide: (field: TagFieldName, value: string) => void
}) {
  return (
    <div className="tagfix-file">
      <div className="tagfix-file-head">
        <span className="tagfix-file-path" title={file.path}>{file.path}</span>
        {file.readOnly && <span className="tagfix-file-tag">只读库</span>}
        <span className="tagfix-file-tag">
          {file.hasID3v2 ? `ID3v2.${file.id3Version ?? '?'}` : '仅 ID3v1（新建 v2.3）'}
        </span>
        {/* 写入结果：仅在执行接口的响应中携带 */}
        {file.result !== undefined && (
          <span className={`tagfix-result tagfix-result-${file.result}`}>
            {file.result === 'fixed' ? '已修复' : file.result === 'unchanged' ? '无需修改' : '写入失败'}
          </span>
        )}
      </div>

      {file.error !== undefined && file.error !== '' && (
        <p className="tagfix-error">解析失败：{file.error}</p>
      )}
      {file.writeError !== undefined && file.writeError !== '' && (
        <p className="tagfix-error">写入失败：{file.writeError}</p>
      )}

      {file.fields.map((field) => (
        <FieldRow
          key={field.field}
          field={field}
          value={decisions[decisionKey(file.path, field.field)] ?? ''}
          onChange={(value) => onDecide(field.field, value)}
        />
      ))}
    </div>
  )
}

// 页面主体
export function TagFixPage() {
  // 扫描目录、扫描结果与请求状态
  const [dir, setDir] = useState('')
  const [scan, setScan] = useState<TagScanResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  // 写入方式与目录配置
  const [mode, setMode] = useState<'out' | 'in-place'>('out')
  const [outDir, setOutDir] = useState('修复输出')
  const [backupDir, setBackupDir] = useState('标签修复备份')
  // 人工抉择：键为「路径 + 字段」，值为最终写入文本（空串表示不修改）
  const [decisions, setDecisions] = useState<Record<string, string>>({})
  // 文件筛选与确认弹窗
  const [filter, setFilter] = useState<Filter>('all')
  const [confirmOpen, setConfirmOpen] = useState(false)
  // 最近一次执行结果：用于顶部结果提示
  const [applied, setApplied] = useState<TagApplyResponse | null>(null)

  // 按筛选条件过滤文件
  const visibleFiles = useMemo(() => {
    if (scan === null) return []
    return scan.files.filter((file) => {
      switch (filter) {
        case 'auto':
          return hasKind(file, 'auto')
        case 'review':
          return hasKind(file, 'review')
        case 'broken':
          return hasKind(file, 'broken')
        case 'error':
          return file.error !== undefined && file.error !== ''
        default:
          return true
      }
    })
  }, [scan, filter])

  // 待写入文件与字段数：决定「执行」按钮是否可用与确认文案
  const pending = useMemo(() => {
    if (scan === null) return { files: 0, fields: 0 }
    let files = 0
    let fields = 0
    for (const file of scan.files) {
      if (!needsWrite(file, decisions)) continue
      files++
      fields += writeFieldCount(file, decisions)
    }
    return { files, fields }
  }, [scan, decisions])

  // 执行扫描：清空上次抉择与执行结果
  const runScan = async () => {
    setLoading(true)
    setError('')
    setApplied(null)
    try {
      const res = await scanTags(dir.trim())
      setScan(res)
      setDecisions({})
      // 只读库不再限制写入方式（仅无法上传），保留用户当前选择的模式
    } catch (e) {
      setScan(null)
      setError(e instanceof Error ? e.message : '扫描失败')
    } finally {
      setLoading(false)
    }
  }

  // 更新单条抉择
  const decide = (path: string, field: TagFieldName, value: string) => {
    setDecisions((prev) => ({ ...prev, [decisionKey(path, field)]: value }))
  }

  // 执行写入：参数校验已在后端重复执行（服务端会重新扫描）
  const runApply = async () => {
    if (scan === null) throw new Error('请先扫描目录')
    const list = Object.entries(decisions)
      .filter(([, value]) => value !== '')
      .map(([key, value]) => {
        const [path, field] = key.split('\u0000')
        return { path, field: field as TagFieldName, value }
      })
    const res = await applyTags({
      path: scan.root,
      mode,
      outDir: mode === 'out' ? outDir.trim() : undefined,
      backupDir: mode === 'in-place' ? backupDir.trim() : undefined,
      decisions: list,
    })
    // 用执行后的文件列表替换扫描结果：保留 result/writeError，便于展示逐文件结果
    setScan({
      root: res.root,
      readOnly: scan.readOnly,
      summary: res.summary,
      files: res.files,
    })
    setApplied(res)
    if (res.result.fixed > 0) notifyFilesChanged()
  }

  // 扫描汇总徽标
  const summaryItems = scan === null ? [] : [
    { label: '扫描文件', value: scan.summary.filesScanned, tone: 'muted' },
    // 待写入使用前端实时统计：执行成功后已修复的文件会从这里扣除
    { label: '待写入', value: pending.files, tone: 'auto' },
    { label: '可自动修复字段', value: scan.summary.autoFields, tone: 'auto' },
    { label: '需人工抉择', value: scan.summary.reviewFields, tone: 'review' },
    { label: '不可恢复', value: scan.summary.brokenFields, tone: 'broken' },
    { label: '解析错误', value: scan.summary.scanErrors, tone: 'broken' },
  ]

  // 确认弹窗文案：明确源文件是否会被修改
  const confirmMessage = mode === 'out'
    ? `将把 ${pending.files} 个文件中的 ${pending.fields} 个字段写入副本目录「${outDir}」，源文件不会被修改。`
    : `将原地改写 ${pending.files} 个文件中的 ${pending.fields} 个字段，改写前会把原文件备份到「${backupDir}」。`

  return (
    <div className="tagfix-page">
      <h1 className="tagfix-title">标签修复</h1>
      <p className="tagfix-desc">
        修复老 CD 拷贝文件里的乱码标签（GBK / Big5）。无法可靠判定的字段会保留原文，交由你逐条抉择。
      </p>

      {/* 扫描表单：回车即可扫描 */}
      <form className="tagfix-panel" onSubmit={(e) => { e.preventDefault(); void runScan() }}>
        <div className="tagfix-row">
          <label className="tagfix-label" htmlFor="tagfix-dir">目录</label>
          <input
            id="tagfix-dir"
            className="tagfix-input tagfix-dir"
            value={dir}
            placeholder="输入虚拟路径，如 影音/old_music；留空扫描存储根"
            onChange={(e) => setDir(e.target.value)}
          />
          <button className="btn-toolbar" type="submit" disabled={loading}>
            {loading ? '扫描中…' : '扫描'}
          </button>
        </div>
      </form>

      {error !== '' && <p className="tagfix-error">{error}</p>}

      {scan !== null && (
        <>
          {/* 汇总与只读提示 */}
          <div className="tagfix-summary">
            {summaryItems.map((item) => (
              <span key={item.label} className={`tagfix-summary-item tagfix-tone-${item.tone}`}>
                {item.label} <b>{item.value}</b>
              </span>
            ))}
          </div>
          <p className="tagfix-scan-root">
            扫描目录：<b>{scan.root}</b>
            {scan.readOnly && <span className="tagfix-readonly-hint">来源：只读库（库内可改写，但该库不支持上传）</span>}
          </p>

          {/* 写入方式与目标目录 */}
          <div className="tagfix-panel tagfix-write-panel">
            <div className="tagfix-row">
              <span className="tagfix-label">写入方式</span>
              <label className="tagfix-radio">
                <input
                  type="radio"
                  name="tagfix-mode"
                  checked={mode === 'out'}
                  onChange={() => setMode('out')}
                />
                输出副本（源文件不动）
              </label>
              <label className="tagfix-radio">
                <input
                  type="radio"
                  name="tagfix-mode"
                  checked={mode === 'in-place'}
                  onChange={() => setMode('in-place')}
                />
                原地改写（需备份）
              </label>
            </div>
            {mode === 'out' ? (
              <div className="tagfix-row">
                <label className="tagfix-label" htmlFor="tagfix-out">输出目录</label>
                <input
                  id="tagfix-out"
                  className="tagfix-input tagfix-dir"
                  value={outDir}
                  placeholder="存储区内的虚拟路径，如 修复输出"
                  onChange={(e) => setOutDir(e.target.value)}
                />
              </div>
            ) : (
              <div className="tagfix-row">
                <label className="tagfix-label" htmlFor="tagfix-backup">备份目录</label>
                <input
                  id="tagfix-backup"
                  className="tagfix-input tagfix-dir"
                  value={backupDir}
                  placeholder="存储区内的虚拟路径，如 标签修复备份"
                  onChange={(e) => setBackupDir(e.target.value)}
                />
              </div>
            )}
          </div>

          {/* 执行结果提示 */}
          {applied !== null && (
            <p className="tagfix-applied">
              执行完成：修复 {applied.result.fixed} 个，无需修改 {applied.result.unchanged} 个，失败 {applied.result.failed} 个
              {applied.decisionsApplied > 0 && `，应用人工抉择 ${applied.decisionsApplied} 条`}。
            </p>
          )}

          {/* 筛选标签页 */}
          <div className="tagfix-tabs">
            {([
              ['all', '全部'],
              ['auto', '可自动修复'],
              ['review', '需人工抉择'],
              ['broken', '不可恢复'],
              ['error', '解析错误'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`tagfix-tab${filter === key ? ' active' : ''}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {/* 文件列表 */}
          {visibleFiles.length === 0 ? (
            <p className="tagfix-empty">
              {filter === 'all' ? '未发现需要处理的标签' : '当前分类下没有文件'}
            </p>
          ) : (
            <div className="tagfix-files">
              {visibleFiles.map((file) => (
                <FileCard
                  key={file.path}
                  file={file}
                  decisions={decisions}
                  onDecide={(field, value) => decide(file.path, field, value)}
                />
              ))}
            </div>
          )}

          {/* 执行按钮：待写入为 0 时禁用，避免无意义的写请求 */}
          <div className="tagfix-footer">
            <span className="tagfix-pending">
              待写入 {pending.files} 个文件 / {pending.fields} 个字段
            </span>
            <button
              type="button"
              className="btn-primary tagfix-apply"
              disabled={pending.files === 0}
              onClick={() => setConfirmOpen(true)}
            >
              执行写入
            </button>
          </div>
        </>
      )}

      {confirmOpen && (
        <ConfirmDialog
          title="确认写入标签"
          message={confirmMessage}
          onClose={() => setConfirmOpen(false)}
          onConfirm={runApply}
        />
      )}
    </div>
  )
}
