// 本文件生成扫描报告：一份机器可读的 JSON，一份便于人看的 Markdown。
// 报告只包含扫描与分级结果，不包含任何写入操作。
package tagfix

import (
	"encoding/json"
	"fmt"
	"io"
	"path"
	"strings"
	"time"

	"music-online-service/internal/media"
)

// Report 是整次扫描的报告结构（JSON 输出的顶层对象）。
type Report struct {
	GeneratedAt string     `json:"generatedAt"` // 生成时间（RFC3339）
	Root        string     `json:"root"`        // 扫描的展示根路径
	Summary     Summary    `json:"summary"`     // 统计汇总
	Files       []FilePlan `json:"files"`       // 逐文件明细
}

// NewReport 组装报告对象。
func NewReport(root string, plans []FilePlan) Report {
	return Report{
		GeneratedAt: time.Now().Format(time.RFC3339),
		Root:        root,
		Summary:     Summarize(plans),
		Files:       plans,
	}
}

// WriteJSON 把报告写成缩进 JSON，便于后续用 decisions.json 回填。
func WriteJSON(w io.Writer, rep Report) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	return enc.Encode(rep)
}

// WriteMarkdown 生成人读报告：
// 先汇总，再按"需人工抉择 → 不可恢复 → 可自动修复 → 扫描错误"分节。
// 需抉择的字段会列出全部候选与文件名提示，由使用者自己判断。
func WriteMarkdown(w io.Writer, rep Report) error {
	var b strings.Builder

	fmt.Fprintf(&b, "# 标签修复报告\n\n")
	fmt.Fprintf(&b, "- 扫描目录：`%s`\n", rep.Root)
	fmt.Fprintf(&b, "- 生成时间：%s\n\n", rep.GeneratedAt)

	// 汇总表
	b.WriteString("## 汇总\n\n")
	b.WriteString("| 项目 | 数量 |\n| --- | --- |\n")
	fmt.Fprintf(&b, "| 扫描 mp3 文件 | %d |\n", rep.Summary.FilesScanned)
	fmt.Fprintf(&b, "| 待写入文件 | %d |\n", rep.Summary.FilesToWrite)
	fmt.Fprintf(&b, "| 可自动修复字段 | %d |\n", rep.Summary.AutoFields)
	fmt.Fprintf(&b, "| 需人工抉择字段 | %d |\n", rep.Summary.ReviewFields)
	fmt.Fprintf(&b, "| 不可恢复字段 | %d |\n", rep.Summary.BrokenFields)
	fmt.Fprintf(&b, "| 正常字段 | %d |\n", rep.Summary.CleanFields)
	fmt.Fprintf(&b, "| 解析失败文件 | %d |\n\n", rep.Summary.ScanErrors)

	// 需人工抉择
	b.WriteString("## 需人工抉择\n\n")
	b.WriteString("这些字段存在候选，但工具无法可靠判定，**不会自动写入**。\n\n")
	reviewCount := 0
	for _, p := range rep.Files {
		var lines []string
		for _, f := range p.Fields {
			if f.Kind != media.TagReview {
				continue
			}
			lines = append(lines, renderReviewField(f))
		}
		if len(lines) == 0 {
			continue
		}
		reviewCount++
		fmt.Fprintf(&b, "### %s\n\n", p.Path)
		for _, l := range lines {
			b.WriteString(l)
		}
		fmt.Fprintf(&b, "- 文件名提示：`%s`（候选是否与文件名中的歌手/标题一致，请人工判断）\n\n", path.Base(p.Path))
	}
	if reviewCount == 0 {
		b.WriteString("无。\n\n")
	}

	// 不可恢复
	b.WriteString("## 不可恢复\n\n")
	b.WriteString("标签字节本身已损坏（含替换符/私用区/控制字符），无法从数据中恢复，只能手工填写。\n\n")
	brokenCount := 0
	for _, p := range rep.Files {
		var lines []string
		for _, f := range p.Fields {
			if f.Kind != media.TagBroken {
				continue
			}
			lines = append(lines, fmt.Sprintf("- **%s**：原文 `%s`\n", f.Field, escapeCell(f.Raw)))
		}
		if len(lines) == 0 {
			continue
		}
		brokenCount++
		fmt.Fprintf(&b, "### %s\n\n", p.Path)
		for _, l := range lines {
			b.WriteString(l)
		}
		b.WriteString("\n")
	}
	if brokenCount == 0 {
		b.WriteString("无。\n\n")
	}

	// 可自动修复
	b.WriteString("## 可自动修复\n\n")
	for _, p := range rep.Files {
		var lines []string
		for _, f := range p.Fields {
			if f.Kind != media.TagAuto {
				continue
			}
			lines = append(lines, fmt.Sprintf("- **%s**：`%s` → `%s`\n", f.Field, escapeCell(f.Raw), escapeCell(f.Fixed)))
		}
		if len(lines) == 0 {
			continue
		}
		fmt.Fprintf(&b, "### %s\n\n", p.Path)
		for _, l := range lines {
			b.WriteString(l)
		}
		b.WriteString("\n")
	}

	// 扫描错误
	var errLines []string
	for _, p := range rep.Files {
		if p.Err != "" {
			errLines = append(errLines, fmt.Sprintf("- `%s`：%s\n", p.Path, p.Err))
		}
	}
	if len(errLines) > 0 {
		b.WriteString("## 扫描错误\n\n")
		for _, l := range errLines {
			b.WriteString(l)
		}
		b.WriteString("\n")
	}

	_, err := io.WriteString(w, b.String())
	return err
}

// renderReviewField 渲染单个待抉择字段：原文 + 全部候选 + 判定原因。
func renderReviewField(f FieldPlan) string {
	var b strings.Builder
	fmt.Fprintf(&b, "- **%s**：原文 `%s`\n", f.Field, escapeCell(f.Raw))
	for i, c := range f.Candidates {
		// 未达门槛的候选同样列出（它可能就是正确答案），用"未达门槛"标注
		status := "达门槛"
		if !c.Acceptable {
			status = "未达门槛"
		}
		fmt.Fprintf(&b, "  %d. [%s] `%s`（常用字 %d%%，%s）\n",
			i+1, c.Encoding, escapeCell(c.Text), int(c.CommonHanRatio*100), status)
	}
	if f.Reason != "" {
		fmt.Fprintf(&b, "  - 原因：%s\n", f.Reason)
	}
	return b.String()
}

// escapeCell 转义 Markdown 表格/反引号中会破坏文本的字符。
func escapeCell(s string) string {
	s = strings.ReplaceAll(s, "`", "'")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	return s
}
