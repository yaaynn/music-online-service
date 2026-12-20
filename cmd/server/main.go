// server 是家庭云盘服务的后端入口：
//   - -adduser <用户名>：交互式创建用户账号后退出；
//   - 无子命令：加载配置并组装完整 HTTP 服务（认证、文件、上传、媒体、静态托管）。
package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"time"

	"golang.org/x/term"

	"music-online-service/internal/auth"
	"music-online-service/internal/collection"
	"music-online-service/internal/config"
	"music-online-service/internal/dedupe"
	"music-online-service/internal/files"
	"music-online-service/internal/library"
	"music-online-service/internal/lyrics"
	"music-online-service/internal/media"
	"music-online-service/internal/playback"
	"music-online-service/internal/plugins"
	"music-online-service/internal/roots"
	"music-online-service/internal/settings"
	"music-online-service/internal/tagfix"
	"music-online-service/internal/version"
	"music-online-service/web"
)

func main() {
	// -config 指定配置文件路径（默认 config.toml）；
	// -adduser 指定要创建的用户名，非空时进入建号流程并退出
	configPath := flag.String("config", "config.toml", "配置文件路径")
	addUser := flag.String("adduser", "", "创建指定名称的用户后退出")
	flag.Parse()

	// 建号子命令：创建用户后即退出，不启动 HTTP 服务
	if *addUser != "" {
		if err := runAddUser(*configPath, *addUser); err != nil {
			fmt.Fprintln(os.Stderr, "错误:", err)
			os.Exit(1)
		}
		return
	}

	// 默认分支：启动 HTTP 服务
	if err := run(*configPath); err != nil {
		fmt.Fprintln(os.Stderr, "错误:", err)
		os.Exit(1)
	}
}

