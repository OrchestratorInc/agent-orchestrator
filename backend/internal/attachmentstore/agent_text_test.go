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
	if got, err := s.FitAgentText(ctx, "s1", workspace, short, []string{short}, AgentTextLimit); err != nil || got != short {
		t.Fatalf("text at the limit = %q, %v; want it unchanged", got[:20], err)
	}
	if _, err := os.Stat(filepath.Join(workspace, WorkspaceDir)); !os.IsNotExist(err) {
		t.Fatalf("text at the limit wrote a file: %v", err)
	}

	items := []string{"CI is failing on PR #1\nlog tail", "New review comment on PR #1\n" + strings.Repeat("b", AgentTextLimit)}
	long := strings.Join(items, "\n\n---\n\n")
	got, err := s.FitAgentText(ctx, "s1", workspace, long, items, AgentTextLimit)
	if err != nil {
		t.Fatal(err)
	}
	want := "2 updates are too long to send inline. Read .ao/attachments/" + OverflowName(long) + " for the full text:\n- CI is failing on PR #1\n- New review comment on PR #1"
	if got != want {
		t.Fatalf("pointer = %q", got)
	}
	if err := os.WriteFile(filepath.Join(workspace, WorkspaceDir, OverflowName(long)), []byte("edited"), 0o600); err != nil {
		t.Fatal(err)
	}
	if again, err := s.FitAgentText(ctx, "s1", workspace, long, items, AgentTextLimit); err != nil || again != got {
		t.Fatalf("second render of the same batch = %q, %v", again, err)
	}
	data, err := os.ReadFile(filepath.Join(workspace, WorkspaceDir, OverflowName(long)))
	if err != nil || string(data) != long {
		t.Fatalf("worktree copy = %d bytes, %v", len(data), err)
	}

	if err := os.RemoveAll(filepath.Join(workspace, ".ao")); err != nil {
		t.Fatal(err)
	}
	if err := s.RestoreOverflow(ctx, "s1", workspace, got); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(filepath.Join(workspace, WorkspaceDir, OverflowName(long)))
	if err != nil || string(data) != long {
		t.Fatalf("restored worktree copy = %d bytes, %v", len(data), err)
	}
	if ignore, err := os.ReadFile(filepath.Join(workspace, WorkspaceDir, ".gitignore")); err != nil || string(ignore) != "*\n" {
		t.Fatalf("restored overflow files are visible to git: %q, %v", ignore, err)
	}

	// A later batch that starts the same but carries more must not point at
	// the earlier file, which lacks the new item.
	more := append(items, "New review comment on PR #1\nthird finding")
	longer := strings.Join(more, "\n\n---\n\n")
	if OverflowName(longer) == OverflowName(long) {
		t.Fatal("a changed batch reused the earlier file name")
	}
	if _, err := s.FitAgentText(ctx, "s1", workspace, longer, more, AgentTextLimit); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(filepath.Join(workspace, WorkspaceDir, OverflowName(longer)))
	if err != nil || !strings.Contains(string(data), "third finding") {
		t.Fatalf("the changed batch's file is missing its new item: %v", err)
	}
}

func TestOverflowPointerStopsBeforeTheLimit(t *testing.T) {
	items := make([]string, 500)
	for i := range items {
		items[i] = "New review comment from @reviewer on internal/some/long/path/file.go:123"
	}
	got := overflowPointer(".ao/attachments/x.md", items, AgentTextLimit)
	if len(got) > AgentTextLimit || !strings.HasSuffix(got, "more in the file") {
		t.Fatalf("pointer is %d chars, tail %q", len(got), got[len(got)-40:])
	}
}
