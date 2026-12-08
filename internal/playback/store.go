// Package playback 提供跨设备播放状态的存储与 HTTP 接口：
// 每个登录用户一份快照（队列、当前下标、模式、进度、版本号），
// 数据保存在与用户/歌单相同的 SQLite 文件中，按用户名隔离。
// 前端只在启动与切回页面时拉取，不做实时推送或轮询。
package playback

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	// 复用与 auth/collection 相同的纯 Go SQLite 驱动（无需 CGO）
	_ "modernc.org/sqlite"
)

// 播放模式常量：与前端 PlayMode 的取值一一对应。
const (
	ModeOrdered = "ordered" // 顺序播放
	ModeLoop    = "loop"    // 列表循环
	ModeSingle  = "single"  // 单曲循环
	ModeShuffle = "shuffle" // 随机播放
)

// MaxQueueSize 是单次快照允许的最大队列长度，防止异常请求写入超大 JSON。
const MaxQueueSize = 500

// Track 是队列中的单曲快照：只强制校验 path/name，
// media 保留前端提交的原始标签 JSON（服务端不需要理解其内部结构）。
type Track struct {
	Path  string          `json:"path"`
	Name  string          `json:"name"`
	Media json.RawMessage `json:"media"`
}

// Snapshot 是读取接口返回的完整播放快照；Revision 由服务端递增，用于跨设备判断新旧。
type Snapshot struct {
	Queue    []Track `json:"queue"`
	Index    int     `json:"index"`
	Mode     string  `json:"mode"`
	Position float64 `json:"position"`
	Revision int64   `json:"revision"`
}

// PutInput 是写入完整快照的入参（不包含服务端维护的 revision）。
type PutInput struct {
	Queue    []Track `json:"queue"`
	Index    int     `json:"index"`
	Mode     string  `json:"mode"`
	Position float64 `json:"position"`
}

// Store 封装 playback_state 表的 SQLite 访问。
// 所有方法并发安全：底层连接池最大 1 个连接，写操作天然串行，避免 SQLITE_BUSY。
type Store struct {
	db *sql.DB
}

// OpenStore 打开（或创建）位于 dbPath 的 SQLite 数据库，并确保快照表存在。
// dbPath 传 ":memory:" 时使用内存库（主要供测试）。
func OpenStore(dbPath string) (*Store, error) {
	// 文件库先确保父目录存在；":memory:" 没有父目录
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0700); err != nil {
			return nil, fmt.Errorf("创建数据库目录: %w", err)
		}
	}

	// 文件库通过 DSN 启用忙等待与外键（每个连接生效）；内存库保持简单 DSN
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

// migrate 创建播放快照表；IF NOT EXISTS 保证重复打开时幂等。
func (s *Store) migrate() error {
	// current_path 冗余保存当前曲路径，供进度接口做"同曲才更新"的守卫，
	// 避免为了比较路径而在数据库中解析整份队列 JSON。
	const schema = `CREATE TABLE IF NOT EXISTS playback_state (
username     TEXT PRIMARY KEY,
queue_json   TEXT NOT NULL,
current_index INTEGER NOT NULL,
mode         TEXT NOT NULL,
position     REAL NOT NULL,
current_path TEXT NOT NULL DEFAULT '',
revision     INTEGER NOT NULL,
updated_at   TEXT NOT NULL
)`
	if _, err := s.db.Exec(schema); err != nil {
		return fmt.Errorf("建表 playback_state: %w", err)
	}
	return nil
}

// Close 释放底层数据库连接。
func (s *Store) Close() error {
	return s.db.Close()
}

// Get 读取指定用户的播放快照；没有记录时返回空快照（revision 为 0），不报错。
func (s *Store) Get(username string) (Snapshot, error) {
	var (
		queueJSON string
		snap      Snapshot
	)
	err := s.db.QueryRow(
		`SELECT queue_json, current_index, mode, position, revision FROM playback_state WHERE username = ?`,
		username,
	).Scan(&queueJSON, &snap.Index, &snap.Mode, &snap.Position, &snap.Revision)
	if errors.Is(err, sql.ErrNoRows) {
		// 空快照显式使用非 nil 的队列，保证 JSON 输出为 [] 而不是 null
		return Snapshot{Queue: []Track{}, Index: -1, Mode: ModeOrdered, Revision: 0}, nil
	}
	if err != nil {
		return Snapshot{}, fmt.Errorf("读取播放快照: %w", err)
	}

	if err := json.Unmarshal([]byte(queueJSON), &snap.Queue); err != nil {
		return Snapshot{}, fmt.Errorf("解析播放队列: %w", err)
	}
	// 历史数据或手工写入可能留下 null，统一归一为空队列
	if snap.Queue == nil {
		snap.Queue = []Track{}
	}
	return snap, nil
}

// Put 覆盖写入完整快照并让 revision 加一，返回新的 revision。
// 同一用户的并发写入由单连接串行化，revision 不会重复。
func (s *Store) Put(username string, in PutInput) (int64, error) {
	// 队列先序列化为 JSON；入参合法性由 handler 校验，这里只处理存储失败
	queueJSON, err := json.Marshal(in.Queue)
	if err != nil {
		return 0, fmt.Errorf("序列化播放队列: %w", err)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("开始事务: %w", err)
	}
	// 任何提前返回都回滚，避免悬挂事务占用唯一连接
	defer func() { _ = tx.Rollback() }()

	// 读取当前 revision；没有记录时从 0 开始递增
	var current int64
	err = tx.QueryRow(`SELECT revision FROM playback_state WHERE username = ?`, username).Scan(&current)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, fmt.Errorf("读取 revision: %w", err)
	}
	nextRevision := current + 1

	// 冗余记录当前曲路径；下标非法（无当前曲）时留空
	currentPath := ""
	if in.Index >= 0 && in.Index < len(in.Queue) {
		currentPath = in.Queue[in.Index].Path
	}
	now := time.Now().UTC().Format(time.RFC3339)

	_, err = tx.Exec(
		`INSERT INTO playback_state
(username, queue_json, current_index, mode, position, current_path, revision, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(username) DO UPDATE SET
queue_json = excluded.queue_json,
current_index = excluded.current_index,
mode = excluded.mode,
position = excluded.position,
current_path = excluded.current_path,
revision = excluded.revision,
updated_at = excluded.updated_at`,
		username, queueJSON, in.Index, in.Mode, in.Position, currentPath, nextRevision, now,
	)
	if err != nil {
		return 0, fmt.Errorf("写入播放快照: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("提交播放快照: %w", err)
	}
	return nextRevision, nil
}

// PutPosition 只更新进度：仅当服务端当前下标与路径仍匹配时生效，
// 避免另一台设备已换队列后，旧设备的进度上报覆盖新队列。
// 该接口不递增 revision，因此不会被跨设备拉取误判为"队列已更新"。
func (s *Store) PutPosition(username string, index int, trackPath string, position float64) (bool, error) {
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.Exec(
		`UPDATE playback_state SET position = ?, updated_at = ?
WHERE username = ? AND current_index = ? AND current_path = ?`,
		position, now, username, index, trackPath,
	)
	if err != nil {
		return false, fmt.Errorf("更新播放进度: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("读取进度更新结果: %w", err)
	}
	return affected > 0, nil
}
