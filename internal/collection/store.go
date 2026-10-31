// Package collection 提供服务端歌单与收藏的存储及 HTTP 接口：
// 数据保存在与用户相同的 SQLite 文件中，所有读写按用户名隔离，
// 供前端歌单页与收藏页使用（见 .docs/plans/2026-10-22-playlists-favorites.md）。
package collection

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	// 复用与 auth 相同的纯 Go SQLite 驱动（无需 CGO）
	_ "modernc.org/sqlite"
)

// 收藏类型常量：与数据库 favorites.kind 字段及前端标签页一一对应。
const (
	KindTrack  = "track"  // 歌曲
	KindAlbum  = "album"  // 专辑
	KindArtist = "artist" // 歌手
)

// 业务哨兵错误：handler 据此映射为对应的 HTTP 状态码与中文消息。
var (
	// ErrPlaylistNotFound 表示歌单不存在或不属于当前账号（不区分二者，避免泄露存在性）
	ErrPlaylistNotFound = errors.New("歌单不存在")
	// ErrNameExists 表示同一账号下歌单名称冲突
	ErrNameExists = errors.New("歌单名称已存在")
	// ErrItemNotFound 表示歌单中不存在指定条目
	ErrItemNotFound = errors.New("歌单中的曲目不存在")
)

// Playlist 是歌单摘要，字段名由 API 契约锁定。
type Playlist struct {
	ID        int64  `json:"id"`        // 歌单 ID
	Name      string `json:"name"`      // 歌单名称
	Count     int    `json:"count"`     // 条目数量
	CreatedAt string `json:"createdAt"` // 创建时间，RFC3339
	UpdatedAt string `json:"updatedAt"` // 最近更新时间，RFC3339
}

// Item 是歌单中的单首曲目，保存加入时的元数据快照。
type Item struct {
	ID     int64  `json:"id"`     // 条目 ID（移除时使用）
	Path   string `json:"path"`   // 相对存储根的斜杠路径
	Name   string `json:"name"`   // 文件名（展示兜底）
	Title  string `json:"title"`  // 标签标题
	Artist string `json:"artist"` // 标签歌手
	Album  string `json:"album"`  // 标签专辑
}

// Detail 是歌单详情：摘要字段 + 按加入顺序排列的条目。
// 嵌入 Playlist 使 JSON 字段与摘要平铺（id/name/count/createdAt/updatedAt/items）。
type Detail struct {
	Playlist
	Items []Item `json:"items"`
}

// Favorite 是收藏条目，保存收藏时的展示快照。
type Favorite struct {
	Kind    string `json:"kind"`    // 类型：track/album/artist
	Path    string `json:"path"`    // 歌曲路径（仅 kind=track）
	Album   string `json:"album"`   // 专辑名（kind=album）
	Artist  string `json:"artist"`  // 歌手名（kind=artist/album）
	Name    string `json:"name"`    // 展示名称（歌曲为文件名，专辑/歌手为其名称）
	Title   string `json:"title"`   // 歌曲标题（仅 kind=track）
	AddedAt string `json:"addedAt"` // 收藏时间，RFC3339
}

// ItemInput 是添加歌单条目的入参（不含 ID/位置/时间，由存储层生成）。
type ItemInput struct {
	Path   string `json:"path"`
	Name   string `json:"name"`
	Title  string `json:"title"`
	Artist string `json:"artist"`
	Album  string `json:"album"`
}

// FavoriteInput 是新增收藏的入参。
type FavoriteInput struct {
	Kind   string `json:"kind"`
	Path   string `json:"path"`
	Album  string `json:"album"`
	Artist string `json:"artist"`
	Name   string `json:"name"`
	Title  string `json:"title"`
}

// Store 封装歌单与收藏相关表的 SQLite 访问。
// 所有方法并发安全：底层连接池最大 1 个连接，写操作天然串行，避免 SQLITE_BUSY。
type Store struct {
	db *sql.DB
}

