// Package auth 提供用户账号的存储与口令校验能力：
// 基于 SQLite 保存用户名与 bcrypt 口令哈希，供登录接口与 -adduser CLI 复用。
package auth

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	// 注册纯 Go 实现的 SQLite 驱动（驱动名 "sqlite"，无需 CGO），
	// 具体驱动仅在 OpenStore 中通过 database/sql 按名使用，故采用匿名导入。
	_ "modernc.org/sqlite"

	"golang.org/x/crypto/bcrypt"
)

// Store 封装 users 表的 SQLite 访问，所有方法并发安全（依赖 database/sql 连接池）。
type Store struct {
	db *sql.DB
}

// OpenStore 打开（或创建）位于 dbPath 的 SQLite 数据库，并确保 users 表存在。
// dbPath 传 ":memory:" 时使用内存库（主要供测试）。
// users 表结构：username 为主键保证唯一，password_hash 保存 bcrypt 哈希且禁止为空。
func OpenStore(dbPath string) (*Store, error) {
	// 内存库没有父目录；文件库则先确保父目录存在，
	// 否则 SQLite 打开时会报 "unable to open database file"（默认 ./data 目录可能尚未创建）
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0700); err != nil {
			return nil, fmt.Errorf("创建数据库目录: %w", err)
		}
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("打开数据库 %s: %w", dbPath, err)
	}

	// 建表语句使用 IF NOT EXISTS，重复打开已有库时为幂等操作
	const schema = `CREATE TABLE IF NOT EXISTS users (
username      TEXT PRIMARY KEY,
password_hash TEXT NOT NULL
)`
	if _, err := db.Exec(schema); err != nil {
		// 建表失败时关闭连接，避免资源泄漏
		db.Close()
		return nil, fmt.Errorf("建表 users: %w", err)
	}

	return &Store{db: db}, nil
}

// Verify 校验 username 对应口令是否正确。
// 用户不存在时返回 (false, nil)（不报错）；口令匹配返回 (true, nil)；查询失败返回错误。
//
// 注意：本方法不具等时化性质——用户不存在时直接提前返回，不执行任何 bcrypt 比较，
// 与真实用户路径（一次 bcrypt 比较）之间存在明显时序差，无法据此实现防用户枚举。
// 登录路径应改用 Authenticate（其内部对两类凭证失败各执行恰好一次 bcrypt 比较）；
// 本方法保留供测试/CLI 等不关心时序的调用方使用。
func (s *Store) Verify(username, password string) (bool, error) {
	var hash string
	err := s.db.QueryRow(`SELECT password_hash FROM users WHERE username = ?`, username).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		// 用户不存在：属正常业务分支，校验结果为 false
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("查询用户 %s: %w", username, err)
	}

	// bcrypt 每次哈希带随机盐，比较失败即口令错误
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) != nil {
		return false, nil
	}
	return true, nil
}

// ErrInvalidCredentials 是凭证校验失败的通用哨兵错误：用户不存在与口令错误
// 均返回同一错误值，调用方（handler）据此统一回复 401，不区分具体原因以防用户枚举。
var ErrInvalidCredentials = errors.New("凭证错误")

// dummyBcryptHash 是固定 bcrypt 哈希（已知明文 dummy_password 的 bcrypt 值，
// 与任何实际输入比较都会失败）。仅用于 Authenticate 的"用户不存在"分支，
// 使两类凭证类失败各执行恰好一次 bcrypt 比较，耗时形态一致。
const dummyBcryptHash = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy"

// Authenticate 校验登录凭证；任何失败（用户不存在/密码错/存储错误）都返回非 nil 错误，
// 且两种"凭证类失败"都恰好执行一次 bcrypt 比较（未知用户对固定 dummy 哈希比较），
// 使响应耗时不可区分，防止用户枚举。handler 层不应再用 Verify 做登录。
func (s *Store) Authenticate(username, password string) error {
	var hash string
	err := s.db.QueryRow(`SELECT password_hash FROM users WHERE username = ?`, username).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		// 用户不存在：对固定 dummy 哈希执行一次 bcrypt 比较，
		// 与"真实用户口令比较"路径的耗时形态对齐，随后返回与"口令错误"相同的通用错误
		_ = bcrypt.CompareHashAndPassword([]byte(dummyBcryptHash), []byte(password))
		return ErrInvalidCredentials
	}
	if err != nil {
		// 真实数据库故障：包装后上抛，由 handler 转为 500
		return fmt.Errorf("查询用户 %s: %w", username, err)
	}

	// 用户存在：执行恰好一次 bcrypt 比较；失败时返回与"用户不存在"相同的通用错误
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) != nil {
		return ErrInvalidCredentials
	}
	return nil
}

// AddUser 以 bcrypt 默认代价哈希口令并写入新用户。
// 用户名已存在时因主键冲突返回 error；口令超过 bcrypt 72 字节上限也会返回 error。
func (s *Store) AddUser(username, password string) error {
	// bcrypt.DefaultCost（10）在安全性与登录耗时之间取得平衡
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return fmt.Errorf("生成口令哈希: %w", err)
	}

	if _, err := s.db.Exec(`INSERT INTO users (username, password_hash) VALUES (?, ?)`,
		username, string(hash)); err != nil {
		// 同名主键冲突（UNIQUE constraint failed）与其他写入错误统一在此包装返回
		return fmt.Errorf("添加用户 %s: %w", username, err)
	}
	return nil
}

// Close 释放底层数据库连接；进程退出前调用可确保资源及时归还。
func (s *Store) Close() error {
	return s.db.Close()
}
