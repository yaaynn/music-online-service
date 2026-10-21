// 上传按钮：工具栏入口，选择文件（可多选）后逐个分片上传到当前目录；
// 上传中在工具栏显示"文件名 百分比"状态条；目标已存在（409）时弹出冲突对话框，
// 确认后凭后端保留的分片仅重发 complete（改名重试）；全部处理完后回调 onUploaded
// 由父组件刷新列表
import { useRef, useState } from 'react'
import { ApiError } from '../api/client'
import { completeUpload, uploadFile } from '../api/upload'
import type { UploadSession } from '../api/upload'
import { UploadSessionError } from '../api/upload'
import { UploadConflictDialog } from '../files/Dialogs'

// 上传按钮组件
export function UploadButton({ currentPath, onUploaded }: {
  currentPath: string    // 上传目标目录（相对路径，'' 表示根目录）
  onUploaded: () => void // 一批文件全部处理完后回调（父组件刷新列表）
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  // 上传中状态：正在上传的文件名与完成百分比；null 表示空闲不显示
  const [progress, setProgress] = useState<{ name: string; percent: number } | null>(null)
  // 上传失败提示（后端中文消息就地显示，不吞错）
  const [error, setError] = useState('')
  // 冲突对话框数据：冲突文件名与后端原因；null 表示对话框关闭
  const [conflict, setConflict] = useState<{ fileName: string; reason: string } | null>(null)
  // 是否处理中（禁用上传按钮防重复触发）
  const [busy, setBusy] = useState(false)
  // 冲突对话框的裁决器：对话框按钮点击时 resolve，恢复上传队列的执行
  const decider = useRef<((choice: string) => void) | null>(null)

  // 弹出冲突对话框并等待用户裁决：返回 'skip'（跳过）/ 'cancel'（取消）/ 新文件名（覆盖）
  const askConflict = (session: UploadSession, reason: string) =>
    new Promise<string>((resolve) => {
      decider.current = resolve
      setConflict({ fileName: session.filename, reason })
    })

  // 对话框动作统一出口：关闭对话框并把裁决结果交回上传队列
  const resolveConflict = (choice: string) => {
    setConflict(null)
    decider.current?.(choice)
    decider.current = null
  }

  // 上传单个文件；返回是否继续处理后续文件（false 表示用户取消、中止队列）
  const uploadOne = async (file: File): Promise<boolean> => {
    setProgress({ name: file.name, percent: 0 })
    try {
      await uploadFile(currentPath, file, (sent, total) => {
        // 进度回调：把已发送字节换算成百分比刷新状态条
        setProgress({
          name: file.name,
          percent: total === 0 ? 100 : Math.round((sent / total) * 100),
        })
      })
      return true
    } catch (e) {
      // 409 目标已存在：弹出冲突对话框等待用户选择（后端原因原样展示）
      if (e instanceof UploadSessionError && e.status === 409) {
        const choice = await askConflict(e.session, e.message)
        if (choice === 'cancel') return false // 取消：中止剩余队列
        if (choice === 'skip') return true    // 跳过：放弃该文件，继续队列
        // 覆盖（改名重试）：分片已保留，仅重发 complete
        try {
          await completeUpload(e.session, choice)
        } catch (retryErr) {
          // 改名重试仍失败（如新名也冲突）：就地显示原因并中止队列
          setError(retryErr instanceof Error ? retryErr.message : '上传失败')
          return false
        }
        return true
      }
      // 其他失败：就地显示后端中文消息，继续处理下一个文件
      setError(e instanceof ApiError || e instanceof Error ? e.message : '上传失败')
      return true
    }
  }

  // 处理一批文件：逐个上传；全部完成或用户取消后回调 onUploaded 刷新列表
  const handleFiles = async (files: FileList) => {
    setBusy(true)
    setError('')
    for (const file of Array.from(files)) {
      const keep = await uploadOne(file)
      if (!keep) break
    }
    setBusy(false)
    setProgress(null)
    onUploaded()
  }

  return (
    <>
      {/* 视觉隐藏的文件选择框：由"上传"按钮代为触发（multiple 支持一次多选） */}
      <input
        ref={inputRef}
        type="file"
        multiple
        className="upload-input"
        aria-label="选择上传文件"
        onChange={(e) => {
          const files = e.target.files
          if (files !== null && files.length > 0) handleFiles(files)
          // 清空 value：同一文件选择两次也能再次触发 onChange
          e.target.value = ''
        }}
      />
      <button type="button" className="btn-toolbar" disabled={busy} onClick={() => inputRef.current?.click()}>
        上传
      </button>
      {/* 上传状态条：文件名 + 百分比 */}
      {progress !== null && <span className="upload-progress">{progress.name} {progress.percent}%</span>}
      {/* 上传失败提示 */}
      {error !== '' && <span className="upload-error">{error}</span>}
      {/* 上传冲突对话框：显示后端原因 + 新文件名输入，确认后仅重发 complete */}
      {conflict !== null && (
        <UploadConflictDialog
          fileName={conflict.fileName}
          reason={conflict.reason}
          onSkip={() => resolveConflict('skip')}
          onClose={() => resolveConflict('cancel')}
          onConfirm={(newName) => resolveConflict(newName)}
        />
      )}
    </>
  )
}
