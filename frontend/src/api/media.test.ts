// 媒体工具测试：扩展名判定与流地址拼接契约
import { describe, expect, it } from 'vitest'
import { isAudio, isVideo, streamUrl } from './media'

describe('媒体工具', () => {
  it('TestExtJudgement', () => {
    // 扩展名判定大小写不敏感：大写扩展名的音频可识别
    expect(isAudio('a.FLAC')).toBe(true)
    // 视频扩展名可识别（mkv 属于支持在线播放的视频容器）
    expect(isVideo('b.mkv')).toBe(true)
    // 非媒体扩展名不误判
    expect(isAudio('c.txt')).toBe(false)
    // APE 由前端 WASM 解码，也属于可识别音频
    expect(isAudio('d.APE')).toBe(true)
    // 流地址：相对路径经 encodeURIComponent 后拼入 query（空格与中文必须保持编码形态）
    expect(streamUrl('歌 曲.mp3')).toContain(encodeURIComponent('歌 曲.mp3'))
  })
})
