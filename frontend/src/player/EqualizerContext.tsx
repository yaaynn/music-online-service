// 均衡器上下文：持有 Web Audio 图与设置状态，向面板与播放条暴露开关/预设/增益操作。
// 节点只在首次启用时创建（MediaElementSource 对同一 <audio> 只能创建一次），
// 关闭均衡器时把增益归零做旁路，不拆卸节点；设置仅保存在本机 localStorage。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { usePlayer } from './PlayerContext'
import {
  EQ_BANDS,
  EQ_GAIN_LIMIT,
  EQ_PREAMP_MAX,
  EQ_PREAMP_MIN,
  applyEqSettings,
  clampGain,
  createEqGraph,
  isWebAudioSupported,
  presetGains,
  readEqSettings,
  writeEqSettings,
} from './equalizer'
import type { EqGraph, EqPresetId, EqSettings } from './equalizer'

// 面板与播放条共用的上下文值
interface EqualizerContextValue {
  settings: EqSettings
  // 环境是否支持 Web Audio：不支持时入口按钮禁用
  supported: boolean
  // 面板是否打开（全局唯一实例）
  panelOpen: boolean
  openPanel(): void
  closePanel(): void
  setEnabled(on: boolean): void
  // 选择内置预设（custom 仅用于回显，不作为可选值）
  selectPreset(id: EqPresetId): void
  // 修改单个频段增益；改动后预设自动变为「自定义」
  setBandGain(index: number, value: number): void
  setPreamp(value: number): void
  // 重置为平直 + 0 预增益（保留启用状态）
  reset(): void
}

const EqualizerContext = createContext<EqualizerContextValue | null>(null)

