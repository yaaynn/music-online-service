// 标签修复工具的 CLI 入口：
//
//	# 只预览（默认，不写任何文件）
//	go run ./cmd/tagfix -path /path/to/music
//
//	# 输出修复副本到新目录
//	go run ./cmd/tagfix -path /path/to/music -out /path/to/fixed -apply
//
//	# 原地改写（必须提供备份目录）
//	go run ./cmd/tagfix -path /path/to/music -in-place -backup-dir /path/to/backup -apply
//
//	# 交互式处理"需人工抉择"的字段，进度可写入 decisions.json 复用
//	go run ./cmd/tagfix -path /path/to/music -decide
//	go run ./cmd/tagfix -path /path/to/music -decisions decisions.json -out ... -apply
//
// 工具默认只读预览；无法判定的字段不会自动写入，必须由人工抉择。
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"music-online-service/internal/config"
	"music-online-service/internal/media"
	"music-online-service/internal/tagfix"
)

func main() {
	configPath := flag.String("config", "config.toml", "配置文件路径（用于识别只读库，可不存在）")
	scanPath := flag.String("path", "", "要扫描的目录（必填）")
	outDir := flag.String("out", "", "输出副本目录（与 -in-place 互斥）")
	inPlace := flag.Bool("in-place", false, "原地改写源文件（必须同时提供 -backup-dir）")
	backupDir := flag.String("backup-dir", "", "原地改写前的备份目录")
	apply := flag.Bool("apply", false, "真正写入；不传时只预览并输出计划")
	decisionsPath := flag.String("decisions", "", "人工抉择结果 JSON 文件")
	decide := flag.Bool("decide", false, "交互式处理需人工抉择的字段")
	reportPath := flag.String("report", "", "报告输出前缀，生成 <前缀>.json 与 <前缀>.md")
	flag.Parse()

	if *scanPath == "" {
		fatal("必须用 -path 指定要扫描的目录")
	}
	rootAbs, err := filepath.Abs(*scanPath)
	if err != nil {
		fatal(fmt.Sprintf("解析扫描目录失败: %v", err))
	}
	if fi, err := os.Stat(rootAbs); err != nil || !fi.IsDir() {
		fatal(fmt.Sprintf("扫描目录不存在或不是目录: %s", rootAbs))
	}

	// 预览阶段：只读扫描，不产生任何写入
	plans, err := tagfix.Scan(rootAbs, "")
	if err != nil {
		fatal(fmt.Sprintf("扫描失败: %v", err))
	}

	// 读取配置中的只读库路径，标记位于只读库的文件：
	// 这样即使使用者误用 -in-place，也会被工具拒绝
	libPaths := loadLibraryPaths(*configPath)
	if len(libPaths) > 0 {
		for i := range plans {
			if underAny(plans[i].AbsPath, libPaths) {
				plans[i].ReadOnly = true
			}
		}
	}

	// 载入既有的人工抉择（便于中断后继续）
	if *decisionsPath != "" {
		ds, err := loadDecisions(*decisionsPath)
		if err != nil {
			fatal(fmt.Sprintf("读取抉择文件失败: %v", err))
		}
		applied := tagfix.SetDecisions(plans, ds)
		fmt.Printf("已载入人工抉择 %d 条，匹配成功 %d 条\n\n", len(ds), applied)
	}

	// 交互式抉择：只询问 review/broken，auto/clean 不打扰使用者
	if *decide {
		if err := runInteractive(plans); err != nil {
			fatal(fmt.Sprintf("交互式抉择失败: %v", err))
		}
	}

	sum := tagfix.Summarize(plans)
	printSummary(rootAbs, sum)

	// 输出报告（JSON 便于机器处理，Markdown 便于人工查看）
	if *reportPath != "" {
		if err := writeReports(*reportPath, rootAbs, plans); err != nil {
			fatal(fmt.Sprintf("写报告失败: %v", err))
		}
		fmt.Printf("报告已写入 %s.json 与 %s.md\n", *reportPath, *reportPath)
	}

	// 未指定 -apply 时到此为止：绝不写文件
	if !*apply {
		if sum.FilesToWrite > 0 || sum.ReviewFields > 0 {
			fmt.Println("\n当前为预览模式，未写入任何文件。加 -apply 并指定 -out 或 -in-place 才会落盘。")
		}
		return
	}

	// 写入模式校验
	if *outDir == "" && !*inPlace {
		fatal("-apply 需要同时指定 -out（输出副本）或 -in-place（原地改写）")
	}
	if *outDir != "" && *inPlace {
		fatal("-out 与 -in-place 不能同时使用")
	}
	opt := tagfix.WriteOptions{Mode: tagfix.ModeOut, OutDir: absOrDie(*outDir)}
	if *inPlace {
		if *backupDir == "" {
			fatal("-in-place 必须同时指定 -backup-dir，保证原文件可恢复")
		}
		opt = tagfix.WriteOptions{Mode: tagfix.ModeInPlace, BackupDir: absOrDie(*backupDir)}
	}

	res := tagfix.Apply(plans, opt)
	fmt.Printf("\n写入完成：成功 %d，无需修改 %d，失败 %d\n", res.Fixed, res.Unchanged, res.Failed)
	for _, p := range plans {
		if p.Result == "failed" {
			fmt.Printf("  失败: %s\n      原因: %s\n", p.Path, p.WriteErr)
		}
	}
	if res.Failed > 0 {
		os.Exit(1)
	}
}

