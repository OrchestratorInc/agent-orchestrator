package verify

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The stop command is a file of the copy, so a try later needs the copy too.
func TestACopyStaysUntilItsAppIsStopped(t *testing.T) {
	_, root := behind(t)
	outside, locks := t.TempDir(), t.TempDir()
	refuse, stops := filepath.Join(outside, "refuse"), filepath.Join(outside, "stops")
	touch(t, refuse)
	script := "#!/bin/sh\n[ ! -e '" + refuse + "' ] || exit 1\npwd >> '" + stops + "'\n"
	if err := os.WriteFile(filepath.Join(root, "stop.sh"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	copies := func() int { return strings.Count(mustGit(t, root, "worktree", "list"), "\n") }
	marks := func() int {
		left, _ := filepath.Glob(filepath.Join(locks, "*"+unfinishedSuffix))
		return len(left)
	}
	dir, remove, _, err := WithNewest(t.Context(), root, "")
	if err != nil {
		t.Fatal(err)
	}
	// Changes merged in make a copy of the copy, which goes first.
	app, removeApp, err := Combine(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	recipe, _ := appRecipe(t)
	recipe.Stop, recipe.Test = "./stop.sh", "true"
	result := &Result{}
	opts := Options{Root: dir, Checkout: root, OutDir: t.TempDir(), LockDir: locks, Recipe: recipe, Repos: []Repo{{Name: "app", Dir: app}, {Name: "own", Dir: outside}}, Log: io.Discard}
	if err := Run(t.Context(), opts, result); err != nil {
		t.Fatal(err)
	}
	removeApp()
	remove()
	if result.OK || !strings.HasPrefix(failedStep(result), "Stop the app") || copies() != 2 || marks() != 1 {
		t.Fatalf("after a stop that failed: %q, %d copies, %d marks", failedStep(result), copies(), marks())
	}
	StopUnfinished(t.Context(), locks, os.Environ(), io.Discard)
	if copies() != 2 || marks() != 1 {
		t.Errorf("after a second one: %d copies, %d marks", copies(), marks())
	}
	if err := os.Remove(refuse); err != nil {
		t.Fatal(err)
	}
	StopUnfinished(t.Context(), locks, os.Environ(), io.Discard)
	if text, _ := os.ReadFile(stops); !strings.HasSuffix(strings.TrimSpace(string(text)), filepath.Base(filepath.Dir(dir))+"/shop") {
		t.Errorf("it stopped in %q, not in %s", text, dir)
	}
	_, err = os.Stat(filepath.Dir(dir))
	if _, own := os.Stat(outside); copies() != 0 || marks() != 0 || !os.IsNotExist(err) || own != nil {
		t.Errorf("after it worked: %d copies, %d marks, %v, the person's own folder: %v", copies(), marks(), err, own)
	}
}

// Nothing can stop an app again that has no stop command.
func TestTheNextRunDeletesTheCopyOfAnAppWithoutAStopCommand(t *testing.T) {
	_, root := behind(t)
	locks := t.TempDir()
	dir, remove, _, err := WithNewest(t.Context(), root, "")
	if err != nil {
		t.Fatal(err)
	}
	opts := Options{Root: dir, LockDir: locks, Log: io.Discard, project: "shop"}
	opts.clearLeftovers(t.Context()) // and then it is killed, or the app does not end
	remove()
	if _, err := os.Stat(dir); err != nil {
		t.Fatal(err)
	}
	StopUnfinished(t.Context(), locks, os.Environ(), io.Discard)
	if _, err := os.Stat(filepath.Dir(dir)); !os.IsNotExist(err) {
		t.Errorf("the copy is still there: %v", err)
	}
}

// A stop command that is broken for good is replaced by the next version's, which
// stops the same Compose project.
func TestCopiesGoOnceAnyRunOfTheCheckoutCouldStop(t *testing.T) {
	_, root := behind(t)
	locks, stops := t.TempDir(), filepath.Join(t.TempDir(), "stops")
	recipe, _ := appRecipe(t)
	recipe.Stop, recipe.Test = "./stop.sh", "true"
	for _, script := range []string{"echo first >> '" + stops + "'; exit 1", "echo second >> '" + stops + "'; exit 1", "echo third >> '" + stops + "'"} {
		if err := os.WriteFile(filepath.Join(root, "stop.sh"), []byte("#!/bin/sh\n"+script+"\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		dir, remove, _, err := WithNewest(t.Context(), root, "")
		if err != nil {
			t.Fatal(err)
		}
		if err := Run(t.Context(), Options{Root: dir, Checkout: root, OutDir: t.TempDir(), LockDir: locks, Recipe: recipe, Log: io.Discard}, &Result{}); err != nil {
			t.Fatal(err)
		}
		remove()
	}
	if text, _ := os.ReadFile(stops); string(text) != "first\nfirst\nsecond\nsecond\nthird\n" {
		t.Errorf("stopped with %q", text)
	}
	marks, _ := filepath.Glob(filepath.Join(locks, "*"+unfinishedSuffix))
	if left := mustGit(t, root, "worktree", "list"); strings.Contains(left, "\n") || len(marks) != 0 {
		t.Errorf("left %v and\n%s", marks, left)
	}
}

func TestCopiesOfKilledRunsGoUnlessTheirAppMayRun(t *testing.T) {
	_, root := behind(t)
	locks := t.TempDir()
	early, packed, _ := send(t, root, locks, nil)
	started, _, _ := send(t, root, locks, nil)
	keepCopy(started)
	place := filepath.Dir(filepath.Dir(early))
	writeFile(t, place, "report/report.html", "the report")
	ClearCopies(t.Context(), place)
	for dir, stays := range map[string]bool{early: false, started: true, filepath.Join(place, "report"): true} {
		if _, err := os.Stat(dir); (err == nil) != stays {
			t.Errorf("%s stays = %v", dir, err == nil)
		}
	}
	if filepath.Base(started) != packed.Folder || early == started {
		t.Errorf("the copies are %s and %s", early, started)
	}
}
