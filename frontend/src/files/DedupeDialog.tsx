// 去重面板：流式扫描 → 分组展示 → 人工选择保留项与待移动项 → 移动到备份目录。
// 默认每组保留路径排序第一的文件，其余文件预勾选为待移动；只读库文件参与扫描与移动
// （只读库仅限制上传，库内重复文件同样可以整理）。
// 移动前需二次确认，执行后展示逐项结果与 manifest 清单路径，并可导出 JSON/CSV 报告。
import { useMemo, useRef, useState } from 'react'
import { errorMessage } from '../api/client'
import { isScanAborted, moveDuplicates, ScanStreamError, scanDuplicates } from '../api/dedupe'
import type {
  DedupeFile,
  DedupeGroup,
  DedupeMoveItem,
  DedupeMoveResult,
  DedupeScanProgress,
  DedupeScanResult,
} from '../api/dedupe'

// 扫描范围：
// current = 当前目录；storage = 整个存储根；all = 存储根 + 全部只读库
type ScanScope = 'current' | 'storage' | 'all'

// 组排序方式：按可释放空间 / 按文件数 / 按首个文件路径
type SortKey = 'size' | 'count' | 'name'

// 面板属性：currentPath 为文件页当前目录；onMoved 在移动成功后通知父组件刷新；
// onPlay/onReveal 为可选能力（试听与定位），便于组件在测试中独立渲染
interface DedupeDialogProps {
  currentPath: string
  onClose: () => void
  onMoved: (result: DedupeMoveResult) => void
  onPlay?: (file: DedupeFile) => void
  onReveal?: (path: string) => void
}

