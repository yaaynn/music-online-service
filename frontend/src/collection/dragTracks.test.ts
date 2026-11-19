// 歌单拖拽载荷工具单测：覆盖写入、识别与解析三个函数的合法/非法边界。
// DataTransfer 用最小伪造对象替代（jsdom 不实现真实拖放数据容器）。
import { describe, expect, it } from 'vitest'
import type { PlaylistItemInput } from '../api/collection'
import { DRAG_TRACKS_MIME, hasDragTracks, readDragTracks, writeDragTracks } from './dragTracks'

// 合法曲目快照：写入与解析用例共用
const items: PlaylistItemInput[] = [
  { path: 'a/1.mp3', name: '1.mp3', title: '第一首', artist: '歌手甲', album: '专辑A' },
  { path: 'a/2.mp3', name: '2.mp3', title: '第二首', artist: '歌手甲', album: '专辑A' },
]

// 伪造 DataTransfer：以 Map 保存数据，setData 时同步维护 types
function fakeTransfer(entries: Record<string, string> = {}): DataTransfer {
  const store = new Map<string, string>(Object.entries(entries))
  const types: string[] = [...store.keys()]
  return {
    types,
    getData: (type: string) => store.get(type) ?? '',
    setData: (type: string, value: string) => {
      store.set(type, value)
      if (!types.includes(type)) types.push(type)
    },
    effectAllowed: 'all',
    dropEffect: 'none',
  } as unknown as DataTransfer
}

describe('歌单拖拽载荷', () => {
  it('TestWriteDragTracks', () => {
    const dataTransfer = fakeTransfer()
    writeDragTracks(dataTransfer, items)
    // 写入自定义 MIME，内容为 JSON 数组；effectAllowed 标记为复制
    expect(dataTransfer.getData(DRAG_TRACKS_MIME)).toBe(JSON.stringify(items))
    expect(dataTransfer.effectAllowed).toBe('copy')
    expect(dataTransfer.types).toContain(DRAG_TRACKS_MIME)
  })

  it('TestHasDragTracks', () => {
    // 含本站 MIME → true；只有 text/plain 或无任何数据 → false
    expect(hasDragTracks(fakeTransfer({ [DRAG_TRACKS_MIME]: '[]' }))).toBe(true)
    expect(hasDragTracks(fakeTransfer({ 'text/plain': 'hello' }))).toBe(false)
    expect(hasDragTracks(fakeTransfer())).toBe(false)
  })

  it('TestReadDragTracksValid', () => {
    expect(readDragTracks(fakeTransfer({ [DRAG_TRACKS_MIME]: JSON.stringify(items) }))).toEqual(items)
    // 空数组视为无效载荷（没有可加入的曲目）
    expect(readDragTracks(fakeTransfer({ [DRAG_TRACKS_MIME]: '[]' }))).toBeNull()
  })

  it('TestReadDragTracksInvalidPayload', () => {
    // 无数据
    expect(readDragTracks(fakeTransfer())).toBeNull()
    // 非 JSON
    expect(readDragTracks(fakeTransfer({ [DRAG_TRACKS_MIME]: 'not-json' }))).toBeNull()
    // JSON 但不是数组
    expect(readDragTracks(fakeTransfer({ [DRAG_TRACKS_MIME]: '{"path":"a.mp3"}' }))).toBeNull()
  })

  it('TestReadDragTracksFiltersIllegalItems', () => {
    // 混入 path 为空、字段类型错误与 null 的脏数据：只保留合法项
    const dirty = JSON.stringify([
      items[0],
      { path: '', name: 'x', title: 't', artist: 'a', album: 'b' },
      { path: 'a/3.mp3', name: 3, title: 't', artist: 'a', album: 'b' },
      null,
      items[1],
    ])
    expect(readDragTracks(fakeTransfer({ [DRAG_TRACKS_MIME]: dirty }))).toEqual(items)
  })

  it('TestReadDragTracksAllIllegal', () => {
    // 全部非法时视为无法识别，避免向歌单提交空请求
    const dirty = JSON.stringify([{ path: '' }, { name: '缺 path' }, null])
    expect(readDragTracks(fakeTransfer({ [DRAG_TRACKS_MIME]: dirty }))).toBeNull()
  })
})