// OpenStore 打开（或创建）位于 dbPath 的 SQLite 数据库，并确保三张表存在。
// dbPath 传 ":memory:" 时使用内存库（主要供测试）。
func OpenStore(dbPath string) (*Store, error) {
	// 文件库先确保父目录存在；":memory:" 没有父目录
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0700); err != nil {
			return nil, fmt.Errorf("创建数据库目录: %w", err)
		}
	}

	// 文件库通过 DSN 启用外键与忙等待（每个连接生效）；
	// 内存库保持简单 DSN，由下方单连接设置避免多连接各自独立内存库的问题
	dsn := dbPath
	if dbPath != ":memory:" {
		dsn = "file:" + dbPath + "?_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)"
	}

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开数据库 %s: %w", dbPath, err)
	}
	// 最大 1 个连接：本服务读写量很小，串行化可彻底避免并发写锁冲突；
	// 同时保证 ":memory:" 的多次查询命中同一份内存库
	db.SetMaxOpenConns(1)

	s := &Store{db: db}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// migrate 创建歌单、条目与收藏三张表；IF NOT EXISTS 保证重复打开时幂等。
func (s *Store) migrate() error {
	// 逐条执行建表语句，便于定位具体失败的表
	stmts := []string{
		// 歌单表：同一账号下名称唯一
		`CREATE TABLE IF NOT EXISTS playlists (
id         INTEGER PRIMARY KEY AUTOINCREMENT,
username   TEXT NOT NULL,
name       TEXT NOT NULL,
created_at TEXT NOT NULL,
updated_at TEXT NOT NULL,
UNIQUE(username, name)
)`,
		// 歌单条目表：同一歌单内按路径去重，position 记录加入顺序
		`CREATE TABLE IF NOT EXISTS playlist_items (
id          INTEGER PRIMARY KEY AUTOINCREMENT,
playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
path        TEXT NOT NULL,
name        TEXT NOT NULL,
title       TEXT NOT NULL DEFAULT '',
artist      TEXT NOT NULL DEFAULT '',
album       TEXT NOT NULL DEFAULT '',
position    INTEGER NOT NULL,
added_at    TEXT NOT NULL,
UNIQUE(playlist_id, path)
)`,
		// 收藏表：四元组主键保证 PUT 幂等
		`CREATE TABLE IF NOT EXISTS favorites (
username TEXT NOT NULL,
kind     TEXT NOT NULL,
path     TEXT NOT NULL DEFAULT '',
album    TEXT NOT NULL DEFAULT '',
artist   TEXT NOT NULL DEFAULT '',
name     TEXT NOT NULL DEFAULT '',
title    TEXT NOT NULL DEFAULT '',
added_at TEXT NOT NULL,
PRIMARY KEY (username, kind, path, album, artist)
)`,
	}

	for _, stmt := range stmts {
		if _, err := s.db.Exec(stmt); err != nil {
			return fmt.Errorf("建表: %w", err)
		}
	}
	return nil
}

// Close 释放底层数据库连接。
func (s *Store) Close() error {
	return s.db.Close()
}

// nowString 返回当前 UTC 时间的 RFC3339 字符串，作为时间字段的统一格式。
func nowString() string {
	return time.Now().UTC().Format(time.RFC3339)
}

// isUniqueViolation 判断错误是否为 UNIQUE 约束冲突。
// modernc 驱动的错误信息含 "UNIQUE constraint failed"，据此识别重名。
func isUniqueViolation(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "unique constraint failed")
}

