package verify

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// behind is a clone on branch cart whose origin has a newer main. It has files
// that are changed, staged, deleted, new and ignored.
func behind(t *testing.T) (origin, root string) {
	t.Helper()
	origin = repository(t)
	commit(t, origin, "old.txt", "old\n")
	commit(t, origin, ".gitignore", "*.env\n")
	root = filepath.Join(t.TempDir(), "shop")
	mustGit(t, origin, "clone", "-q", "file://"+origin, root)
	mustGit(t, root, "switch", "-q", "-c", "cart")
	commit(t, root, "cart.txt", "cart\n")
	commit(t, origin, "new.txt", "newest\n")
	for name, text := range map[string]string{"cart.txt": "cart, changed\n", "staged.txt": "staged\n", "flow.sh": "true\n", "my.env": "TOKEN=x\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	mustGit(t, root, "add", "staged.txt")
	if err := os.Remove(filepath.Join(root, "old.txt")); err != nil {
		t.Fatal(err)
	}
	return origin, root
}

func contents(dir string) string {
	var found []string
	for _, name := range []string{"app.txt", "cart.txt", "flow.sh", "my.env", "new.txt", "old.txt", "staged.txt"} {
		if text, err := os.ReadFile(filepath.Join(dir, name)); err == nil {
			found = append(found, name+"="+strings.TrimSpace(string(text)))
		}
	}
	return strings.Join(found, "; ")
}

func TestACopyHasTheNewestBaseAndLeavesTheCheckoutAlone(t *testing.T) {
	origin, root := behind(t)
	state := func() string {
		return mustGit(t, root, "for-each-ref", "refs/heads") + mustGit(t, root, "status", "--porcelain") + mustGit(t, root, "rev-parse", "HEAD") + mustGit(t, root, "worktree", "list")
	}
	before := state()
	dir, remove, source, err := WithNewest(t.Context(), root, "")
	if err != nil {
		t.Fatal(err)
	}
	if got, want := contents(dir), "app.txt=one; cart.txt=cart, changed; flow.sh=true; new.txt=newest; staged.txt=staged"; got != want {
		t.Errorf("the copy has %s\nwant %s", got, want)
	}
	if filepath.Base(dir) != "shop" {
		t.Errorf("the copy is called %s", dir)
	}
	newest := mustGit(t, origin, "rev-parse", "HEAD")
	if source.Branch != "cart" || source.Commit != mustGit(t, root, "rev-parse", "HEAD") || !source.Dirty || source.Base == nil ||
		source.Base.Branch != "main" || source.Base.Commit != newest || source.Base.Problem != "" {
		t.Errorf("source = %+v, base %+v", source, source.Base)
	}
	result := Result{Branch: source.Branch, Commit: source.Commit, Dirty: source.Dirty, Base: source.Base,
		Repos: []Repo{{Name: "app", Commit: strings.Repeat("a", 40), With: []With{{Name: "acme/app#7", Commit: strings.Repeat("b", 40)}}}}}
	if got, want := result.Label(), "cart "+source.Commit[:7]+" + not committed + main "+newest[:7]+" of "+source.Base.Day+"   |   app: aaaaaaa + acme/app#7 bbbbbbb"; got != want {
		t.Errorf("label = %q\nwant    %q", got, want)
	}
	remove()
	if after := state(); after != before {
		t.Errorf("the checkout changed from\n%s\nto\n%s", before, after)
	}
	if _, err := os.Stat(filepath.Dir(dir)); !os.IsNotExist(err) {
		t.Errorf("the copy was left behind: %v", err)
	}
}

func TestAChangeThatConflictsWithTheNewestBaseIsNotTested(t *testing.T) {
	origin, root := behind(t)
	// Against a file that is not even committed here.
	commit(t, origin, "flow.sh", "false\n")
	_, remove, source, err := WithNewest(t.Context(), root, "")
	if err == nil || !strings.Contains(err.Error(), "the newest main and this branch both change flow.sh. Merge main into the branch") {
		t.Fatalf("err = %v", err)
	}
	if remove != nil || source.Branch != "cart" || source.Base == nil {
		t.Errorf("source = %+v", source)
	}
	if strings.Count(mustGit(t, root, "worktree", "list"), "\n") != 0 {
		t.Error("the copy was left behind")
	}
}

func TestWhichBaseIsMerged(t *testing.T) {
	origin, root := behind(t)
	mustGit(t, origin, "switch", "-q", "-c", "release", "HEAD~1")
	commit(t, origin, "app.txt", "release\n")
	mustGit(t, origin, "switch", "-q", "main")
	gone := t.TempDir()
	for name, test := range map[string]struct {
		branch, origin string
		has, lacks     string
		problem        bool
		none           bool
	}{
		"another branch":      {branch: "release", origin: origin, has: "app.txt=release", lacks: "new.txt"},
		"a branch not there":  {branch: "typo", origin: origin, has: "app.txt=one", lacks: "new.txt", problem: true},
		"an origin not there": {origin: filepath.Join(gone, "nothing"), has: "flow.sh=true", lacks: "new.txt", problem: true},
		"more than a name":    {branch: "main:refs/heads/other", origin: origin, has: "app.txt=one", lacks: "new.txt", problem: true},
		"no origin":           {has: "flow.sh=true", lacks: "new.txt", none: true},
		"a branch, no origin": {branch: "release", has: "app.txt=one", lacks: "new.txt", problem: true},
	} {
		mustGit(t, root, "config", "remote.origin.url", "file://"+test.origin)
		if test.origin == "" {
			mustGit(t, root, "remote", "remove", "origin")
		}
		dir, remove, source, err := WithNewest(t.Context(), root, test.branch)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := contents(dir); !strings.Contains(got, test.has) || strings.Contains(got, test.lacks) {
			t.Errorf("%s: the copy has %s", name, got)
		}
		if (source.Base == nil) != test.none || source.Base != nil && (source.Base.Problem != "") != test.problem {
			t.Errorf("%s: base = %+v", name, source.Base)
		}
		remove()
		if test.origin == "" {
			mustGit(t, root, "remote", "add", "origin", "file://"+origin)
		}
	}
}

// A copy shares the branches of the person's clone.
func TestABaseWritesToNoBranch(t *testing.T) {
	_, root := behind(t)
	for _, there := range []bool{false, true} {
		if there {
			mustGit(t, root, "branch", "other", "main")
		}
		before := mustGit(t, root, "for-each-ref", "refs/heads")
		_, remove, source, err := WithNewest(t.Context(), root, "main:refs/heads/other")
		if err != nil {
			t.Fatal(err)
		}
		remove()
		if after := mustGit(t, root, "for-each-ref", "refs/heads"); after != before || source.Base.Problem != "that is not the name of a branch" {
			t.Errorf("other is there = %v: base %+v, the branches went from\n%s\nto\n%s", there, source.Base, before, after)
		}
	}
}

// A person can hide new files from their own git status.
func TestACopyHasANewFileThatGitStatusHides(t *testing.T) {
	origin := repository(t)
	commit(t, origin, ".gitignore", "*.env\n")
	root := filepath.Join(t.TempDir(), "shop")
	mustGit(t, origin, "clone", "-q", "file://"+origin, root)
	mustGit(t, root, "config", "status.showUntrackedFiles", "no")
	for _, name := range []string{"flow.sh", "my.env"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("new"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	dir, remove, source, err := WithNewest(t.Context(), root, "")
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	if got := contents(dir); got != "app.txt=one; flow.sh=new" || !source.Dirty {
		t.Errorf("the copy has %s, dirty = %v", got, source.Dirty)
	}
	packed, err := Pack(t.Context(), root, nil, io.Discard)
	if err != nil || packed.Tree == "" {
		t.Errorf("another machine would not get it: %+v, %v", packed, err)
	}
}

// A Cloud session can start from a clone without history.
func TestTheNewestBaseMergesIntoAShallowClone(t *testing.T) {
	origin, _ := behind(t)
	branch(t, origin, "cart", "cart.txt", "cart\n")
	root := filepath.Join(t.TempDir(), "shop")
	mustGit(t, origin, "clone", "-q", "--depth=1", "--branch=cart", "file://"+origin, root)
	commit(t, root, "mine.txt", "mine\n")
	commit(t, origin, "app.txt", "two\n")
	dir, remove, source, err := WithNewest(t.Context(), root, "")
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	if got := contents(dir); !strings.Contains(got, "app.txt=two; cart.txt=cart") || source.Base.Problem != "" {
		t.Errorf("the copy has %s, base %+v", got, source.Base)
	}
}
