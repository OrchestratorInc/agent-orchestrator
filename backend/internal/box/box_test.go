package box

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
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

func TestWalledSessionWritesOnlyItsOwnRepository(t *testing.T) {
	managed, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	write := func(path, text string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	root := filepath.Join(managed, Dir, "proj", "sess-1")
	project, private := filepath.Join(managed, "project", ".git"), filepath.Join(Repo(root), ".git")
	for _, repo := range []string{project, private} {
		write(filepath.Join(repo, "worktrees", "sess-1", "commondir"), "../..\n")
	}
	write(Borrowed(root), filepath.Join(project, "objects")+"\n")

	write(filepath.Join(root, ".git"), "gitdir: "+filepath.Join(private, "worktrees", "sess-1")+"\n")
	paths, err := readGit(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range paths.write {
		if !strings.HasPrefix(path, private+string(filepath.Separator)) {
			t.Fatalf("the wall can write %q, outside its own repository", path)
		}
	}
	if !slices.Contains(paths.deny, filepath.Join(private, "objects", "info", "alternates")) {
		t.Fatalf("the wall can change which objects it borrows: deny %q", paths.deny)
	}

	write(filepath.Join(root, ".git"), "gitdir: "+filepath.Join(project, "worktrees", "sess-1")+"\n")
	if paths, err := readGit(root); err == nil {
		t.Fatalf("a worktree of the project repository was accepted: %+v", paths)
	}
}
