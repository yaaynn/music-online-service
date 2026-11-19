// 验证已关联歌词优先于同名 .lrc：注入 BoundLyrics 后，
// 接口应直接返回 bound 来源（含翻译），忽略磁盘上的同名 .lrc。
package media

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"music-online-service/internal/roots"
)

// fakeBound 是测试用的关联歌词来源。
type fakeBound struct{}

// AssociatedLyrics 始终返回固定歌词，用于验证优先级。
func (fakeBound) AssociatedLyrics(_, _ string) (LyricsResult, bool) {
	return LyricsResult{
		Synced:      true,
		Source:      "bound",
		Lines:       []LyricLine{{Time: 1, Text: "关联歌词"}},
		Translation: []LyricLine{{Time: 1, Text: "translated"}},
	}, true
}

func TestBoundLyricsPriority(t *testing.T) {
	root := t.TempDir()
	writeMP3(t, root, "song.mp3", buildMP3WithLyrics("[00:02.00]inner"))
	// 同名 .lrc 存在也不应生效：已关联歌词优先级最高
	if err := os.WriteFile(filepath.Join(root, "song.lrc"), []byte("[00:01.00]sidecar"), 0o644); err != nil {
		t.Fatalf("写 .lrc 失败: %v", err)
	}

	handler := NewHandler(roots.NewSingle(root), NewCachedTagger(t.TempDir()))
	handler.SetBoundLyrics(fakeBound{})

	req := httptest.NewRequest(http.MethodGet, "/api/media/lyrics?path=song.mp3", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("应返回 200，实际 %d", rec.Code)
	}
	got := decodeLyricsBody(t, rec)
	if got.Source != "bound" {
		t.Fatalf("应优先返回 bound，实际 %q", got.Source)
	}
	if len(got.Lines) != 1 || got.Lines[0].Text != "关联歌词" {
		t.Fatalf("歌词行异常: %+v", got.Lines)
	}
	if len(got.Translation) != 1 || got.Translation[0].Text != "translated" {
		t.Fatalf("翻译行异常: %+v", got.Translation)
	}
}
