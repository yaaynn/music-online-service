// 应用路由骨架：登录页 + 受保护的主布局（音乐库页/歌单页/收藏页/文件页/回收站页/全屏播放页）
import { Navigate, Route, Routes } from 'react-router-dom'
import { AuthProvider, RequireAuth } from './auth/AuthContext'
import { LoginPage } from './auth/LoginPage'
import { AppLayout } from './layout/AppLayout'
import { LibraryPage } from './library/LibraryPage'
import { PlaylistDetailPage, PlaylistsPage } from './collection/PlaylistsPage'
import { FavoritesPage } from './collection/FavoritesPage'
import { FilesPage } from './files/FilesPage'
import { TrashPage } from './trash/TrashPage'
import { TagFixPage } from './tagfix/TagFixPage'
import { PluginsPage } from './plugins/PluginsPage'
import { PluginPage } from './plugins/PluginPage'
import { PlayingPage } from './player/PlayingPage'
import { DesktopLyricsPage } from './player/DesktopLyricsPage'
import { DesktopLyricsSearchPage } from './player/DesktopLyricsSearchPage'
import { SettingsPage } from './settings/SettingsPage'
import { DesktopLyricsSettingsPage } from './player/DesktopLyricsSettingsPage'
import { VersionGate } from './version/VersionGate'

export default function App() {
  return (
    // 全局认证 Provider：向整棵路由树提供登录态
    <AuthProvider>
      <VersionGate>
        <Routes>
        {/* 登录页：无需登录即可访问 */}
        <Route path="/login" element={<LoginPage />} />
        {/* 桌面歌词窗：独立于主布局与登录守卫，只消费主进程推送的载荷 */}
        <Route path="/desktop-lyrics" element={<DesktopLyricsPage />} />
        {/* 桌面歌词搜索窗：由歌词窗打开，复用歌词搜索弹窗 */}
        <Route path="/desktop-lyrics-search" element={<DesktopLyricsSearchPage />} />
        {/* 歌词设置窗：独立小型窗口，只通过 preload 读写主进程设置 */}
        <Route path="/desktop-lyrics-settings" element={<DesktopLyricsSettingsPage />} />
        {/* 受保护区域：需登录，统一套用带侧栏的布局 */}
        <Route element={<RequireAuth><AppLayout /></RequireAuth>}>
          {/* 音乐库页：专辑/歌手聚合与页内详情，路径保持精确 /library */}
          <Route path="/library" element={<LibraryPage />} />
          {/* 歌单列表页：新建/重命名/删除入口 */}
          <Route path="/playlists" element={<PlaylistsPage />} />
          {/* 歌单详情页：整单播放、逐条移除 */}
          <Route path="/playlists/:id" element={<PlaylistDetailPage />} />
          {/* 收藏页：歌曲/专辑/歌手标签页 */}
          <Route path="/favorites" element={<FavoritesPage />} />
          {/* 文件页：目录浏览（面包屑与条目列表），路径保持 /files/* 通配 */}
          <Route path="/files/*" element={<FilesPage />} />
          {/* 回收站页：被删条目列表与恢复，路径保持 /trash/* 通配 */}
          <Route path="/trash/*" element={<TrashPage />} />
          {/* 标签修复工具页：扫描乱码标签、人工抉择后输出副本或原地改写 */}
          <Route path="/tools/tagfix" element={<TagFixPage />} />
          {/* 插件列表页：启停、配置、日志与动作入口 */}
          <Route path="/plugins" element={<PluginsPage />} />
          {/* 插件自定义页面：sandbox iframe + postMessage 桥接 */}
          <Route path="/plugins/:id" element={<PluginPage />} />
          {/* 全屏播放页：展示当前曲目、歌词与控制，路径保持精确 /playing */}
          <Route path="/playing" element={<PlayingPage />} />
          {/* 应用设置页：离线模式、自动加载歌词等运行时开关 */}
          <Route path="/settings" element={<SettingsPage />} />
        </Route>
        {/* 其余路径一律回到文件页 */}
        <Route path="*" element={<Navigate to="/files" replace />} />
      </Routes>
      </VersionGate>
    </AuthProvider>
  )
}