// run 加载配置并组装全部路由后阻塞监听：
//   - /api/auth/login 精确挂在根 mux（登录本身无需凭证）；
//   - 其余全部 API（files/trash/upload/media/auth 的 logout/me）注册到子 mux，
//     整体经 auth.RequireAuth 挂到根 mux 的 /api/ 前缀（Go 1.22 路由按特异性匹配，
//     精确模式优先于前缀模式，login 不受 /api/ 鉴权拦截）；
//   - /client-update/ 前缀由 web.UpdateHandler 下发客户端前端热更新清单与文件（免鉴权）；
//   - 其余路径交给 web.Handler（embed 静态资源 + SPA fallback）。
func run(configPath string) error {
	// 配置加载：空 jwt_secret 会在此时读取或生成落盘
	cfg, err := config.Load(configPath)
	if err != nil {
		return err
	}

	// 确保运行期目录存在：存储根、缓存根、数据库父目录
	// （OpenStore 内部也会建库目录，此处显式保证三类目录齐备，属幂等操作）
	if err := os.MkdirAll(cfg.StorageDir, 0o755); err != nil {
		return fmt.Errorf("创建存储目录 %s: %w", cfg.StorageDir, err)
	}
	if err := os.MkdirAll(cfg.CacheDir, 0o755); err != nil {
		return fmt.Errorf("创建缓存目录 %s: %w", cfg.CacheDir, err)
	}

	// 只读库装配：配置合法但物理路径暂不可用（外接盘未挂载等）时跳过并告警，
	// 不阻止服务启动；其余库按配置顺序挂载为顶层虚拟目录。
	libraries := make([]roots.Library, 0, len(cfg.Libraries))
	for _, lib := range cfg.Libraries {
		fi, err := os.Stat(lib.Path)
		if err != nil {
			fmt.Fprintf(os.Stderr, "只读库 %q（%s）不可用，已跳过: %v\n", lib.Name, lib.Path, err)
			continue
		}
		if !fi.IsDir() {
			fmt.Fprintf(os.Stderr, "只读库 %q 的路径 %s 不是目录，已跳过\n", lib.Name, lib.Path)
			continue
		}
		libraries = append(libraries, lib)
	}
	// 文件树布局：storage 为唯一可写根，只读库以顶层虚拟目录挂载
	layout := roots.New(cfg.StorageDir, libraries)

	// 打开用户库（SQLite），进程退出前关闭
	store, err := auth.OpenStore(cfg.DBPath)
	if err != nil {
		return err
	}
	defer store.Close()

	// 歌单与收藏：与用户库共用同一 SQLite 文件，独立连接便于隔离建表与访问
	collections, err := collection.OpenStore(cfg.DBPath)
	if err != nil {
		return err
	}
	defer collections.Close()

	// 播放状态：与用户库共用同一 SQLite 文件，按用户名保存跨设备播放快照
	playbackStore, err := playback.OpenStore(cfg.DBPath)
	if err != nil {
		return err
	}
	defer playbackStore.Close()

	// 标签解析器：目录浏览（TagLookup）与封面接口共用同一缓存实例
	tagger := media.NewCachedTagger(cfg.CacheDir)

	// 歌词关联库：索引与歌词文件存放在缓存目录的 lyrics 子目录，
	// 索引键为歌曲虚拟路径，与标签是否存在无关
	lyricsStore, err := lyrics.OpenStore(filepath.Join(cfg.CacheDir, "lyrics"))
	if err != nil {
		return err
	}
	// 运行时设置：与数据库同目录，包含离线模式与自动加载歌词开关
	settingsStore, err := settings.Open(filepath.Join(filepath.Dir(cfg.DBPath), "settings.json"))
	if err != nil {
		return err
	}
	lyricsSvc := lyrics.NewService(layout, tagger, lyricsStore)
	lyricsSvc.SetSettings(settingsStore)

	// 各业务处理器：内部均按完整 /api 路径自行路由
	authH := auth.NewHandler(
		store,
		cfg.JWTSecret,
		time.Duration(cfg.AccessTTLHours)*time.Hour,  // 访问令牌：默认 30 天
		time.Duration(cfg.RefreshTTLHours)*time.Hour, // 刷新令牌：默认 60 天，每次刷新轮换并续期
	)
	// 文件变更器：文件移动/重命名/删除后同步歌单与收藏中的路径引用。
	// 同步在文件落盘之后尽力执行，失败只告警，不回滚已完成的文件操作。
	// 按布局解析虚拟路径：只读库内的改名/移动/删除直接作用于库内文件，
	// 跨盘移动由 fsmove 自动退化为「复制 → 校验 → 落位 → 删源」。
	fileMutator := files.NewMutatorWithLayout(layout)
	// 关联库与歌单/收藏共用 PathSyncer：文件移动/重命名/删除时同步更新引用
	fileMutator.SetPathSyncer(pathSyncers{collectionPathSync{store: collections}, lyricsSvc})
	// 分片上传管理器：Complete 成功后同样需要让音乐库缓存失效
	uploadManager := files.NewUploadManager(cfg.StorageDir, cfg.CacheDir)
	// 会话空闲有效期来自配置（默认 24 小时），并先清理上次进程遗留的过期分片，
	// 随后由后台循环每小时清理一次；清理失败只告警，不阻止服务启动
	uploadManager.SetTTL(time.Duration(cfg.UploadTTLHours) * time.Hour)
	if removed, err := uploadManager.CleanupStale(time.Now()); err != nil {
		fmt.Fprintf(os.Stderr, "启动清理过期上传任务失败: %v\n", err)
	} else if removed > 0 {
		fmt.Printf("已清理 %d 个过期上传任务\n", removed)
	}
	uploadManager.StartCleanupLoop(time.Hour)
	filesH := files.NewHandler(
		layout,
		tagger.Lookup, // CachedTagger.Lookup 恰好满足 files.TagLookup 签名
		fileMutator,
		uploadManager,
	)
	mediaH := media.NewHandler(layout, tagger)
	// 已关联歌词优先于同名 .lrc / 内嵌歌词
	mediaH.SetBoundLyrics(lyricsSvc)
	// 歌词搜索/绑定/解绑接口（本地优先，在线需显式勾选）
	lyricsH := lyrics.NewHandler(lyricsSvc)
	// 音乐库扫描：复用同一 tagger 的标签缓存，避免重复解析
	libraryH := library.NewHandler(layout, tagger)
	// 标签修复工具：扫描/分级/写回（只读库只允许输出副本）
	tagfixH := tagfix.NewHandler(layout)
	tagfixH.SetChangeNotifier(libraryH.Invalidate)
	// 去重工具：按内容哈希查找重复音频，人工确认后移动到备份目录。
	// 移动成功的文件已离开原路径：清理歌单/收藏引用并让音乐库缓存失效
	dedupeH := dedupe.NewHandler(layout, tagger.Lookup)
	dedupeH.SetMoveNotifier(func(paths []string) {
		if err := collections.RemovePaths(paths); err != nil {
			fmt.Fprintf(os.Stderr, "去重后清理歌单/收藏引用失败: %v\n", err)
		}
		// 被移入备份目录的文件同样清理歌词关联
		if err := lyricsSvc.PathsRemoved(paths); err != nil {
			fmt.Fprintf(os.Stderr, "去重后清理歌词关联失败: %v\n", err)
		}
		libraryH.Invalidate()
	})
	// 文件内容变化后立即让音乐库缓存失效：下次进入音乐库/收藏页即重新扫描，
	// 不再依赖 60 秒缓存过期或手动点「刷新」（上传/改名/移动/删除/恢复均覆盖）
	fileMutator.SetChangeNotifier(libraryH.Invalidate)
	uploadManager.SetChangeNotifier(libraryH.Invalidate)
	// 歌单与收藏：处理器内部按完整 /api 路径自行路由
	collectionH := collection.NewHandler(collections)
	// 播放状态：读取/写入跨设备播放快照与进度
	playbackH := playback.NewHandler(playbackStore)

	// 运行时设置：离线模式与自动加载歌词（修改后立即生效）
	settingsH := settings.NewHandler(settingsStore)
	// 插件系统：WASM 沙箱运行插件，能力（下载代理/导入）由核心校验后代为执行。
	// 初始化失败（目录不可写等）不阻止服务启动，只禁用插件功能并告警；
	// 单个插件清单或 WASM 编译失败由管理器内部跳过。
	pluginMgr, pluginErr := plugins.NewManager(context.Background(), plugins.Options{
		Dir:        cfg.PluginsDir,
		DataDir:    cfg.PluginDataDir,
		StorageDir: cfg.StorageDir,
		Offline:    settingsStore.OfflineMode,
		OnChange:   libraryH.Invalidate,
	})
	if pluginErr != nil {
		fmt.Fprintf(os.Stderr, "插件系统不可用，已跳过: %v\n", pluginErr)
	} else {
		defer pluginMgr.Close()
	}
	var pluginsH http.Handler
	if pluginMgr != nil {
		pluginsH = plugins.NewHandler(pluginMgr)
	}

	// 受保护 API 子路由：全部 /api/* 业务先在此按前缀分发到对应处理器
	// （子 mux 收到的是完整原始路径，故模式与各处理器内部注册的路径一致）
	apiMux := http.NewServeMux()
	apiMux.Handle("/api/files", filesH)           // 目录浏览（精确路径）
	apiMux.Handle("/api/files/", filesH)          // mkdir/rename/move/trash/download（子树）
	apiMux.Handle("/api/trash", filesH)           // 回收站浏览
	apiMux.Handle("/api/upload/", filesH)         // 分片上传三端点（子树）
	apiMux.Handle("/api/media/", mediaH)          // 流式播放与封面（子树）
	apiMux.Handle("/api/lyrics/", lyricsH)        // 歌词搜索/绑定/解绑（子树）
	apiMux.Handle("/api/library", libraryH)       // 音乐库扫描与聚合（精确路径）
	apiMux.Handle("/api/tools/tagfix/", tagfixH)  // 标签修复工具：scan/apply（子树）
	apiMux.Handle("/api/tools/dedupe/", dedupeH)  // 去重工具：scan 流式/move（子树）
	apiMux.Handle("/api/playlists", collectionH)  // 歌单列表/新建（精确路径）
	apiMux.Handle("/api/playlists/", collectionH) // 歌单详情/改名/删除/条目（子树）
	apiMux.Handle("/api/favorites", collectionH)  // 收藏查询/新增/取消（精确路径）
	apiMux.Handle("/api/player", playbackH)       // 跨设备播放快照读取/写入（精确路径）
	apiMux.Handle("/api/player/", playbackH)      // 播放进度上报（子树）
	apiMux.Handle("/api/settings", settingsH)     // 运行时设置：离线模式/自动加载歌词（精确路径）
	// 插件管理与动作执行；插件系统初始化失败时不注册，接口返回 404
	if pluginsH != nil {
		apiMux.Handle("/api/plugins", pluginsH)
		apiMux.Handle("/api/plugins/", pluginsH)
	}
	apiMux.Handle("POST /api/auth/logout", authH)
	apiMux.Handle("GET /api/auth/me", authH)

	// 根路由：/api/ 前缀统一套鉴权中间件（Bearer 头或 Cookie 任一通过即可）
	mux := http.NewServeMux()
	mux.Handle("/api/", auth.RequireAuth(cfg.JWTSecret, apiMux))
	// 版本信息：无需登录，登录页也要用它判断客户端与服务端协议是否兼容
	mux.Handle("GET /api/version", version.Handler())
	// 登录与刷新精确注册在根 mux：二者都无需有效访问令牌
	// （特异性高于 /api/ 前缀模式，不会被 RequireAuth 拦截）
	mux.Handle("POST /api/auth/login", authH)
	mux.Handle("POST /api/auth/refresh", authH)
	// 插件自定义页面：静态资源不经过鉴权（sandbox iframe 无法携带令牌），
	// 处理器内部只允许访问清单声明的 ui 目录，并防止路径穿越。
	// 插件页面的动作调用由前端 postMessage 桥接，插件本身拿不到访问令牌。
	if pluginMgr != nil {
		mux.Handle("/plugin-ui/", pluginMgr.UIHandler())
	}
	// 客户端前端热更新：清单与文件同样不经过鉴权（客户端登录前就要判断是否更新），
	// 前缀比 "/" 更具体，Go 1.22 路由会优先匹配，不会被站点静态资源吞掉
	mux.Handle("/client-update/", web.UpdateHandler())
	// 其余路径交给静态资源服务（embed 前端 + SPA 回退）
	mux.Handle("/", web.Handler())

	// 注册标准库未内建的音频扩展名：流式响应经 http.ServeContent
	// 按 mime.TypeByExtension 推断 Content-Type 时依赖此表
	if err := mime.AddExtensionType(".flac", "audio/flac"); err != nil {
		return fmt.Errorf("注册 flac MIME 类型: %w", err)
	}
	if err := mime.AddExtensionType(".m4a", "audio/mp4"); err != nil {
		return fmt.Errorf("注册 m4a MIME 类型: %w", err)
	}
	if err := mime.AddExtensionType(".ogg", "audio/ogg"); err != nil {
		return fmt.Errorf("注册 ogg MIME 类型: %w", err)
	}

	// 配置了证书与私钥时只启动 HTTPS：同一端口不再同时提供明文 HTTP，
	// 防止令牌与音频流被局域网抓包后复用。
	if cfg.TLSCert != "" {
		fmt.Printf("服务已启动，HTTPS 监听 %s\n", cfg.Listen)
		return http.ListenAndServeTLS(cfg.Listen, cfg.TLSCert, cfg.TLSKey, mux)
	}

	// 阻塞监听；进程被信号终止时由运行时直接回收，defer 的 store.Close 兜底执行
	fmt.Printf("服务已启动，HTTP 监听 %s\n", cfg.Listen)
	return http.ListenAndServe(cfg.Listen, mux)
}

