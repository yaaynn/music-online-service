// 桌面歌词搜索窗测试：无曲目提示、query 参数预填歌名/歌手。
// 搜索请求用 MSW 返回空结果，避免访问真实后端。
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { DesktopLyricsSearchPage } from './DesktopLyricsSearchPage'
import { server } from '../test/msw-handlers'

describe('桌面歌词搜索窗', () => {
  it('TestEmptyWithoutPath', () => {
    render(
      <MemoryRouter initialEntries={['/desktop-lyrics-search']}>
        <DesktopLyricsSearchPage />
      </MemoryRouter>,
    )
    expect(screen.getByText('当前没有正在播放的歌曲。')).toBeInTheDocument()
  })

  it('TestPrefillsTitleAndArtist', async () => {
    server.use(
      http.get('*/api/lyrics/search', () => HttpResponse.json({ results: [], warning: '' })),
    )
    render(
      <MemoryRouter initialEntries={['/desktop-lyrics-search?path=a%2F1.mp3&title=%E5%A4%9C%E6%9B%B2&artist=%E5%91%A8%E6%9D%B0%E4%BC%A6']}>
        <DesktopLyricsSearchPage />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('dialog', { name: '搜索歌词' })).toBeInTheDocument()
    expect(screen.getByLabelText('歌曲名称')).toHaveValue('夜曲')
    expect(screen.getByLabelText('歌手')).toHaveValue('周杰伦')
  })
})