// fatal 打印错误并退出（CLI 的统一错误出口）。
func fatal(msg string) {
	fmt.Fprintln(os.Stderr, "错误: "+msg)
	os.Exit(1)
}

// absOrDie 把用户传入的目录转成绝对路径，失败直接退出。
func absOrDie(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		fatal(fmt.Sprintf("解析路径 %s 失败: %v", p, err))
	}
	return abs
}

// loadLibraryPaths 读取配置中的只读库绝对路径；配置文件不存在或解析失败时返回空，
// 不影响主流程（CLI 仍可在任意目录上做只读预览）。
func loadLibraryPaths(configPath string) []string {
	if _, err := os.Stat(configPath); err != nil {
		return nil
	}
	cfg, err := config.Load(configPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "提示: 配置文件解析失败，跳过只读库识别: %v\n", err)
		return nil
	}
	paths := make([]string, 0, len(cfg.Libraries))
	for _, lib := range cfg.Libraries {
		abs, err := filepath.Abs(lib.Path)
		if err != nil {
			continue
		}
		paths = append(paths, abs)
	}
	return paths
}

// underAny 判断文件路径是否位于任一目录之下（含目录本身）。
func underAny(file string, dirs []string) bool {
	for _, d := range dirs {
		if file == d || strings.HasPrefix(file, d+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

// printSummary 打印扫描汇总。
func printSummary(root string, s tagfix.Summary) {
	fmt.Printf("扫描目录: %s\n", root)
	fmt.Printf("mp3 文件: %d（待写入 %d）\n", s.FilesScanned, s.FilesToWrite)
	fmt.Printf("字段: 可自动修复 %d，需人工抉择 %d，不可恢复 %d，正常 %d\n",
		s.AutoFields, s.ReviewFields, s.BrokenFields, s.CleanFields)
	if s.ScanErrors > 0 {
		fmt.Printf("解析失败文件: %d（详见报告）\n", s.ScanErrors)
	}
}

// writeReports 同时写出 JSON 与 Markdown 报告。
func writeReports(prefix, root string, plans []tagfix.FilePlan) error {
	rep := tagfix.NewReport(root, plans)

	jf, err := os.Create(prefix + ".json")
	if err != nil {
		return err
	}
	if err := tagfix.WriteJSON(jf, rep); err != nil {
		_ = jf.Close()
		return err
	}
	_ = jf.Close()

	mf, err := os.Create(prefix + ".md")
	if err != nil {
		return err
	}
	if err := tagfix.WriteMarkdown(mf, rep); err != nil {
		_ = mf.Close()
		return err
	}
	return mf.Close()
}

// loadDecisions 读取 decisions.json（格式为 {"decisions":[...]}）。
func loadDecisions(path string) ([]tagfix.Decision, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var f struct {
		Decisions []tagfix.Decision `json:"decisions"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, err
	}
	return f.Decisions, nil
}

// runInteractive 逐条询问 review/broken 字段：
// 输入编号采用候选，输入文本作为自定义值，s 跳过，q 结束剩余询问。
func runInteractive(plans []tagfix.FilePlan) error {
	reader := bufio.NewReader(os.Stdin)
	asked := 0
	for i := range plans {
		p := &plans[i]
		for j := range p.Fields {
			f := &p.Fields[j]
			if f.Kind != media.TagReview && f.Kind != media.TagBroken {
				continue
			}
			asked++
			fmt.Printf("\n[%d] %s\n  字段: %s\n  原文: %q\n", asked, p.Path, f.Field, f.Raw)
			if f.Reason != "" {
				fmt.Printf("  原因: %s\n", f.Reason)
			}
			for k, c := range f.Candidates {
				fmt.Printf("  %d) [%s] %s（常用字 %d%%）\n",
					k+1, c.Encoding, c.Text, int(c.CommonHanRatio*100))
			}
			fmt.Print("  输入编号 / 自定义文本 / s=跳过 / q=退出: ")

			line, err := reader.ReadString('\n')
			if err != nil && line == "" {
				return err
			}
			line = strings.TrimSpace(line)
			switch {
			case line == "" || strings.EqualFold(line, "s"):
				break
			case strings.EqualFold(line, "q"):
				fmt.Println("\n已停止交互，当前已作出的抉择会保留在本次运行中。")
				return nil
			case isCandidateIndex(line, len(f.Candidates)):
				idx, _ := strconv.Atoi(line)
				f.Decision = f.Candidates[idx-1].Text
				f.Decided = true
			default:
				// 其余输入视为用户手工填写的最终文本
				f.Decision = line
				f.Decided = true
			}
		}
	}
	if asked == 0 {
		fmt.Println("没有需要人工抉择的字段。")
	}
	return nil
}

// isCandidateIndex 判断输入是否是有效的候选编号（1 起始，且不超过候选数）。
func isCandidateIndex(s string, n int) bool {
	if n <= 0 || s == "" {
		return false
	}
	idx, err := strconv.Atoi(s)
	if err != nil {
		return false
	}
	return idx >= 1 && idx <= n
}