// pathSyncers 把多个 PathSyncer 组合为一个：歌单/收藏与歌词关联库
// 各自独立同步，某个失败不影响其他同步器（文件操作已完成，不回滚）。
type pathSyncers []files.PathSyncer

// PathsRemoved 依次通知各同步器清理路径引用。
func (p pathSyncers) PathsRemoved(paths []string) error {
	var errs []error
	for _, s := range p {
		if err := s.PathsRemoved(paths); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// PathRelocated 依次通知各同步器迁移路径引用。
func (p pathSyncers) PathRelocated(oldPath, newPath string) error {
	var errs []error
	for _, s := range p {
		if err := s.PathRelocated(oldPath, newPath); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// collectionPathSync 把文件路径变化同步到歌单与收藏（实现 files.PathSyncer）。
type collectionPathSync struct {
	store *collection.Store
}

// PathsRemoved 在文件移入回收站后清理对应引用：
// 路径本身及其子路径（目录级联）的歌单条目与歌曲收藏一并删除。
func (c collectionPathSync) PathsRemoved(paths []string) error {
	return c.store.RemovePaths(paths)
}

// PathRelocated 在文件移动/重命名后改写对应引用：
// 普通移动让指向旧路径及其子路径的条目跟随到新路径；
// 「回收站 → 存储区」的移动是恢复操作：保存到存档表的引用由 RestorePaths 回填。
func (c collectionPathSync) PathRelocated(oldPath, newPath string) error {
	// 仅当旧路径位于回收站、新路径落在存储区时才视为恢复；
	// 回收站内部的移动没有活动引用可跟随，仍走普通改写（自然无操作）
	if original, ok := originalPathFromTrash(oldPath); ok && !files.IsUnderTrash(newPath) {
		return c.store.RestorePaths(original, newPath)
	}
	return c.store.RelocatePaths(oldPath, newPath)
}

// originalPathFromTrash 从回收站内的相对路径还原移入前的原路径：
// ".trash/专辑A/1.mp3" → "专辑A/1.mp3"，".TRASH/..." 等大小写变体同样识别。
// 不在回收站内或恰为回收站根时返回 ok=false（回收站根没有对应的原路径）。
func originalPathFromTrash(rel string) (string, bool) {
	// 先 Clean 再判断：与 files.IsUnderTrash 的判定口径保持一致
	cleaned := path.Clean(rel)
	// 回收站根（含大小写变体）不是恢复场景
	if files.IsTrashRoot(cleaned) {
		return "", false
	}
	// 必须位于回收站目录之下才视为恢复来源
	if !files.IsUnderTrash(cleaned) {
		return "", false
	}
	// 目录名大小写可能不同，但长度一致，按 "目录名 + 分隔符" 截取剩余部分即可
	return cleaned[len(files.TrashDirName)+1:], true
}

// runAddUser 加载配置取得数据库路径，交互式读取两遍口令并创建用户。
// 两次输入不一致、口令为空或写入失败时返回 error，由 main 统一报错退出。
func runAddUser(configPath, username string) error {
	// 配置文件提供 db_path；jwt_secret 也会在此一并初始化落盘
	cfg, err := config.Load(configPath)
	if err != nil {
		return err
	}

	store, err := auth.OpenStore(cfg.DBPath)
	if err != nil {
		return err
	}
	defer store.Close() // 确保退出前释放数据库连接

	// 交互式读入两遍口令（终端不回显），防止误输入导致口令丢失
	first, err := readPassword("设置密码: ")
	if err != nil {
		return fmt.Errorf("读取密码: %w", err)
	}
	second, err := readPassword("再次输入密码: ")
	if err != nil {
		return fmt.Errorf("再次读取密码: %w", err)
	}

	// 空口令一律拒绝，避免创建无人能感知的无保护账号
	if len(first) == 0 {
		return fmt.Errorf("密码不能为空")
	}
	// 两遍输入不一致直接报错退出，不写入任何数据
	if !bytes.Equal(first, second) {
		return fmt.Errorf("两次输入的密码不一致")
	}

	if err := store.AddUser(username, string(first)); err != nil {
		return err
	}

	fmt.Printf("用户 %q 创建成功\n", username)
	return nil
}

// readPassword 打印提示后从终端读取口令（不回显），并在下一行换行。
// 使用 stderr 打印提示，保持 stdout 干净以便脚本重定向。
func readPassword(prompt string) ([]byte, error) {
	fmt.Fprint(os.Stderr, prompt)
	pw, err := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Fprintln(os.Stderr)
	return pw, err
}
