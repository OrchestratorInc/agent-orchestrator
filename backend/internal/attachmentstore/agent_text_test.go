package attachmentstore

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFitAgentText(t *testing.T) {
	ctx := context.Background()
	s := New(t.TempDir())
	workspace := t.TempDir()

	short := strings.Repeat("a", AgentTextLimit)
	if got, err := s.FitAgentText(ctx, "s1", workspace, OverflowName("t1"), short, []string{short}); err != nil || got != short {
		t.Fatalf("text at the limit = %q, %v; want it unchanged", got[:20], err)
	}
	if _, err := os.Stat(filepath.Join(workspace, WorkspaceDir)); !os.IsNotExist(err) {
		t.Fatalf("text at the limit wrote a file: %v", err)
	}

	items := []string{"CI is failing on PR #1\nlog tail", "New review comment on PR #1\n" + strings.Repeat("b", AgentTextLimit)}
	long := strings.Join(items, "\n\n---\n\n")
	got, err := s.FitAgentText(ctx, "s1", workspace, OverflowName("t2"), long, items)
	if err != nil {
		t.Fatal(err)
	}
	want := "2 updates are too long to send inline. Read .ao/attachments/attachment-pr-updates-t2.md for the full text:\n- CI is failing on PR #1\n- New review comment on PR #1"
	if got != want {
		t.Fatalf("pointer = %q", got)
	}
	if again, err := s.FitAgentText(ctx, "s1", workspace, OverflowName("t2"), long, items); err != nil || again != got {
		t.Fatalf("second render of the same batch = %q, %v", again, err)
	}
	data, err := os.ReadFile(filepath.Join(workspace, WorkspaceDir, OverflowName("t2")))
	if err != nil || string(data) != long {
		t.Fatalf("worktree copy = %d bytes, %v", len(data), err)
	}
}

func TestOverflowPointerStopsBeforeTheLimit(t *testing.T) {
	items := make([]string, 500)
	for i := range items {
		items[i] = "New review comment from @reviewer on internal/some/long/path/file.go:123"
	}
	got := overflowPointer(".ao/attachments/x.md", items)
	if len(got) > AgentTextLimit || !strings.HasSuffix(got, "more in the file") {
		t.Fatalf("pointer is %d chars, tail %q", len(got), got[len(got)-40:])
	}
}