// 均衡器 Provider：必须位于 PlayerProvider 内（依赖其暴露的 audio 元素）
export function EqualizerProvider({ children }: { children: ReactNode }) {
  const { audioElement } = usePlayer()
  // 挂载时读取一次本机设置（惰性初始化，仅首次渲染求值）
  const [settings, setSettings] = useState<EqSettings>(readEqSettings)
  const [panelOpen, setPanelOpen] = useState(false)
  // 环境能力在首次渲染时确定（测试环境可能没有 AudioContext）
  const [supported] = useState(isWebAudioSupported)
  // 音频图引用：绑定当前活跃的 audio 元素；切歌换元素时释放并重建
  const graphRef = useRef<EqGraph | null>(null)
  // 当前音频图绑定的元素：用于判断元素是否已切换
  const graphElementRef = useRef<HTMLAudioElement | null>(null)
  // 共享的 AudioContext：切歌时复用，避免重复创建导致上下文挂起或数量超限
  const contextRef = useRef<AudioContext | null>(null)
  // 图创建版本号：创建后递增，用于触发「全局手势恢复」监听注册
  const [graphVersion, setGraphVersion] = useState(0)

  // 设置镜像：供不随渲染重建的回调用（创建图时需要应用最新设置）
  const settingsRef = useRef(settings)
  settingsRef.current = settings

  // 释放旧音频图：断开旧元素的源与输出，保留共享 AudioContext 供新元素复用
  const disposeGraph = useCallback(() => {
    const graph = graphRef.current
    graphRef.current = null
    graphElementRef.current = null
    if (graph === null) return
    try {
      graph.source.disconnect()
    } catch {
      // 节点可能已断开，忽略
    }
    try {
      graph.preamp.disconnect()
    } catch {
      // 节点可能已断开，忽略
    }
  }, [])

  // 创建音频图（幂等）：元素切换时先释放旧图；未挂载/不支持/失败时返回 null
  const ensureGraph = useCallback((): EqGraph | null => {
    if (graphRef.current !== null && graphElementRef.current === audioElement) {
      return graphRef.current
    }
    if (graphRef.current !== null) disposeGraph()
    if (audioElement === null || !supported) return null
    try {
      // 首次创建 AudioContext，之后切歌复用同一个上下文
      if (contextRef.current === null) contextRef.current = new AudioContext()
      const graph = createEqGraph(audioElement, contextRef.current)
      graphRef.current = graph
      graphElementRef.current = audioElement
      applyEqSettings(graph.filters, graph.preamp, settingsRef.current)
      setGraphVersion((v) => v + 1)
      return graph
    } catch {
      // 创建失败（极旧环境/节点已被占用）时保持直连播放，不影响播放本身
      return null
    }
  }, [audioElement, supported, disposeGraph])

  // 恢复被浏览器自动播放策略挂起的音频上下文；只能在用户手势内生效
  const resumeContext = useCallback(() => {
    const context = graphRef.current?.context
    if (context !== undefined && context.state === 'suspended') {
      void context.resume().catch(() => { /* 恢复失败时下次手势再试 */ })
    }
  }, [])

  // 音频元素切换或启用状态变化：释放旧图（如已切换元素），启用状态下为新元素重建并恢复上下文
  useEffect(() => {
    if (graphRef.current !== null && graphElementRef.current !== audioElement) {
      disposeGraph()
    }
    if (!settings.enabled || audioElement === null) return
    if (ensureGraph() !== null) resumeContext()
  }, [audioElement, settings.enabled, ensureGraph, resumeContext, disposeGraph])

  // 卸载时释放节点并关闭共享 AudioContext
  useEffect(() => () => {
    disposeGraph()
    const context = contextRef.current
    contextRef.current = null
    if (context !== null) void context.close().catch(() => { /* 忽略关闭失败 */ })
  }, [disposeGraph])

  // 设置变化即写入节点：关闭时为全 0（旁路），开启时应用各段增益与预增益
  useEffect(() => {
    const graph = graphRef.current
    if (graph === null) return
    applyEqSettings(graph.filters, graph.preamp, settings)
  }, [settings])

  // 设置持久化：仅存本机，不上报服务端
  useEffect(() => {
    writeEqSettings(settings)
  }, [settings])

  // 图创建后注册全局手势监听：任何点击/按键都尝试恢复上下文，
  // 避免「刷新后上下文挂起 → 直接按播放按钮却无声」
  useEffect(() => {
    if (graphVersion === 0) return
    const handler = () => { resumeContext() }
    document.addEventListener('pointerdown', handler)
    document.addEventListener('keydown', handler)
    return () => {
      document.removeEventListener('pointerdown', handler)
      document.removeEventListener('keydown', handler)
    }
  }, [graphVersion, resumeContext])

  // 打开面板：点击本身是用户手势，顺带恢复上下文
  const openPanel = useCallback(() => {
    setPanelOpen(true)
    resumeContext()
  }, [resumeContext])

  const closePanel = useCallback(() => {
    setPanelOpen(false)
  }, [])

  // 启用/停用：启用时立即建图并恢复上下文（同为手势内），停用只归零增益
  const setEnabled = useCallback((on: boolean) => {
    if (on) {
      ensureGraph()
      resumeContext()
    }
    setSettings((s) => ({ ...s, enabled: on }))
  }, [ensureGraph, resumeContext])

  // 选择预设：整组替换增益；custom 不作为可选项
  const selectPreset = useCallback((id: EqPresetId) => {
    if (id === 'custom') return
    setSettings((s) => ({ ...s, preset: id, gains: presetGains(id) }))
  }, [])

  // 拖动单段：钳制到 ±12dB 并标记为自定义预设
  const setBandGain = useCallback((index: number, value: number) => {
    setSettings((s) => {
      const gains = [...s.gains]
      gains[index] = clampGain(value)
      return { ...s, gains, preset: 'custom' }
    })
  }, [])

  // 预增益：允许整体衰减或提升，钳制到 ±12dB
  const setPreamp = useCallback((value: number) => {
    const clamped = Math.min(EQ_PREAMP_MAX, Math.max(EQ_PREAMP_MIN, Math.round(value)))
    setSettings((s) => ({ ...s, preamp: clamped }))
  }, [])

  // 重置：频段归零、预增益归零，保持当前启用状态
  const reset = useCallback(() => {
    setSettings((s) => ({
      ...s,
      preset: 'flat',
      gains: EQ_BANDS.map(() => 0),
      preamp: 0,
    }))
  }, [])

  const value = useMemo<EqualizerContextValue>(() => ({
    settings, supported, panelOpen,
    openPanel, closePanel, setEnabled, selectPreset, setBandGain, setPreamp, reset,
  }), [
    settings, supported, panelOpen,
    openPanel, closePanel, setEnabled, selectPreset, setBandGain, setPreamp, reset,
  ])

  return (
    <EqualizerContext.Provider value={value}>
      {children}
    </EqualizerContext.Provider>
  )
}

