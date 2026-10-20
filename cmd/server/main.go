// server 是家庭云盘服务的后端入口。
// 初版仅提供 -adduser 子命令用于创建用户账号；
// HTTP 服务的完整组装（路由、中间件等）在后续任务中完成。
package main

import (
	"bytes"
	"flag"
	"fmt"
	"os"

	"golang.org/x/term"

	"music-online-service/internal/auth"
	"music-online-service/internal/config"
)

func main() {
	// -config 指定配置文件路径（默认 config.toml）；
	// -adduser 指定要创建的用户名，非空时进入建号流程并退出。
	configPath := flag.String("config", "config.toml", "配置文件路径")
	addUser := flag.String("adduser", "", "创建指定名称的用户后退出")
	flag.Parse()

	// 初版尚无服务逻辑：未指定 -adduser 时打印用法提示后退出
	if *addUser == "" {
		fmt.Fprintln(os.Stderr, "HTTP 服务尚未实现；创建用户请使用: server -adduser <用户名>")
		os.Exit(2)
	}

	if err := runAddUser(*configPath, *addUser); err != nil {
		fmt.Fprintln(os.Stderr, "错误:", err)
		os.Exit(1)
	}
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
		return fmt.Errorf("读取密码: %w", err)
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
