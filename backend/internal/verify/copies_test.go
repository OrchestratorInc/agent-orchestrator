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
	keepCopy(dir)
	remove()
	if _, err := os.Stat(dir); err != nil {
		t.Fatal(err)
	}
	StopUnfinished(t.Context(), locks, os.Environ(), io.Discard)
	if _, err := os.Stat(filepath.Dir(dir)); !os.IsNotExist(err) {
		t.Errorf("the copy is still there: %v", err)
	}
}

// The checkout of a test for another computer is at a fixed place.
func TestACheckoutForAnotherComputerStaysUntilTheNextRun(t *testing.T) {
	_, root := behind(t)
	locks := t.TempDir()
	place := filepath.Join(locks, "checkouts", "key", "0", "shop")
	unpack := func() func() {
		t.Helper()
		objects, err := os.Create(filepath.Join(t.TempDir(), "objects"))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = objects.Close() }()
		packed, err := Pack(t.Context(), root, nil, objects)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := objects.Seek(0, io.SeekStart); err != nil {
			t.Fatal(err)
		}
		remove, err := Unpack(t.Context(), locks, place, packed, objects)
		if err != nil {
			t.Fatal(err)
		}
		return remove
	}
	there := func() bool { _, err := os.Stat(place); return err == nil }
	remove := unpack()
	keepCopy(place)
	remove()
	if !there() {
		t.Error("it is gone, and its app still runs")
	}
	remove = unpack()
	removeCopy(t.Context(), place) // what stops a leftover never takes the one that now runs here
	if !there() {
		t.Error("the next run's own checkout is gone")
	}
	remove()
	if there() {
		t.Error("it was left behind")
	}
}