// CreatePlaylist 为 username 创建新歌单；同账号重名返回 ErrNameExists。
func (s *Store) CreatePlaylist(username, name string) (*Playlist, error) {
	now := nowString()
	res, err := s.db.Exec(
		`INSERT INTO playlists (username, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
		username, name, now, now,
	)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrNameExists
		}
		return nil, fmt.Errorf("创建歌单: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return nil, fmt.Errorf("读取新歌单 ID: %w", err)
	}
	return &Playlist{ID: id, Name: name, Count: 0, CreatedAt: now, UpdatedAt: now}, nil
}

// ListPlaylists 返回 username 的全部歌单（最近更新的在前），并带上条目数量。
func (s *Store) ListPlaylists(username string) ([]Playlist, error) {
	// LEFT JOIN 统计条目数，空歌单计为 0；
	// updated_at 只有秒级精度，追加 id 倒序保证同秒内顺序稳定
	rows, err := s.db.Query(
		`SELECT p.id, p.name, p.created_at, p.updated_at, COUNT(i.id)
FROM playlists p
LEFT JOIN playlist_items i ON i.playlist_id = p.id
WHERE p.username = ?
GROUP BY p.id
ORDER BY p.updated_at DESC, p.id DESC`,
		username,
	)
	if err != nil {
		return nil, fmt.Errorf("查询歌单列表: %w", err)
	}
	defer rows.Close()

	// 初始化空切片而非 nil，保证 JSON 序列化为 [] 而不是 null
	list := make([]Playlist, 0)
	for rows.Next() {
		var p Playlist
		if err := rows.Scan(&p.ID, &p.Name, &p.CreatedAt, &p.UpdatedAt, &p.Count); err != nil {
			return nil, fmt.Errorf("读取歌单行: %w", err)
		}
		list = append(list, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历歌单列表: %w", err)
	}
	return list, nil
}

// playlistSummary 读取歌单摘要；歌单不存在或不属于 username 时返回 ErrPlaylistNotFound。
// 供 GetPlaylist 与各变更方法复用。
func (s *Store) playlistSummary(username string, id int64) (*Playlist, error) {
	var p Playlist
	err := s.db.QueryRow(
		`SELECT p.id, p.name, p.created_at, p.updated_at,
        (SELECT COUNT(*) FROM playlist_items i WHERE i.playlist_id = p.id)
FROM playlists p WHERE p.id = ? AND p.username = ?`,
		id, username,
	).Scan(&p.ID, &p.Name, &p.CreatedAt, &p.UpdatedAt, &p.Count)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrPlaylistNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("查询歌单 %d: %w", id, err)
	}
	return &p, nil
}

// GetPlaylist 返回歌单详情（摘要 + 条目，条目按加入顺序排列）。
func (s *Store) GetPlaylist(username string, id int64) (*Detail, error) {
	p, err := s.playlistSummary(username, id)
	if err != nil {
		return nil, err
	}

	rows, err := s.db.Query(
		`SELECT id, path, name, title, artist, album
FROM playlist_items WHERE playlist_id = ? ORDER BY position, id`,
		id,
	)
	if err != nil {
		return nil, fmt.Errorf("查询歌单条目: %w", err)
	}
	defer rows.Close()

	items := make([]Item, 0, p.Count)
	for rows.Next() {
		var it Item
		if err := rows.Scan(&it.ID, &it.Path, &it.Name, &it.Title, &it.Artist, &it.Album); err != nil {
			return nil, fmt.Errorf("读取歌单条目: %w", err)
		}
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历歌单条目: %w", err)
	}

	return &Detail{Playlist: *p, Items: items}, nil
}

// RenamePlaylist 重命名歌单；歌单不存在返回 ErrPlaylistNotFound，重名返回 ErrNameExists。
func (s *Store) RenamePlaylist(username string, id int64, name string) (*Playlist, error) {
	// 使用事务保证"存在性检查 → 重名检查 → 更新"之间不被其他写入插入
	tx, err := s.db.Begin()
	if err != nil {
		return nil, fmt.Errorf("开始重命名事务: %w", err)
	}
	// 提交成功前任何提前返回都回滚，避免留下半完成状态
	defer func() { _ = tx.Rollback() }()

	// 先确认歌单归属：不属于当前账号一律按不存在处理
	var currentName string
	err = tx.QueryRow(`SELECT name FROM playlists WHERE id = ? AND username = ?`, id, username).Scan(&currentName)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrPlaylistNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("查询歌单 %d: %w", id, err)
	}

	// 同名重命名是合法操作（直接返回当前摘要）；与其他歌单冲突才拒绝
	if currentName != name {
		var dup int
		if err := tx.QueryRow(
			`SELECT COUNT(*) FROM playlists WHERE username = ? AND name = ? AND id <> ?`,
			username, name, id,
		).Scan(&dup); err != nil {
			return nil, fmt.Errorf("检查歌单重名: %w", err)
		}
		if dup > 0 {
			return nil, ErrNameExists
		}
	}

	if _, err := tx.Exec(
		`UPDATE playlists SET name = ?, updated_at = ? WHERE id = ? AND username = ?`,
		name, nowString(), id, username,
	); err != nil {
		return nil, fmt.Errorf("重命名歌单: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("提交重命名事务: %w", err)
	}

	return s.playlistSummary(username, id)
}

// DeletePlaylist 删除歌单及其全部条目；歌单不存在返回 ErrPlaylistNotFound。
func (s *Store) DeletePlaylist(username string, id int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始删除事务: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 删除歌单时带 username 条件，天然实现账号隔离
	res, err := tx.Exec(`DELETE FROM playlists WHERE id = ? AND username = ?`, id, username)
	if err != nil {
		return fmt.Errorf("删除歌单: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("读取删除结果: %w", err)
	}
	if affected == 0 {
		return ErrPlaylistNotFound
	}
	// 显式清理条目：即使外键未启用也不会留下孤儿数据
	if _, err := tx.Exec(`DELETE FROM playlist_items WHERE playlist_id = ?`, id); err != nil {
		return fmt.Errorf("删除歌单条目: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交删除事务: %w", err)
	}
	return nil
}

// AddItems 向歌单批量追加曲目并返回最新详情：
// 同一路径已存在时跳过（不报错），新条目按入参顺序追加到末尾。
func (s *Store) AddItems(username string, id int64, inputs []ItemInput) (*Detail, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, fmt.Errorf("开始加曲事务: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 先确认歌单归属，避免向他人歌单写入
	var exists int
	err = tx.QueryRow(`SELECT COUNT(*) FROM playlists WHERE id = ? AND username = ?`, id, username).Scan(&exists)
	if err != nil {
		return nil, fmt.Errorf("查询歌单 %d: %w", id, err)
	}
	if exists == 0 {
		return nil, ErrPlaylistNotFound
	}

	// 起始位置 = 当前最大位置 + 1；空歌单从 0 开始
	var nextPos int
	if err := tx.QueryRow(
		`SELECT COALESCE(MAX(position), -1) + 1 FROM playlist_items WHERE playlist_id = ?`, id,
	).Scan(&nextPos); err != nil {
		return nil, fmt.Errorf("计算条目位置: %w", err)
	}

	now := nowString()
	inserted := 0
	for _, in := range inputs {
		// 冲突键是 (playlist_id, path)：重复路径直接忽略；
		// position 只在实际插入后递增，保证已有条目顺序不受影响
		res, err := tx.Exec(
			`INSERT INTO playlist_items (playlist_id, path, name, title, artist, album, position, added_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(playlist_id, path) DO NOTHING`,
			id, in.Path, in.Name, in.Title, in.Artist, in.Album, nextPos, now,
		)
		if err != nil {
			return nil, fmt.Errorf("添加歌单条目: %w", err)
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return nil, fmt.Errorf("读取添加结果: %w", err)
		}
		if affected > 0 {
			nextPos++
			inserted++
		}
	}

	// 有实际新增时才更新时间戳，纯重复请求不改变歌单排序
	if inserted > 0 {
		if _, err := tx.Exec(`UPDATE playlists SET updated_at = ? WHERE id = ?`, now, id); err != nil {
			return nil, fmt.Errorf("更新歌单时间: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("提交加曲事务: %w", err)
	}

	return s.GetPlaylist(username, id)
}

// RemoveItem 从歌单移除指定条目并返回最新详情；
// 歌单不存在返回 ErrPlaylistNotFound，条目不存在返回 ErrItemNotFound。
func (s *Store) RemoveItem(username string, id int64, itemID int64) (*Detail, error) {
	// 简单校验归属后直接删除，两个操作在同一连接上串行执行
	if _, err := s.playlistSummary(username, id); err != nil {
		return nil, err
	}

	res, err := s.db.Exec(`DELETE FROM playlist_items WHERE id = ? AND playlist_id = ?`, itemID, id)
	if err != nil {
		return nil, fmt.Errorf("删除歌单条目: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return nil, fmt.Errorf("读取删除结果: %w", err)
	}
	if affected == 0 {
		return nil, ErrItemNotFound
	}

	if _, err := s.db.Exec(`UPDATE playlists SET updated_at = ? WHERE id = ?`, nowString(), id); err != nil {
		return nil, fmt.Errorf("更新歌单时间: %w", err)
	}
	return s.GetPlaylist(username, id)
}

// normalizeFavorite 按收藏类型清空与该类型无关的键字段：
// 歌曲只以 path 区分，专辑以 album+artist 区分，歌手以 artist 区分。
// 这样同一对象的重复收藏会落到同一主键上，PUT 天然幂等。
func normalizeFavorite(in FavoriteInput) FavoriteInput {
	switch in.Kind {
	case KindTrack:
		in.Album = ""
		in.Artist = ""
	case KindAlbum:
		in.Path = ""
	case KindArtist:
		in.Path = ""
		in.Album = ""
	}
	return in
}

// AddFavorite 新增收藏；同一对象重复收藏为幂等操作（保留首次收藏时间）。
func (s *Store) AddFavorite(username string, in FavoriteInput) error {
	// 先归一化键字段，确保主键语义与收藏类型一致
	in = normalizeFavorite(in)
	_, err := s.db.Exec(
		`INSERT INTO favorites (username, kind, path, album, artist, name, title, added_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(username, kind, path, album, artist) DO NOTHING`,
		username, in.Kind, in.Path, in.Album, in.Artist, in.Name, in.Title, nowString(),
	)
	if err != nil {
		return fmt.Errorf("新增收藏: %w", err)
	}
	return nil
}

// ListFavorites 返回 username 指定类型（track/album/artist）的全部收藏，最近收藏在前。
func (s *Store) ListFavorites(username, kind string) ([]Favorite, error) {
	rows, err := s.db.Query(
		`SELECT kind, path, album, artist, name, title, added_at
FROM favorites WHERE username = ? AND kind = ?
ORDER BY added_at DESC, rowid DESC`,
		username, kind,
	)
	if err != nil {
		return nil, fmt.Errorf("查询收藏: %w", err)
	}
	defer rows.Close()

	// 空结果返回空切片，保证 JSON 为 []
	items := make([]Favorite, 0)
	for rows.Next() {
		var f Favorite
		if err := rows.Scan(&f.Kind, &f.Path, &f.Album, &f.Artist, &f.Name, &f.Title, &f.AddedAt); err != nil {
			return nil, fmt.Errorf("读取收藏行: %w", err)
		}
		items = append(items, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历收藏: %w", err)
	}
	return items, nil
}

// RemoveFavorite 取消收藏；对象本不存在时同样返回 nil（幂等）。
func (s *Store) RemoveFavorite(username, kind, path, album, artist string) error {
	// 与新增使用同一套键归一化，调用方多传无关字段也不会误删/漏删
	key := normalizeFavorite(FavoriteInput{Kind: kind, Path: path, Album: album, Artist: artist})
	_, err := s.db.Exec(
		`DELETE FROM favorites WHERE username = ? AND kind = ? AND path = ? AND album = ? AND artist = ?`,
		username, key.Kind, key.Path, key.Album, key.Artist,
	)
	if err != nil {
		return fmt.Errorf("取消收藏: %w", err)
	}
	return nil
}

// cleanRefPath 把引用路径规范化为斜杠分隔的干净相对路径。
// 歌单与收藏保存的是相对存储根的路径，文件变更回调可能带 "./"、"a/../a" 等写法，
// 统一清洗后才能与库内路径按同一口径比较。
func cleanRefPath(p string) string {
	return path.Clean(p)
}

// isUnderPath 判断 ref 是否指向 base 本身或 base 的下级路径。
// 以 '/' 为边界判断，避免把 "a" 误命中到 "ab/1.mp3" 这类同前缀路径。
func isUnderPath(ref, base string) bool {
	return ref == base || strings.HasPrefix(ref, base+"/")
}

// refBases 清洗一批待处理路径并去掉空值；
// 清洗后为 "." 的路径（根目录）不参与匹配，避免整库误删。
func refBases(paths []string) []string {
	bases := make([]string, 0, len(paths))
	for _, p := range paths {
		base := cleanRefPath(p)
		if base == "" || base == "." {
			continue
		}
		bases = append(bases, base)
	}
	return bases
}

// underAny 判断 ref 是否命中 bases 中任意一个路径（本身或子路径）。
func underAny(ref string, bases []string) bool {
	for _, base := range bases {
		if isUnderPath(ref, base) {
			return true
		}
	}
	return false
}

// playlistItemRef 是迁移/清理时使用的歌单条目引用快照。
type playlistItemRef struct {
	id   int64  // 条目 ID
	path string // 条目保存的曲目路径
}

// favoritePathRef 是迁移/清理时使用的歌曲收藏引用快照。
type favoritePathRef struct {
	username string // 收藏所属账号
	path     string // 收藏保存的曲目路径
}

// collectPlaylistRefs 读取全部歌单条目引用。
// 返回前必须消费并关闭 rows，避免单连接下后续写语句与未关闭的结果集冲突。
func collectPlaylistRefs(tx *sql.Tx) ([]playlistItemRef, error) {
	rows, err := tx.Query(`SELECT id, path FROM playlist_items`)
	if err != nil {
		return nil, fmt.Errorf("查询歌单条目引用: %w", err)
	}
	defer rows.Close()

	refs := make([]playlistItemRef, 0)
	for rows.Next() {
		var ref playlistItemRef
		if err := rows.Scan(&ref.id, &ref.path); err != nil {
			return nil, fmt.Errorf("读取歌单条目引用: %w", err)
		}
		refs = append(refs, ref)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历歌单条目引用: %w", err)
	}
	return refs, nil
}

// collectTrackFavoriteRefs 读取全部歌曲收藏引用（kind=track）。
func collectTrackFavoriteRefs(tx *sql.Tx) ([]favoritePathRef, error) {
	rows, err := tx.Query(`SELECT username, path FROM favorites WHERE kind = ?`, KindTrack)
	if err != nil {
		return nil, fmt.Errorf("查询歌曲收藏引用: %w", err)
	}
	defer rows.Close()

	refs := make([]favoritePathRef, 0)
	for rows.Next() {
		var ref favoritePathRef
		if err := rows.Scan(&ref.username, &ref.path); err != nil {
			return nil, fmt.Errorf("读取歌曲收藏引用: %w", err)
		}
		refs = append(refs, ref)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历歌曲收藏引用: %w", err)
	}
	return refs, nil
}

// RemovePaths 清理所有账号下指向被移除文件的歌单条目与歌曲收藏。
// 命中规则为「路径本身」或「路径 + "/" 前缀」：删除/移入回收站的是目录时，
// 其下所有曲目引用一并清理。专辑与歌手收藏只保存名称快照，不在此处处理。
// 任一步失败整体回滚，避免只清掉一半引用。
func (s *Store) RemovePaths(paths []string) error {
	bases := refBases(paths)
	if len(bases) == 0 {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始路径清理事务: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 先查询并收集引用，再逐条删除（单连接下结果集未关闭时不能执行写语句）
	items, err := collectPlaylistRefs(tx)
	if err != nil {
		return err
	}
	for _, ref := range items {
		if !underAny(ref.path, bases) {
			continue
		}
		if _, err := tx.Exec(`DELETE FROM playlist_items WHERE id = ?`, ref.id); err != nil {
			return fmt.Errorf("删除歌单条目 %d: %w", ref.id, err)
		}
	}

	favorites, err := collectTrackFavoriteRefs(tx)
	if err != nil {
		return err
	}
	for _, ref := range favorites {
		if !underAny(ref.path, bases) {
			continue
		}
		// 歌曲收藏的键只有 (username, kind, path)
		if _, err := tx.Exec(
			`DELETE FROM favorites WHERE username = ? AND kind = ? AND path = ?`,
			ref.username, KindTrack, ref.path,
		); err != nil {
			return fmt.Errorf("删除歌曲收藏 %q: %w", ref.path, err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交路径清理事务: %w", err)
	}
	return nil
}

// RelocatePaths 让所有账号下的歌单条目与歌曲收藏跟随文件路径变化：
// oldPath 本身及其子路径被改写为 newPath 开头，目录移动/重命名会级联更新。
// 目标路径已存在时用 UPDATE OR REPLACE 做去重（历史遗留的悬挂引用可能造成冲突）。
func (s *Store) RelocatePaths(oldPath, newPath string) error {
	oldBase := cleanRefPath(oldPath)
	newBase := cleanRefPath(newPath)
	// 根目录或空路径不参与改写；新旧相同时无需操作
	if oldBase == "" || oldBase == "." || newBase == "" || newBase == "." || oldBase == newBase {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始路径迁移事务: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 歌单条目：前缀替换，保留原有加入顺序与条目 ID
	items, err := collectPlaylistRefs(tx)
	if err != nil {
		return err
	}
	for _, ref := range items {
		if !isUnderPath(ref.path, oldBase) {
			continue
		}
		next := newBase + strings.TrimPrefix(ref.path, oldBase)
		if _, err := tx.Exec(
			`UPDATE OR REPLACE playlist_items SET path = ? WHERE id = ?`, next, ref.id,
		); err != nil {
			return fmt.Errorf("迁移歌单条目 %d: %w", ref.id, err)
		}
	}

	// 歌曲收藏：同样按前缀替换；冲突时保留迁移后的行
	favorites, err := collectTrackFavoriteRefs(tx)
	if err != nil {
		return err
	}
	for _, ref := range favorites {
		if !isUnderPath(ref.path, oldBase) {
			continue
		}
		next := newBase + strings.TrimPrefix(ref.path, oldBase)
		if _, err := tx.Exec(
			`UPDATE OR REPLACE favorites SET path = ? WHERE username = ? AND kind = ? AND path = ?`,
			next, ref.username, KindTrack, ref.path,
		); err != nil {
			return fmt.Errorf("迁移歌曲收藏 %q: %w", ref.path, err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交路径迁移事务: %w", err)
	}
	return nil
}