// 字节数 → 人类可读大小（B/KB/MB/GB，保留一位小数）
function formatSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`
}

// RFC3339 → 本地短格式；非法时间原样返回兜底
function formatTime(modTime: string): string {
  const date = new Date(modTime)
  if (Number.isNaN(date.getTime())) return modTime
  return date.toLocaleString('zh-CN', { hour12: false })
}

// 时长（秒）→ m:ss；未知时长显示 —
function formatDuration(file: DedupeFile): string {
  const duration = file.media?.duration ?? 0
  if (duration <= 0) return '—'
  const minutes = Math.floor(duration / 60)
  const seconds = Math.floor(duration % 60)
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

// 标签摘要：标题 - 歌手；无标签显示 —
function tagLabel(file: DedupeFile): string {
  const media = file.media
  if (!media || media.title === '') return '—'
  return media.artist === '' ? media.title : `${media.title} - ${media.artist}`
}

// 文件所在的相对目录（根目录文件返回「根目录」）
function dirOf(file: DedupeFile): string {
  const slash = file.path.lastIndexOf('/')
  return slash === -1 ? '根目录' : file.path.slice(0, slash)
}

// 时间戳（本地时区）：用于默认备份目录与导出文件名
function stamp(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

// 默认备份目录：带时间戳，避免多次去重的产物混在一起
function defaultBackupDir(): string {
  return `.dedupe-backup/${stamp()}`
}

// 「按标签质量保留」的排序：标签更完整 → 时长更长 → 体积更大 → 修改时间更早 → 路径更小。
// 只用于挑选保留项，不改变展示顺序
function pickBest(files: DedupeFile[]): DedupeFile {
  const score = (file: DedupeFile): number[] => {
    const media = file.media
    const filled = media
      ? [media.title !== '', media.artist !== '', media.album !== ''].filter(Boolean).length
      : 0
    return [
      filled,
      media?.duration ?? 0,
      file.size,
      -new Date(file.modTime).getTime(),
    ]
  }
  return [...files].sort((a, b) => {
    const sa = score(a)
    const sb = score(b)
    for (let i = 0; i < sa.length; i += 1) {
      if (sa[i] !== sb[i]) return sb[i] - sa[i]
    }
    return a.path.localeCompare(b.path)
  })[0]
}

// CSV 单元格转义：一律加引号，内部双引号翻倍
function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

// 触发浏览器下载一段文本；CSV 由调用方在内容前加 BOM，Excel 可正确识别中文
function downloadText(name: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  URL.revokeObjectURL(url)
}

// 组装移动请求项：每组只保留 keep，其余被勾选的文件进入待移动列表
// （只读库内的文件同样可以移动——只读库仅限制上传）
function buildItems(
  result: DedupeScanResult,
  keepByHash: Record<string, string>,
  moveByHash: Record<string, string[]>,
): DedupeMoveItem[] {
  const items: DedupeMoveItem[] = []
  for (const group of result.groups) {
    const keepPath = keepByHash[group.hash]
    // 未设置保留项（理论上不会发生）时跳过该组，避免后端拒绝整批请求
    if (!keepPath) continue
    const checked = moveByHash[group.hash] ?? []
    for (const file of group.files) {
      if (file.path === keepPath || !checked.includes(file.path)) continue
      items.push({ path: file.path, hash: group.hash, keepPath })
    }
  }
  return items
}

// 扫描进度文案：收集阶段报已发现数量；哈希阶段把「已收集总数」与「待校验数量」分开显示，
// 避免把校验数（只有大小重复的文件才需要算哈希）误读成扫描总数
function progressText(progress: DedupeScanProgress | null): string {
  if (progress === null) return '正在准备…'
  if (progress.phase === 'walking') return `正在收集文件：已发现 ${progress.scanned} 个音频`
  const suffix = progress.current === '' ? '' : ` · ${progress.current}`
  return `已收集 ${progress.scanned} 个音频，正在校验其中 ${progress.total} 个（${progress.hashed}/${progress.total}）${suffix}`
}

// 扫描范围文案：结果区回显与表单选项共用，避免把"本次范围数量"误认为全库总数
function scopeLabel(scope: ScanScope, currentPath: string): string {
  if (scope === 'current') return `当前目录（${currentPath === '' ? '根目录' : currentPath}）`
  if (scope === 'all') return '整个存储根 + 只读库'
  return '整个存储根'
}

// 去重面板组件
export function DedupeDialog({ currentPath, onClose, onMoved, onPlay, onReveal }: DedupeDialogProps) {
  // 扫描范围：位于子目录时默认只扫当前目录，根目录时默认整个存储根
  const [scope, setScope] = useState<ScanScope>(currentPath === '' ? 'storage' : 'current')
  // 最小文件大小（MB）：0 表示不限制
  const [minSizeMb, setMinSizeMb] = useState('0')

  // 扫描结果与流式进度
  const [scanResult, setScanResult] = useState<DedupeScanResult | null>(null)
  const [progress, setProgress] = useState<DedupeScanProgress | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState('')
  // 取消扫描用的控制器（同一时刻至多一个扫描请求）
  const abortRef = useRef<AbortController | null>(null)

  // 每组保留项（hash → 文件路径）与待移动勾选（hash → 路径数组）
  const [keepByHash, setKeepByHash] = useState<Record<string, string>>({})
  const [moveByHash, setMoveByHash] = useState<Record<string, string[]>>({})

  // 筛选与排序
  const [keyword, setKeyword] = useState('')
  const [sort, setSort] = useState<SortKey>('size')
  const [onlySelected, setOnlySelected] = useState(false)

  // 备份目录与执行状态
  const [backupDir, setBackupDir] = useState(defaultBackupDir)
  const [confirming, setConfirming] = useState(false)
  const [moving, setMoving] = useState(false)
  const [moveError, setMoveError] = useState('')
  const [moveResult, setMoveResult] = useState<DedupeMoveResult | null>(null)

  // 执行扫描：成功后按「保留第一个、勾选其余文件」初始化选择状态
  const startScan = async () => {
    const controller = new AbortController()
    abortRef.current = controller
    setScanning(true)
    setScanError('')
    setProgress(null)
    setScanResult(null)
    setMoveResult(null)
    setMoveError('')
    setConfirming(false)
    try {
      const result = await scanDuplicates(
        {
          path: scope === 'current' ? currentPath : '',
          includeLibraries: scope === 'all',
          // 输入为空或负数时按 0 处理；MB 换算为字节
          minSize: Math.max(0, Math.round((Number(minSizeMb) || 0) * 1024 * 1024)),
        },
        { signal: controller.signal, onProgress: setProgress },
      )
      setScanResult(result)
      const keep: Record<string, string> = {}
      const move: Record<string, string[]> = {}
      for (const group of result.groups) {
        keep[group.hash] = group.files[0].path
        move[group.hash] = group.files.slice(1).map((f) => f.path)
      }
      setKeepByHash(keep)
      setMoveByHash(move)
    } catch (e) {
      if (isScanAborted(e)) setScanError('扫描已取消')
      else if (e instanceof ScanStreamError) setScanError(e.message)
      else setScanError(errorMessage(e))
    } finally {
      // 仅当仍是本次请求的控制器时才清空，避免取消后新扫描被旧请求覆盖
      if (abortRef.current === controller) abortRef.current = null
      setScanning(false)
    }
  }

  // 取消扫描：中止流式请求，由 startScan 的 catch 统一展示「已取消」
  const cancelScan = () => {
    abortRef.current?.abort()
  }

  // 关闭面板：进行中的扫描一并取消，避免请求悬挂
  const handleClose = () => {
    abortRef.current?.abort()
    onClose()
  }

  // 设置某组的保留项：同一文件不能既保留又移动；
  // 原保留项仍是一份重复文件，自动转为待移动，避免切换后漏掉它
  const setKeep = (group: DedupeGroup, path: string) => {
    const previous = keepByHash[group.hash]
    setKeepByHash((prev) => ({ ...prev, [group.hash]: path }))
    setMoveByHash((prev) => {
      let next = (prev[group.hash] ?? []).filter((p) => p !== path)
      if (previous !== undefined && previous !== path) {
        next = [...next, previous]
      }
      // 去重并保持原有勾选顺序
      return { ...prev, [group.hash]: next.filter((p, i) => next.indexOf(p) === i) }
    })
  }

  // 勾选/取消某组的一项待移动文件
  const toggleMove = (hash: string, path: string, checked: boolean) => {
    setMoveByHash((prev) => {
      const current = prev[hash] ?? []
      const next = checked
        ? [...current.filter((p) => p !== path), path]
        : current.filter((p) => p !== path)
      return { ...prev, [hash]: next }
    })
  }

  // 勾选某组除保留项外的全部文件
  const selectRest = (group: DedupeGroup) => {
    const keepPath = keepByHash[group.hash]
    setMoveByHash((prev) => ({
      ...prev,
      [group.hash]: group.files
        .filter((f) => f.path !== keepPath)
        .map((f) => f.path),
    }))
  }

  // 清空某组待移动勾选
  const clearGroup = (group: DedupeGroup) => {
    setMoveByHash((prev) => ({ ...prev, [group.hash]: [] }))
  }

  // 全局应用保留规则：first = 路径排序第一，best = 按标签质量挑选；
  // 原保留项在新的保留项确定后自动转为待移动，避免切换规则后漏掉重复文件
  const applyKeepAll = (rule: 'first' | 'best') => {
    if (scanResult === null) return
    const picked = new Map<string, string>()
    for (const group of scanResult.groups) {
      picked.set(group.hash, rule === 'first' ? group.files[0].path : pickBest(group.files).path)
    }
    setKeepByHash((prev) => {
      const next = { ...prev }
      picked.forEach((path, hash) => { next[hash] = path })
      return next
    })
    setMoveByHash((prev) => {
      const next: Record<string, string[]> = {}
      for (const group of scanResult.groups) {
        const newKeep = picked.get(group.hash) ?? ''
        const oldKeep = keepByHash[group.hash]
        let list = (prev[group.hash] ?? []).filter((p) => p !== newKeep)
        if (oldKeep && oldKeep !== newKeep && !list.includes(oldKeep)) {
          list = [...list, oldKeep]
        }
        next[group.hash] = list
      }
      return next
    })
  }

  // 全局勾选所有可移动的重复项（每组除保留项外的文件）
  const selectAllRest = () => {
    if (scanResult === null) return
    setMoveByHash((prev) => {
      const next = { ...prev }
      for (const group of scanResult.groups) {
        const keepPath = keepByHash[group.hash]
        next[group.hash] = group.files
          .filter((f) => f.path !== keepPath)
          .map((f) => f.path)
      }
      return next
    })
  }

  // 清空所有待移动勾选
  const clearAll = () => {
    if (scanResult === null) return
    setMoveByHash({})
  }

  // 已选待移动文件的计数与总字节数（用于执行按钮文案与确认提示）
  const selection = useMemo(() => {
    if (scanResult === null) return { count: 0, bytes: 0 }
    let count = 0
    let bytes = 0
    for (const group of scanResult.groups) {
      const keepPath = keepByHash[group.hash]
      const checked = moveByHash[group.hash] ?? []
      for (const file of group.files) {
        if (file.path === keepPath || !checked.includes(file.path)) continue
        count += 1
        bytes += file.size
      }
    }
    return { count, bytes }
  }, [scanResult, keepByHash, moveByHash])

  // 展示用的分组：按关键词/只看已选过滤，再按所选方式排序
  const visibleGroups = useMemo(() => {
    if (scanResult === null) return []
    const kw = keyword.trim().toLowerCase()
    const groups = scanResult.groups.filter((group) => {
      if (kw !== '') {
        const hit = group.files.some((file) =>
          file.path.toLowerCase().includes(kw) || tagLabel(file).toLowerCase().includes(kw))
        if (!hit) return false
      }
      if (onlySelected) {
        const keepPath = keepByHash[group.hash]
        const checked = moveByHash[group.hash] ?? []
        const hasMove = group.files.some((file) =>
          file.path !== keepPath && checked.includes(file.path))
        if (!hasMove) return false
      }
      return true
    })
    const sorted = [...groups]
    if (sort === 'size') {
      // 可释放空间 = 单个文件大小 × (文件数 - 1)
      sorted.sort((a, b) =>
        b.size * (b.files.length - 1) - a.size * (a.files.length - 1) || a.hash.localeCompare(b.hash))
    } else if (sort === 'count') {
      sorted.sort((a, b) => b.files.length - a.files.length || a.hash.localeCompare(b.hash))
    } else {
      sorted.sort((a, b) => a.files[0].path.localeCompare(b.files[0].path))
    }
    return sorted
  }, [scanResult, keyword, onlySelected, sort, keepByHash, moveByHash])

  // 执行移动：请求体只包含当前勾选且可写的项；成功后通知父组件刷新并展示结果
  const executeMove = async () => {
    if (scanResult === null) return
    setMoving(true)
    setMoveError('')
    try {
      const result = await moveDuplicates({
        backupDir: backupDir.trim(),
        items: buildItems(scanResult, keepByHash, moveByHash),
      })
      setMoveResult(result)
      onMoved(result)
    } catch (e) {
      // 结构性错误（备份目录非法、请求格式错误等）就地展示，保留当前选择便于修改重试
      setMoveError(errorMessage(e))
    } finally {
      setMoving(false)
    }
  }

  // 导出报告的行数据：保留选中状态与移动勾选状态，便于用户后续核对
  const exportGroups = () => {
    if (scanResult === null) return []
    return scanResult.groups.map((group, index) => ({
      group: index + 1,
      hash: group.hash,
      size: group.size,
      keepPath: keepByHash[group.hash] ?? '',
      files: group.files.map((file) => ({
        path: file.path,
        keep: keepByHash[group.hash] === file.path,
        move: file.path !== keepByHash[group.hash] &&
          (moveByHash[group.hash] ?? []).includes(file.path),
        readOnly: file.readOnly,
        label: tagLabel(file),
        modTime: file.modTime,
      })),
    }))
  }

  // 导出 JSON：包含生成时间、备份目录与每组的选择状态
  const exportJson = () => {
    const payload = {
      generatedAt: new Date().toISOString(),
      backupDir: backupDir.trim(),
      groups: exportGroups(),
    }
    downloadText(`dedupe-report-${stamp()}.json`, JSON.stringify(payload, null, 2), 'application/json')
  }

  // 导出 CSV：首行表头，内容前加 BOM 以便 Excel 识别中文
  const exportCsv = () => {
    const rows: string[] = ['组,哈希,保留,移动,只读,路径,标签,大小(字节),修改时间']
    for (const group of exportGroups()) {
      for (const file of group.files) {
        rows.push([
          String(group.group),
          group.hash,
          file.keep ? '是' : '否',
          file.move ? '是' : '否',
          file.readOnly ? '是' : '否',
          file.path,
          file.label,
          String(group.size),
          file.modTime,
        ].map(csvCell).join(','))
      }
    }
    downloadText(`dedupe-report-${stamp()}.csv`, `\uFEFF${rows.join('\n')}`, 'text/csv;charset=utf-8')
  }

  return (
    // 点击遮罩关闭；面板内部阻止冒泡，避免在面板内点选时误关
    <div className="dialog-backdrop" onClick={handleClose}>
      <div
        className="dedupe-dialog"
        role="dialog"
        aria-label="查找重复文件"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-header">
          <h3 className="dialog-title">查找重复文件</h3>
          <button type="button" className="dialog-close" aria-label="关闭" onClick={handleClose}>
            ✕
          </button>
        </div>

        {/* 扫描前与扫描中：展示范围/最小大小表单或流式进度 */}
        {scanResult === null && (
          <div className="dedupe-scan-panel">
            {scanning ? (
              <div className="dedupe-progress">
                <p className="dedupe-progress-title">正在扫描重复文件…</p>
                <p className="dedupe-progress-detail">{progressText(progress)}</p>
                <button type="button" className="dialog-btn" onClick={cancelScan}>
                  取消扫描
                </button>
              </div>
            ) : (
              <form
                className="dedupe-scan-form"
                onSubmit={(e) => { e.preventDefault(); void startScan() }}
              >
                <div className="form-field">
                  <label htmlFor="dedupe-scope">扫描范围</label>
                  <select
                    id="dedupe-scope"
                    value={scope}
                    onChange={(e) => setScope(e.target.value as ScanScope)}
                  >
                    <option value="current">当前目录（{currentPath === '' ? '根目录' : currentPath}）</option>
                    <option value="storage">整个存储根</option>
                    <option value="all">整个存储根 + 只读库</option>
                  </select>
                </div>
                <div className="form-field">
                  <label htmlFor="dedupe-minsize">最小文件大小（MB）</label>
                  <input
                    id="dedupe-minsize"
                    type="number"
                    min={0}
                    step={1}
                    value={minSizeMb}
                    onChange={(e) => setMinSizeMb(e.target.value)}
                  />
                </div>
                <button type="submit" className="dialog-btn dialog-btn-primary">开始扫描</button>
              </form>
            )}
            {scanError !== '' && <p className="dialog-error">{scanError}</p>}
            <p className="dialog-hint">
              仅按文件内容（SHA-256）判定重复，与文件名、标签无关；扫描过程不会改动任何文件。
            </p>
          </div>
        )}

        {/* 扫描完成：汇总 + 分组 + 执行区；移动完成后整体切换为结果面板 */}
        {scanResult !== null && (
          <>
            <div className="dedupe-summary">
              <span>共 <strong>{scanResult.summary.groupCount}</strong> 组重复</span>
              <span>多余 {scanResult.summary.duplicateFiles} 个文件</span>
              <span>可释放 {formatSize(scanResult.summary.reclaimableBytes)}</span>
              <span className="dedupe-muted">
                收集 {scanResult.summary.scannedFiles} 个音频，内容校验 {scanResult.summary.hashedFiles} 个，
                耗时 {(scanResult.summary.elapsedMs / 1000).toFixed(1)} 秒
              </span>
            </div>

            {/* 扫描范围回显：明确本次只统计哪些目录，并说明与音乐库总数口径的差异，
                避免用户把范围计数（如只扫某个子目录）误认为音乐库丢歌 */}
            <p className="dedupe-range">
              <span>扫描范围：{scopeLabel(scope, currentPath)}</span>
              <span className="dedupe-muted">
                {scope === 'all'
                  ? '去重按文件内容比对；视频 .mp4 也参与查重，.ape/.wma 等格式不参与，因此数量与音乐库统计口径略有差异'
                  : '范围之外的文件未计入；需要全库查重请选择「整个存储根 + 只读库」'}
              </span>
            </p>

            {scanResult.groups.length === 0 ? (
              <div className="dedupe-empty">
                <p className="dialog-empty">没有发现内容完全相同的音频文件。</p>
                <div className="dedupe-actions">
                  <button type="button" className="dialog-btn" onClick={handleClose}>关闭</button>
                  <button type="button" className="dialog-btn dialog-btn-primary" onClick={() => void startScan()}>
                    重新扫描
                  </button>
                </div>
              </div>
            ) : moveResult !== null ? (
              <div className="dedupe-result">
                <p className="dialog-success">
                  已移动 {moveResult.okCount} 个文件，释放 {formatSize(moveResult.freedBytes)}
                </p>
                <p className="dedupe-result-line">备份目录：{moveResult.backupDir}</p>
                <p className="dedupe-result-line">清单文件：{moveResult.manifestPath}</p>
                {moveResult.results.some((item) => !item.ok) && (
                  <>
                    <p className="dialog-error">
                      {moveResult.results.filter((item) => !item.ok).length} 个文件未能移动：
                    </p>
                    <ul className="dedupe-fail-list">
                      {moveResult.results.filter((item) => !item.ok).map((item) => (
                        <li key={item.path}>{item.path}：{item.error ?? '未知错误'}</li>
                      ))}
                    </ul>
                  </>
                )}
                <div className="dedupe-actions">
                  <button type="button" className="dialog-btn" onClick={handleClose}>关闭</button>
                  <button type="button" className="dialog-btn dialog-btn-primary" onClick={() => void startScan()}>
                    重新扫描
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* 筛选与批量选择工具条 */}
                <div className="dedupe-filters">
                  <input
                    className="dedupe-keyword"
                    aria-label="筛选重复组"
                    placeholder="按路径或标签筛选"
                    value={keyword}
                    onChange={(e) => setKeyword(e.target.value)}
                  />
                  <select
                    aria-label="排序方式"
                    value={sort}
                    onChange={(e) => setSort(e.target.value as SortKey)}
                  >
                    <option value="size">按可释放空间</option>
                    <option value="count">按文件数</option>
                    <option value="name">按路径</option>
                  </select>
                  <label className="dedupe-inline-check">
                    <input
                      type="checkbox"
                      checked={onlySelected}
                      onChange={(e) => setOnlySelected(e.target.checked)}
                    />
                    只看已选
                  </label>
                  <button type="button" className="dedupe-mini-btn" onClick={() => applyKeepAll('first')}>
                    每组保留第一个
                  </button>
                  <button type="button" className="dedupe-mini-btn" onClick={() => applyKeepAll('best')}>
                    按标签质量保留
                  </button>
                  <button type="button" className="dedupe-mini-btn" onClick={selectAllRest}>
                    勾选全部多余
                  </button>
                  <button type="button" className="dedupe-mini-btn" onClick={clearAll}>
                    清空勾选
                  </button>
                  <button type="button" className="dedupe-mini-btn" onClick={() => void startScan()}>
                    重新扫描
                  </button>
                </div>

                {/* 分组列表：每组一个区块，行内选择保留项与待移动项 */}
                <div className="dedupe-groups">
                  {visibleGroups.length === 0 && (
                    <p className="dialog-empty">没有符合筛选条件的重复组。</p>
                  )}
                  {visibleGroups.map((group, index) => (
                    <section className="dedupe-group" key={group.hash} aria-label={`第 ${index + 1} 组`}>
                      <header className="dedupe-group-header">
                        <span className="dedupe-group-title">
                          第 {index + 1} 组 · {group.files.length} 个文件 · 每个 {formatSize(group.size)}
                        </span>
                        <div className="dedupe-group-actions">
                          <button type="button" className="dedupe-mini-btn" onClick={() => setKeep(group, group.files[0].path)}>
                            保留第一个
                          </button>
                          <button type="button" className="dedupe-mini-btn" onClick={() => setKeep(group, pickBest(group.files).path)}>
                            按质量保留
                          </button>
                          <button type="button" className="dedupe-mini-btn" onClick={() => selectRest(group)}>
                            勾选其余
                          </button>
                          <button type="button" className="dedupe-mini-btn" onClick={() => clearGroup(group)}>
                            清空
                          </button>
                        </div>
                      </header>
                      <div className="dedupe-file-list">
                        {group.files.map((file) => {
                          const keep = keepByHash[group.hash] === file.path
                          const checked = !keep &&
                            (moveByHash[group.hash] ?? []).includes(file.path)
                          return (
                            <div
                              className={`dedupe-file-row${keep ? ' dedupe-file-keep' : ''}`}
                              key={file.path}
                              data-path={file.path}
                            >
                              {/* 保留单选：同组内互斥，且始终有一项选中 */}
                              <label className="dedupe-radio" title="保留这一份">
                                <input
                                  type="radio"
                                  name={`dedupe-keep-${group.hash}`}
                                  checked={keep}
                                  onChange={() => setKeep(group, file.path)}
                                  aria-label={`保留 ${file.path}`}
                                />
                              </label>
                              {/* 移动勾选：保留项不可勾选；只读库文件同样可以移动到备份目录 */}
                              <label className="dedupe-check" title={keep ? '该文件为保留项' : '移动到备份目录'}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={keep}
                                  onChange={(e) => toggleMove(group.hash, file.path, e.target.checked)}
                                  aria-label={`移动 ${file.path}`}
                                />
                              </label>
                              <div className="dedupe-file-main">
                                <span className="dedupe-file-name" title={file.path}>{file.name}</span>
                                <span className="dedupe-file-dir" title={file.path}>{dirOf(file)}</span>
                              </div>
                              <span className="dedupe-file-label" title={tagLabel(file)}>{tagLabel(file)}</span>
                              <span className="dedupe-file-size">{formatSize(file.size)}</span>
                              <span className="dedupe-file-duration">{formatDuration(file)}</span>
                              <span className="dedupe-file-time">{formatTime(file.modTime)}</span>
                              <span className="dedupe-file-flags">
                                {file.readOnly && <span className="dedupe-tag">只读</span>}
                              </span>
                              <div className="dedupe-file-actions">
                                {onPlay && (
                                  <button
                                    type="button"
                                    className="dedupe-mini-btn"
                                    aria-label={`试听 ${file.path}`}
                                    onClick={() => onPlay(file)}
                                  >
                                    试听
                                  </button>
                                )}
                                {onReveal && (
                                  <button
                                    type="button"
                                    className="dedupe-mini-btn"
                                    aria-label={`定位 ${file.path}`}
                                    onClick={() => onReveal(file.path)}
                                  >
                                    定位
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  ))}
                </div>

                {/* 执行区：备份目录 + 已选统计 + 二次确认 */}
                <div className="dedupe-execute">
                  <div className="form-field dedupe-backup-field">
                    <label htmlFor="dedupe-backup">备份目录（相对存储根）</label>
                    <input
                      id="dedupe-backup"
                      value={backupDir}
                      onChange={(e) => {
                        setBackupDir(e.target.value)
                        setConfirming(false)
                      }}
                    />
                  </div>
                  <p className="dedupe-selection">
                    已选择 {selection.count} 个文件，将释放 {formatSize(selection.bytes)}
                  </p>
                  {confirming && (
                    <p className="dedupe-confirm">
                      确认把 {selection.count} 个文件移动到「{backupDir.trim()}」吗？
                      移动后可在该目录的 manifest 清单中查看原始路径。
                    </p>
                  )}
                  {moveError !== '' && <p className="dialog-error">{moveError}</p>}
                  <div className="dedupe-actions">
                    <button type="button" className="dedupe-mini-btn" onClick={exportJson}>
                      导出 JSON
                    </button>
                    <button type="button" className="dedupe-mini-btn" onClick={exportCsv}>
                      导出 CSV
                    </button>
                    {confirming ? (
                      <>
                        <button type="button" className="dialog-btn" onClick={() => setConfirming(false)} disabled={moving}>
                          返回修改
                        </button>
                        <button
                          type="button"
                          className="dialog-btn dialog-btn-primary"
                          onClick={() => void executeMove()}
                          disabled={moving || selection.count === 0}
                        >
                          {moving ? '移动中…' : '确认移动'}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="dialog-btn dialog-btn-primary"
                        onClick={() => setConfirming(true)}
                        disabled={selection.count === 0 || backupDir.trim() === ''}
                      >
                        移动选中的 {selection.count} 个文件
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}

            {/* 扫描阶段的部分文件错误：不影响结果，但用户需要知道有文件被跳过 */}
            {scanResult.errors.length > 0 && (
              <details className="dedupe-scan-errors">
                <summary>{scanResult.errors.length} 个文件扫描失败（不影响其余结果）</summary>
                <ul>
                  {scanResult.errors.map((item) => (
                    <li key={`${item.path}-${item.message}`}>{item.path}：{item.message}</li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    </div>
  )
}