// 读取均衡器上下文：必须在 EqualizerProvider 内使用
export function useEqualizer(): EqualizerContextValue {
  const ctx = useContext(EqualizerContext)
  if (ctx === null) {
    throw new Error('useEqualizer 必须在 EqualizerProvider 内使用')
  }
  return ctx
}

// 供不需要强依赖的组件使用（如仅在 Provider 存在时渲染入口按钮）
export function useEqualizerOptional(): EqualizerContextValue | null {
  return useContext(EqualizerContext)
}

// 为额外的媒体元素（如视频模态里的 <video>）挂接独立的均衡链：
// 启用均衡器时才建链；停用后只做增益旁路（MediaElementSource 无法撤销，销毁上下文会直接静音），
// 元素卸载时才关闭上下文释放资源。
export function useElementEqualizer(element: HTMLMediaElement | null): void {
  const eq = useEqualizerOptional()
  const enabled = eq?.settings.enabled ?? false
  const supported = eq?.supported ?? false
  const settings = eq?.settings ?? null
  // 该元素专属的音频图
  const graphRef = useRef<EqGraph | null>(null)
  // 最新设置镜像：建链时立即应用，避免首帧使用默认增益
  const settingsRef = useRef<EqSettings | null>(settings)
  settingsRef.current = settings
  // 手势恢复监听的清理函数
  const gestureCleanupRef = useRef<(() => void) | null>(null)

  // 建链：仅在支持、已启用且尚未建链时执行；停用后再次启用复用已有链
  useEffect(() => {
    if (element === null || !supported || !enabled || graphRef.current !== null) return
    try {
      const graph = createEqGraph(element)
      graphRef.current = graph
      if (settingsRef.current !== null) {
        applyEqSettings(graph.filters, graph.preamp, settingsRef.current)
      }
      // 视频自动播放可能发生在上下文挂起时：先尝试恢复，失败则等下一次手势
      void graph.context.resume().catch(() => { /* 下次手势再试 */ })
      const resume = () => {
        const current = graphRef.current
        if (current !== null && current.context.state === 'suspended') {
          void current.context.resume().catch(() => { /* 忽略恢复失败 */ })
        }
      }
      document.addEventListener('pointerdown', resume)
      document.addEventListener('keydown', resume)
      gestureCleanupRef.current = () => {
        document.removeEventListener('pointerdown', resume)
        document.removeEventListener('keydown', resume)
      }
    } catch {
      // 创建失败时保持元素原生输出，不影响播放
    }
  }, [element, supported, enabled])

  // 设置变化：同步到已建好的链（关闭时增益归零做旁路）
  useEffect(() => {
    const graph = graphRef.current
    if (graph === null || settings === null) return
    applyEqSettings(graph.filters, graph.preamp, settings)
  }, [settings])

  // 元素卸载/更换：移除手势监听并关闭上下文（元素已移除，关闭不会造成静音）
  useEffect(() => {
    return () => {
      gestureCleanupRef.current?.()
      gestureCleanupRef.current = null
      const graph = graphRef.current
      graphRef.current = null
      if (graph !== null) void graph.context.close().catch(() => { /* 忽略关闭失败 */ })
    }
  }, [element])
}

// 对外暴露增益上下限，避免面板重复定义
export { EQ_GAIN_LIMIT, EQ_PREAMP_MAX, EQ_PREAMP_MIN }
