package box

import (
	"context"
	"os"
	"slices"
	"testing"
)

func TestOnlyWalledCallsChange(t *testing.T) {
	plain := "/Users/me/.ao/data/worktrees/proj/sess-1"
	walled := "/Users/me/.ao/data/worktrees/" + Dir + "/proj/sess-2"

	for _, args := range [][]string{
		{"-C", plain, "status", "--porcelain"},
		{"worktree", "add", plain, "-b", "feature"},
		{"fetch", "origin"},
	} {
		name, got := Git("git", args)
		if name != "git" || !slices.Equal(got, args) {
			t.Fatalf("Git(%q) = %q %q, want it unchanged", args, name, got)
		}
	}
	if name, got := Git("node", []string{walled}); name != "node" || !slices.Equal(got, []string{walled}) {
		t.Fatalf("non-git command changed: %q %q", name, got)
	}

	argv := []string{"/runtime/node", "/runtime/entry.js"}
	got, err := Wrap(context.Background(), plain, argv)
	if err != nil || !slices.Equal(got, argv) {
		t.Fatalf("Wrap(plain) = %q, %v; want the argv unchanged", got, err)
	}

	if _, got := Git("git", []string{"-C", walled, "status"}); !slices.Contains(got, "core.hooksPath="+os.DevNull) {
		t.Fatalf("walled git kept its hooks: %q", got)
	}
}
