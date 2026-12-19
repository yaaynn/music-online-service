// APE 解码 Worker：在独立线程中运行 WASM 解码器，避免整首解码阻塞主界面渲染
import decodeApe from '@audio/decode-ape'

// Worker 全局作用域的最小类型声明：不引入 webworker lib，避免与 DOM 类型冲突
interface WorkerScope {
  onmessage: ((event: MessageEvent<ArrayBuffer>) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

const scope = self as unknown as WorkerScope

// 接收主线程转移来的 APE 文件字节，解码后把 PCM 声道数据回传主线程
scope.onmessage = (event) => {
  decodeApe(new Uint8Array(event.data))
    .then(({ channelData, sampleRate }) => {
      // 声道数据优先直接转移原缓冲区；带偏移或共享缓冲区时复制成独立 ArrayBuffer
      const channels = channelData.map((channel) => {
        if (
          channel.byteOffset === 0
          && channel.byteLength === channel.buffer.byteLength
          && channel.buffer instanceof ArrayBuffer
        ) {
          return channel.buffer
        }
        return new Float32Array(channel).buffer
      })
      scope.postMessage({ ok: true, channels, sampleRate }, channels)
    })
    .catch((error: unknown) => {
      // 解码异常原样回传消息，由主线程统一转为格式错误提示或自动跳过
      scope.postMessage({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      })
    })
}
