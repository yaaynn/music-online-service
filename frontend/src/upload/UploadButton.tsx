// 上传按钮：工具栏入口，选择文件（可多选）后逐个分片上传到当前目录；
// 上传中在工具栏显示"文件名 百分比"状态条，并提供"取消"按钮中止整批；
// 刷新/断网后重新选择同一文件会自动续传（跳过服务端已收分片）；
// 目标已存在（409）时弹出冲突对话框，确认后凭后端保留的分片仅重发 complete（改名重试）；
// 全部处理完后回调 onUploaded 由父组件刷新列表
import { useRef, useState } from 'react'
import { ApiError, errorMessage } from '../api/client'
import { completeUpload, uploadFile } from '../api/upload'
import type { UploadSession } from '../api/upload'
import { UploadCancelledError, UploadSessionError } from '../api/upload'
import { clearStoredUpload } from './sessions'
import { UploadConflictDialog } from '../files/Dialogs'
import { notifyFilesChanged } from '../files/events'
import { Button } from '../components/Button'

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
  // 中性提示（如主动取消后的"已取消上传"），与红色错误提示分开显示
  const [notice, setNotice] = useState('')
  // 冲突对话框数据：冲突文件名与后端原因；null 表示对话框关闭
  const [conflict, setConflict] = useState<{ fileName: string; reason: string } | null>(null)
  // 是否处理中（禁用上传按钮防重复触发）
  const [busy, setBusy] = useState(false)
  // 冲突对话框的裁决器：对话框按钮点击时 resolve，恢复上传队列的执行
  const decider = useRef<((choice: string) => void) | null>(null)
  // 当前批次的中止控制器：取消时 abort 正在进行的请求
  const controller = useRef<AbortController | null>(null)
  // 本批是否已被用户取消：用于中止后续文件并展示"已取消上传"
  const cancelRequested = useRef(false)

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

  // 上传单个文件；返回是否继续处理后续文件（false 表示用户取消、中止队列）；
  // failures 收集本批失败文件名，onSuccess 标记该文件确实成功落位（供批次结束后广播变更）；
  // signal 为本批共享的中止信号，取消时由 uploadFile 清理服务端会话
  const uploadOne = async (
    file: File,
    failures: string[],
    onSuccess: () => void,
    signal: AbortSignal,
  ): Promise<boolean> => {
    setProgress({ name: file.name, percent: 0 })
    try {
      await uploadFile(currentPath, file, (sent, total) => {
        // 进度回调：把已发送字节换算成百分比刷新状态条
        setProgress({
          name: file.name,
          percent: total === 0 ? 100 : Math.round((sent / total) * 100),
        })
      }, undefined, { signal })
      onSuccess()
      return true
    } catch (e) {
      // 主动取消：不计入失败、不弹错误，直接中止队列
      if (e instanceof UploadCancelledError) return false
      // 非 409 失败（网络/401/404/500 等）：init 之后的错误都被包成 UploadSessionError，
      // 因此必须再按 status 判定，只有 409 才进入改名冲突流程；
      // 其余记入失败列表并继续后续文件，不中止整批
      if (!(e instanceof UploadSessionError) || e.status !== 409) {
        setError(errorMessage(e))
        failures.push(file.name)
        return true
      }
      // 409 目标已存在：凭后端保留的分片仅重发 complete 实现改名重试。
      // 只要 complete 仍返回 409（如新名也被占用），就再次弹出冲突框并带上新的后端原因
      const session = e.session
      let reason = e.message
      while (true) {
        const choice = await askConflict(session, reason)
        if (choice === 'cancel') {
          // 取消：放弃该文件并中止剩余队列；清除本地续传记录，避免下次选中时再次命中
          clearStoredUpload(file)
          return false
        }
        if (choice === 'skip') {
          // 跳过：放弃该文件，继续队列；服务端分片交给空闲清理回收
          clearStoredUpload(file)
          return true
        }
        try {
          await completeUpload(session, choice)
          // 改名后落位成功：服务端会话已被 complete 删除，本地续传记录同步清除
          clearStoredUpload(file)
          onSuccess()
          return true
        } catch (retryErr) {
          // 改名后仍冲突：更新原因并重新弹框，等待用户再次输入
          if (retryErr instanceof ApiError && retryErr.status === 409) {
            reason = retryErr.message
            continue
          }
          // 其他重试失败：记录该文件失败并继续后续文件（不再静默丢弃剩余队列）
          setError(errorMessage(retryErr))
          failures.push(file.name)
          return true
        }
      }
    }
  }

  // 取消当前批次：置取消标记、中止在途请求，并关闭可能正打开着的冲突对话框
  const cancelUploads = () => {
    cancelRequested.current = true
    controller.current?.abort()
    // 409 冲突框打开时没有在途请求，abort 无效；直接按"取消"裁决恢复队列
    if (decider.current !== null) resolveConflict('cancel')
  }

  // 处理一批文件：逐个上传；全部完成或用户取消后回调 onUploaded 刷新列表
  const handleFiles = async (files: FileList) => {
    setBusy(true)
    setError('')
    setNotice('')
    cancelRequested.current = false
    // 本批共享一个中止控制器：取消按钮一次中止当前请求并终止后续队列
    const abort = new AbortController()
    controller.current = abort
    // 本批失败文件名：结束后给出汇总提示
    const failures: string[] = []
    // 本批是否至少有一个文件成功落位：用于广播文件变更（跳过/取消不计入）
    let anyUploaded = false
    try {
      for (const file of Array.from(files)) {
        const keep = await uploadOne(file, failures, () => { anyUploaded = true }, abort.signal)
        if (!keep || cancelRequested.current) break
      }
    } finally {
      controller.current = null
      setBusy(false)
      setProgress(null)
    }
    // 用户主动取消：显示中性提示；否则按失败情况给出汇总
    if (cancelRequested.current) {
      setNotice('已取消上传')
    } else if (failures.length > 0) {
      // 有失败文件时显示汇总（如"2 个文件上传失败：a.txt、b.txt"）
      setError(`${failures.length} 个文件上传失败：${failures.join('、')}`)
    }
    // 有成功项时广播一次文件变更：其他标签页/页面的音乐库等需要重新拉取
    if (anyUploaded) notifyFilesChanged()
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
      <Button variant="secondary" size="sm" disabled={busy} onClick={() => inputRef.current?.click()}>
        上传
      </Button>
      {/* 上传状态条：文件名 + 百分比；旁边的取消按钮中止整批并清理服务端分片 */}
      {progress !== null && (
        <>
          <span className="upload-progress">{progress.name} {progress.percent}%</span>
          <Button variant="secondary" size="sm" onClick={cancelUploads}>
            取消
          </Button>
        </>
      )}
      {/* 中性提示（如主动取消） */}
      {notice !== '' && <span className="upload-progress">{notice}</span>}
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
