// 文件操作对话框集合：新建文件夹 / 重命名 / 批量移动 / 删除确认（进回收站），
// 以及任务 6 上传功能预留的上传冲突对话框。
// 全部对话框共用同一受控弹窗骨架（遮罩 + 表单 + 取消/确定）；接口错误就地显示且不关闭弹窗；
// 成功后先回调 onDone/onConfirm（父组件刷新列表等），再自行关闭。
import { useState } from 'react'
import type { ReactNode } from 'react'
import { mkdir, rename, move } from '../api/files'
import type { MoveResult } from '../api/files'
import { errorMessage } from '../api/client'

// 弹窗骨架：所有文件操作对话框共用。
// title 标题；children 表单体；error 就地错误提示（后端中文消息）；busy 提交中（禁用按钮防重复提交）；
// onClose 取消（点遮罩/取消按钮，成功后也经此关闭）；onSubmit 点确定（form submit 触发，支持回车提交）；
// confirmText 确定按钮文案（默认"确定"）；extraActions 额外动作按钮（渲染在取消按钮左侧，
// 保证与取消/确定并排出现在动作行内）
function Dialog({ title, children, error, busy, onClose, onSubmit, confirmText = '确定', extraActions }: {
  title: string
  children: ReactNode
  error: string
  busy: boolean
  onClose: () => void
  onSubmit: () => void
  confirmText?: string
  extraActions?: ReactNode
}) {
  return (
    // 点击遮罩视为取消；点击面板内部阻止冒泡避免误关
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h3 className="dialog-title">{title}</h3>
        {/* 就地错误：不关闭弹窗，交由用户修改后重试 */}
        {error !== '' && <p className="dialog-error">{error}</p>}
        <form onSubmit={(e) => { e.preventDefault(); onSubmit() }}>
          {children}
          <div className="dialog-actions">
            {/* 额外动作按钮（如冲突框的"跳过"）排在取消之前，与取消/确定并排 */}
            {extraActions}
            <button type="button" className="dialog-btn" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button type="submit" className="dialog-btn dialog-btn-primary" disabled={busy}>
              {confirmText}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// 新建文件夹对话框：在 currentPath 下创建新目录；成功回调 onDone（父组件刷新列表）
export function MkdirDialog({ currentPath, onClose, onDone }: {
  currentPath: string // 当前目录相对路径（'' 表示根目录）
  onClose: () => void // 取消/成功后关闭
  onDone: () => void  // 成功回调（父组件刷新列表）
}) {
  const [name, setName] = useState('')   // 新目录名输入
  const [error, setError] = useState('') // 就地错误提示
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    try {
      // 新目录完整路径 = 当前目录 + 目录名（根目录时直接用名称）
      await mkdir(currentPath === '' ? name : `${currentPath}/${name}`)
      onDone()
      onClose()
    } catch (e) {
      // 接口错误就地显示（ApiError 用后端中文消息，断网等统一中文兜底），弹窗保持打开
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <Dialog title="新建文件夹" error={error} busy={busy} onClose={onClose} onSubmit={submit}>
      <div className="form-field">
        <label htmlFor="dialog-mkdir-name">目录名</label>
        <input
          id="dialog-mkdir-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="输入新目录名"
        />
      </div>
    </Dialog>
  )
}

// 重命名对话框：输入框预填原名称；成功回调 onDone 携带新相对路径
// （父组件据此刷新列表，并让播放队列跟随新路径）
export function RenameDialog({ relPath, onClose, onDone }: {
  relPath: string // 原条目的目录相对路径
  onClose: () => void
  onDone: (newPath: string) => void
}) {
  // 预填原名称：相对路径的最后一段即条目名（条目名不含 /）
  const [name, setName] = useState(relPath.slice(relPath.lastIndexOf('/') + 1))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    try {
      // 接口返回落位后的新相对路径，后续队列迁移与列表刷新都需要它
      const saved = await rename(relPath, name)
      onDone(saved.path)
      onClose()
    } catch (e) {
      // 统一中文兜底，避免断网时展示英文原生错误
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <Dialog title="重命名" error={error} busy={busy} onClose={onClose} onSubmit={submit}>
      <div className="form-field">
        <label htmlFor="dialog-rename-name">新名称</label>
        <input
          id="dialog-rename-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
    </Dialog>
  )
}

// 批量移动对话框：文本输入目标目录；成功回调 onDone 携带逐项移动结果（父组件汇总提示并刷新）
export function MoveDialog({ paths, onClose, onDone }: {
  paths: string[] // 待移动条目的相对路径
  onClose: () => void
  onDone: (results: MoveResult[]) => void
}) {
  const [dest, setDest] = useState('')   // 目标目录输入
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    try {
      const results = await move(paths, dest)
      onDone(results)
      onClose()
    } catch (e) {
      // 统一中文兜底，避免断网时展示英文原生错误
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <Dialog title="移动" error={error} busy={busy} onClose={onClose} onSubmit={submit}>
      <div className="form-field">
        <label htmlFor="dialog-move-dest">目标目录</label>
        <input
          id="dialog-move-dest"
          value={dest}
          onChange={(e) => setDest(e.target.value)}
          placeholder="如 b 或 a/b"
        />
      </div>
      {/* 提示：目标目录的合法性由后端校验，前端不预判 */}
      <p className="dialog-hint">目标不存在或非法时后端会报错</p>
    </Dialog>
  )
}

// 确认对话框：确认后执行异步操作（当前用于删除进回收站）；失败时错误就地显示且不关闭
export function ConfirmDialog({ title, message, onClose, onConfirm }: {
  title: string
  message: string                 // 确认文案（如"确定将选中的 2 项移入回收站吗？"）
  onClose: () => void             // 取消/成功后关闭
  onConfirm: () => Promise<void>  // 确认后执行的异步操作（含接口调用与刷新）；抛错则就地显示
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    try {
      await onConfirm()
      onClose()
    } catch (e) {
      // 统一中文兜底，避免断网时展示英文原生错误
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <Dialog title={title} error={error} busy={busy} onClose={onClose} onSubmit={submit}>
      <p className="dialog-message">{message}</p>
    </Dialog>
  )
}

// 上传冲突对话框：目标位置已存在同名文件（后端 409）时展示后端原因，
// 用户可输入新文件名后覆盖（仅重发 complete）、跳过该文件或取消上传；
// "跳过"按钮经 extraActions 进动作行，与取消/覆盖并排（修正 M4-5：
// 原预留版把跳过渲染在表单体内、动作行之前）
export function UploadConflictDialog({ fileName, reason, onConfirm, onSkip, onClose }: {
  fileName: string               // 冲突的原文件名
  reason: string                 // 后端返回的冲突原因（error 中文文案）
  onConfirm: (newName: string) => void // 覆盖：以输入框中的新文件名继续上传
  onSkip: () => void             // 跳过：放弃该文件
  onClose: () => void            // 取消：中止上传
}) {
  // 新文件名输入初始为空：若预填原名，用户不改名直接点"覆盖"必然再次 409
  const [name, setName] = useState('')
  // 空名校验提示：非空时覆盖对话框上的后端原因（原因仍保留在提交前的提示文案里）
  const [nameError, setNameError] = useState('')
  // 提交：空名就地报错且不关闭对话框；否则把新文件名交回上传队列继续重试
  const submit = () => {
    const trimmed = name.trim()
    if (trimmed === '') {
      setNameError('请输入新文件名')
      return
    }
    onConfirm(trimmed)
  }
  return (
    <Dialog
      title="文件已存在"
      error={nameError !== '' ? nameError : reason}
      busy={false}
      onClose={onClose}
      onSubmit={submit}
      confirmText="覆盖"
      extraActions={
        <button type="button" className="dialog-btn" onClick={onSkip}>
          跳过
        </button>
      }
    >
      <p className="dialog-message">目标位置已存在同名文件「{fileName}」，输入新文件名后可覆盖上传。</p>
      {/* 新文件名：输入变化时清除空名提示 */}
      <div className="form-field">
        <label htmlFor="dialog-conflict-name">新文件名</label>
        <input
          id="dialog-conflict-name"
          value={name}
          onChange={(e) => {
            setName(e.target.value)
            setNameError('')
          }}
        />
      </div>
    </Dialog>
  )
}

// 批量操作结果汇总：成功 n 项 + 失败列表逐条 error 文案（移动与进回收站共用）
// 例：1 项已移入回收站，1 项失败：系统找不到指定的路径
export function summarizeMoveResults(results: MoveResult[], okLabel: string): string {
  const okCount = results.filter((r) => r.ok).length
  const fails = results.filter((r) => !r.ok)
  // 全部成功：只报成功数
  if (fails.length === 0) return `${okCount} 项${okLabel}`
  // 部分失败：成功数 + 失败数 + 逐条失败原因（缺 error 时兜底文案）
  return `${okCount} 项${okLabel}，${fails.length} 项失败：${fails.map((f) => f.error ?? '未知错误').join('；')}`
}
