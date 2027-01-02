package devices

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// filesLab is a storageLab with one quiet session, no process running from its
// folders, and nothing blocking a delete.
func filesLab(t *testing.T) *storageLab {
	t.Helper()
	lab := newStorageLab(t)
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-time.Hour), Session: "s-1", Title: "Fix login", Project: "demo"}}
	running(t, "node /elsewhere/node_modules/.bin/vite\n", nil)
	return lab
}

func running(t *testing.T, commands string, err error) {
	t.Helper()
	prev := runningCommands
	runningCommands = func(context.Context) (string, error) { return commands, err }
	t.Cleanup(func() { runningCommands = prev })
}

func measured(t *testing.T, svc *Service) []SessionFiles {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		files, measuring, err := svc.sessionFiles(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if !measuring {
			return files
		}
		if time.Now().After(deadline) {
			t.Fatal("never measured")
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func deleteFiles(svc *Service, id domain.SessionID) error {
	return svc.deleteSessionFiles(context.Background(), id)
}

func TestSessionFilesCountsPackagesAndBuilds(t *testing.T) {
	lab := filesLab(t)
	mkfile(t, lab.app("ios", "Pods", "Lib", "lib.a"), "pod")
	empty := filepath.Join(lab.dataDir, "worktrees", "proj", "s-2")
	mkfile(t, filepath.Join(empty, "main.go"), "package main")
	mine := filepath.Join(filepath.Dir(lab.dataDir), "my-project")
	mkfile(t, filepath.Join(mine, "node_modules", "x"), "x")
	lab.spaces = append(lab.spaces, WorkspaceInfo{Path: empty, Session: "s-2"}, WorkspaceInfo{Path: mine, Session: "s-3"})
	svc := lab.service()
	files := measured(t, svc)
	if len(files) != 1 {
		t.Fatalf("listed %+v, want only the session with something to delete", files)
	}
	got := files[0]
	if got.Session != "s-1" || got.Title != "Fix login" || got.Project != "demo" || got.InUse || got.Bytes <= 0 {
		t.Fatalf("row = %+v", got)
	}
	if err := deleteFiles(svc, "s-1"); err != nil {
		t.Fatal(err)
	}
	for _, gone := range []string{lab.app("node_modules"), filepath.Join(lab.worktree, "node_modules"), lab.app("ios", "Pods"), lab.app("ios", "build"), lab.app("android", "app", "build")} {
		if exists(gone) {
			t.Errorf("%s is still there", gone)
		}
	}
	if !exists(lab.app("ios", "Podfile")) || !exists(filepath.Join(mine, "node_modules", "x")) || exists(svc.sweptDir()) {
		t.Error("deleted something else, or left the moved folders")
	}
	if left := measured(t, svc); len(left) != 0 {
		t.Errorf("after the delete listed %+v", left)
	}
}

func TestSessionFilesLeavesOutHardLinkedFiles(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows reports no link count")
	}
	lab := filesLab(t)
	store := filepath.Join(filepath.Dir(lab.dataDir), "store", "big")
	mkfile(t, store, strings.Repeat("x", 1<<20))
	before := measured(t, lab.service())[0].Bytes
	if err := os.Link(store, filepath.Join(lab.worktree, "node_modules", "big")); err != nil {
		t.Fatal(err)
	}
	if after := measured(t, lab.service())[0].Bytes; after != before {
		t.Fatalf("a file that stays in the store added %d bytes", after-before)
	}
}

func TestSessionFilesSharedFolderIsOneLockedRow(t *testing.T) {
	lab := filesLab(t)
	lab.spaces = append(lab.spaces, WorkspaceInfo{Path: lab.worktree, LastActive: storageNow.Add(-2 * time.Hour), Busy: true, Session: "s-0"})
	svc := lab.service()
	files := measured(t, svc)
	if len(files) != 1 || files[0].Session != "s-1" || !files[0].InUse {
		t.Fatalf("listed %+v, want one locked row for the session last active", files)
	}
	if err := deleteFiles(svc, "s-1"); errorCode(err) != "STORAGE_ITEM_IN_USE" || !exists(lab.app("node_modules")) {
		t.Fatalf("err = %v", err)
	}
}

func TestSessionFilesLockedByARunningProcess(t *testing.T) {
	lab := filesLab(t)
	resolved, err := filepath.EvalSymlinks(lab.app("node_modules"))
	if err != nil {
		t.Fatal(err)
	}
	for name, set := range map[string]func(){
		"dev server":      func() { running(t, "node "+resolved+"/.bin/expo start\n", nil) },
		"no process list": func() { running(t, "", errors.New("ps failed")) },
	} {
		set()
		svc := lab.service()
		if files := measured(t, svc); len(files) != 1 || !files[0].InUse {
			t.Errorf("%s: listed %+v, want it locked", name, files)
		}
		if err := deleteFiles(svc, "s-1"); errorCode(err) != "STORAGE_ITEM_IN_USE" {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	// An install under way.
	running(t, "npm ci\n", nil)
	svc := lab.service()
	if err := os.Chtimes(lab.app("node_modules"), storageNow, storageNow); err != nil {
		t.Fatal(err)
	}
	if err := deleteFiles(svc, "s-1"); errorCode(err) != "STORAGE_ITEM_IN_USE" {
		t.Errorf("while installing: err = %v", err)
	}
	if !exists(lab.app("node_modules")) || !exists(lab.app("ios", "build")) {
		t.Error("deleted folders in use")
	}
}

func TestSessionFilesLockedByAProcessNamingALinkedDataFolder(t *testing.T) {
	lab := filesLab(t)
	lab.service() // dates the files before the link, which it does not follow
	linked := filepath.Join(t.TempDir(), "linked")
	if err := os.Symlink(lab.dataDir, linked); err != nil {
		t.Skip("symlinks are not allowed here")
	}
	lab.dataDir = linked
	lab.spaces[0].Path = filepath.Join(linked, "worktrees", "proj", "s-1")
	running(t, "node "+filepath.Join(lab.spaces[0].Path, "node_modules", ".bin", "vite")+"\n", nil)
	svc := lab.service()
	if files := measured(t, svc); len(files) != 1 || !files[0].InUse {
		t.Errorf("listed %+v, want it locked", files)
	}
	if err := deleteFiles(svc, "s-1"); errorCode(err) != "STORAGE_ITEM_IN_USE" || !exists(filepath.Join(lab.worktree, "node_modules")) {
		t.Errorf("err = %v", err)
	}
}

func TestDeleteSessionFilesKeepsCodeAndUntrackedWork(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	lab := filesLab(t)
	holdsWork = realHoldsWork
	runGit(t, lab.worktree, "init", "-q")
	mkfile(t, filepath.Join(lab.worktree, ".gitignore"), "node_modules/\nPods/\n**/ios/build/\n")
	mkfile(t, lab.app("node_modules", "patched", "index.js"), "mine")
	runGit(t, lab.worktree, "add", ".gitignore", "packages/mobile/ios/Podfile")
	runGit(t, lab.worktree, "add", "-f", "packages/mobile/node_modules/patched/index.js")
	svc := lab.service()
	status := func() string {
		out, err := exec.Command("git", "-C", lab.worktree, "status", "--porcelain").Output()
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	before := status()
	if err := deleteFiles(svc, "s-1"); err != nil {
		t.Fatal(err)
	}
	if exists(filepath.Join(lab.worktree, "node_modules")) || exists(lab.app("ios", "build")) {
		t.Error("left ignored packages or builds")
	}
	// Tracked, and not ignored (android/app/build is in no .gitignore here).
	if !exists(lab.app("node_modules", "patched", "index.js")) || !exists(lab.app("android", "app", "build")) {
		t.Error("deleted files git does not ignore")
	}
	if after := status(); after != before {
		t.Errorf("git status changed:\n%s\nwas\n%s", after, before)
	}
}

func TestDeleteSessionFilesKeepsARepositoryInsidePackages(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	lab := filesLab(t)
	holdsWork = realHoldsWork
	runGit(t, lab.worktree, "init", "-q")
	mkfile(t, filepath.Join(lab.worktree, ".gitignore"), "node_modules/\nPods/\nbuild/\n.cxx/\n")
	clone := lab.app("node_modules", "@me", "my-lib")
	mkfile(t, filepath.Join(clone, "index.js"), "mine")
	runGit(t, clone, "init", "-q")
	submodule := lab.app("ios", "Pods", "Fork", ".git")
	mkfile(t, submodule, "gitdir: ../elsewhere")
	runGit(t, lab.worktree, "init", "-q", "--bare", lab.app("ios", "build", "SourcePackages", "repositories", "swift-lib-1a2b"))
	mkfile(t, lab.app("ios", "build", "SourcePackages", "checkouts", "swift-lib", ".git", "HEAD"), "ref")
	bare := filepath.Join(lab.worktree, "packages", "web", "node_modules", "cache", "mirror.git")
	mkdir(t, filepath.Dir(bare))
	runGit(t, lab.worktree, "init", "-q", "--bare", bare)
	mine := filepath.Join(lab.worktree, "packages", "api", "node_modules", "SourcePackages", "checkouts", "lib", ".git")
	mkfile(t, filepath.Join(mine, "HEAD"), "ref")
	svc := lab.service()
	measured(t, svc)
	for _, size := range svc.sizes.byTree {
		for _, dir := range size.dirs {
			if strings.HasSuffix(dir, filepath.Join("mobile", "node_modules")) {
				t.Errorf("counted a repository as packages: %v", size.dirs)
			}
		}
	}
	if err := deleteFiles(svc, "s-1"); err != nil {
		t.Fatal(err)
	}
	for _, kept := range []string{filepath.Join(clone, "index.js"), submodule, filepath.Join(bare, "HEAD"), mine} {
		if !exists(kept) {
			t.Errorf("deleted a repository inside the packages: %s", kept)
		}
	}
	if exists(filepath.Join(lab.worktree, "node_modules")) || exists(lab.app("ios", "build")) {
		t.Error("kept packages or a build that hold no one's work")
	}
}

func TestDeleteSessionFilesSkipsSymlinkedPackages(t *testing.T) {
	lab := filesLab(t)
	shared := filepath.Join(filepath.Dir(lab.dataDir), "main", "node_modules")
	mkfile(t, filepath.Join(shared, "lib", "index.js"), "shared")
	linked := filepath.Join(lab.worktree, "packages", "web", "node_modules")
	mkdir(t, filepath.Dir(linked))
	if err := os.Symlink(shared, linked); err != nil {
		t.Skip("no symlinks here")
	}
	if err := deleteFiles(lab.service(), "s-1"); err != nil {
		t.Fatal(err)
	}
	if !exists(linked) || !exists(filepath.Join(shared, "lib", "index.js")) {
		t.Fatal("followed a symlink out of the session's folder")
	}
}

func TestDeleteSessionFilesRefusesASessionThatStartedWorking(t *testing.T) {
	lab := filesLab(t)
	svc := lab.service()
	holdsWork = func(context.Context, string, string) bool { lab.spaces[0].Busy = true; return false }
	if err := deleteFiles(svc, "s-1"); errorCode(err) != "STORAGE_ITEM_IN_USE" || !exists(lab.app("node_modules")) {
		t.Fatalf("err = %v", err)
	}
	if err := deleteFiles(svc, "s-9"); errorCode(err) != "STORAGE_ITEM_NOT_FOUND" {
		t.Fatalf("unknown session: err = %v", err)
	}
}

func TestDeleteSessionFilesStopsWhenTheRenameFails(t *testing.T) {
	lab := filesLab(t)
	prev := renameDir
	renameDir = func(string, string) error { return errors.New("in use by another process") }
	t.Cleanup(func() { renameDir = prev })
	err := deleteFiles(lab.service(), "s-1")
	var known *apierr.Error
	if !errors.As(err, &known) || known.Code != "STORAGE_DELETE_FAILED" || !strings.Contains(known.Message, "in use by another process") {
		t.Fatalf("err = %v", err)
	}
	if !exists(lab.app("node_modules", "lib", "android", "build", "x")) {
		t.Fatal("deleted in place")
	}
}

func TestDeleteSessionFilesWithWorktreesOnAnotherVolume(t *testing.T) {
	lab := filesLab(t)
	svc := lab.service()
	prev := renameDir
	renameDir = func(from, to string) error {
		if strictlyInside(svc.sweptDir(), to) {
			return &os.LinkError{Op: "rename", Err: errCrossDevice}
		}
		return prev(from, to)
	}
	t.Cleanup(func() { renameDir = prev })
	if err := deleteFiles(svc, "s-1"); err != nil {
		t.Fatal(err)
	}
	if exists(lab.app("node_modules")) || exists(lab.app("ios", "build")) {
		t.Error("left packages or builds")
	}
	if entries, _ := os.ReadDir(filepath.Join(lab.dataDir, "worktrees")); len(entries) != 1 {
		t.Errorf("left the folder it moved them to: %v", entries)
	}
}

func TestDeleteSessionFilesLeavesAFolderThatLinksOutside(t *testing.T) {
	lab := filesLab(t)
	mine := filepath.Join(filepath.Dir(lab.dataDir), "my-project")
	mkfile(t, filepath.Join(mine, "node_modules", "x"), "x")
	link := filepath.Join(lab.dataDir, "worktrees", "proj", "s-2")
	if err := os.Symlink(mine, link); err != nil {
		t.Skip("symlinks are not allowed here")
	}
	lab.spaces = []WorkspaceInfo{{Path: link, LastActive: storageNow.Add(-time.Hour), Session: "s-2"}}
	svc := lab.service()
	if files := measured(t, svc); len(files) != 0 {
		t.Errorf("listed %+v, want nothing outside the worktrees", files)
	}
	if err := deleteFiles(svc, "s-2"); errorCode(err) != "STORAGE_ITEM_NOT_FOUND" || !exists(filepath.Join(mine, "node_modules", "x")) {
		t.Fatalf("err = %v", err)
	}
}

func TestDeleteSessionFilesRefusesAFileWrittenJustNow(t *testing.T) {
	lab := filesLab(t)
	svc := lab.service()
	written := lab.app("ios", "build", "App.app", "App")
	mkfile(t, written, "new")
	for path, at := range map[string]time.Time{written: storageNow, filepath.Dir(written): storageNow.Add(-time.Hour), lab.app("ios", "build"): storageNow.Add(-time.Hour)} {
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}
	if err := deleteFiles(svc, "s-1"); errorCode(err) != "STORAGE_ITEM_IN_USE" || !exists(written) || !exists(lab.app("node_modules")) {
		t.Fatalf("err = %v", err)
	}
}

func TestDeleteSessionFilesAsksGitAgainBeforeEachFolder(t *testing.T) {
	lab := filesLab(t)
	svc := lab.service()
	asked := map[string]int{}
	holdsWork = func(_ context.Context, _, dir string) bool {
		asked[dir]++
		return filepath.Base(filepath.Dir(dir)) == "ios" && asked[dir] > 1
	}
	if err := deleteFiles(svc, "s-1"); err != nil {
		t.Fatal(err)
	}
	if !exists(lab.app("ios", "build")) || exists(filepath.Join(lab.worktree, "node_modules")) {
		t.Fatal("deleted a folder that came to hold tracked files, or kept the others")
	}
}

func TestDeleteSessionFilesLooksForWritesAgainBeforeEachFolder(t *testing.T) {
	lab := filesLab(t)
	svc := lab.service()
	packages := filepath.Join(lab.worktree, "node_modules")
	asked := 0
	holdsWork = func(_ context.Context, _, dir string) bool {
		if filepath.Base(dir) == "node_modules" && filepath.Base(filepath.Dir(dir)) == filepath.Base(lab.worktree) {
			if asked++; asked == 2 {
				file := filepath.Join(packages, "lib", "android", "build", "x")
				if err := os.Chtimes(file, storageNow, storageNow); err != nil {
					t.Fatal(err)
				}
			}
		}
		return false
	}
	if err := deleteFiles(svc, "s-1"); errorCode(err) != "STORAGE_ITEM_IN_USE" {
		t.Fatalf("err = %v, want the folder in use", err)
	}
	if asked != 2 || !exists(packages) {
		t.Fatal("deleted packages written to after the first look")
	}
}

func TestDeleteSessionFilesCancelledIsNotASuccess(t *testing.T) {
	for _, tc := range []struct {
		name    string
		looking bool
	}{{"while looking", true}, {"while deleting", false}} {
		t.Run(tc.name, func(t *testing.T) {
			lab := filesLab(t)
			svc := lab.service()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			asked, stopAt := 0, 1
			if !tc.looking {
				stopAt += len(installedDirs(ctx, lab.worktree))
			}
			holdsWork = func(ctx context.Context, _, _ string) bool {
				if asked++; asked >= stopAt {
					cancel()
				}
				return ctx.Err() != nil
			}
			if err := svc.deleteSessionFiles(ctx, "s-1"); !errors.Is(err, context.Canceled) {
				t.Fatalf("err = %v, want the cancellation", err)
			}
			if !exists(filepath.Join(lab.worktree, "node_modules")) || !exists(lab.app("ios", "build")) {
				t.Fatal("deleted a folder after the request was cancelled")
			}
		})
	}
}

func TestWrittenSinceCancelledCountsAsWritten(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if !writtenSince(ctx, t.TempDir(), time.Now().Add(time.Hour)) {
		t.Fatal("an unfinished look counted as quiet")
	}
}

func TestDeleteSessionFilesSaysWhenTheMovedFolderStays(t *testing.T) {
	if runtime.GOOS == "windows" || os.Getuid() == 0 {
		t.Skip("needs a folder that cannot be emptied")
	}
	lab := filesLab(t)
	svc := lab.service()
	locked := filepath.Join(lab.worktree, "node_modules", "locked")
	mkfile(t, filepath.Join(locked, "x"), "x")
	old := storageNow.Add(-time.Hour)
	for _, path := range []string{filepath.Join(locked, "x"), locked, filepath.Dir(locked)} {
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(locked, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = filepath.WalkDir(svc.sweptDir(), func(path string, d os.DirEntry, _ error) error {
			if d != nil && d.IsDir() {
				_ = os.Chmod(path, 0o700)
			}
			return nil
		})
	})
	if err := deleteFiles(svc, "s-1"); errorCode(err) != "STORAGE_DELETE_FAILED" {
		t.Fatalf("err = %v, want the bytes that stay reported", err)
	}
}

func TestSessionFilesFindsPackagesInstalledAfterMeasuring(t *testing.T) {
	lab := filesLab(t)
	svc := lab.service()
	measured(t, svc)
	later := filepath.Join(lab.dataDir, "worktrees", "proj", "s-2")
	mkfile(t, filepath.Join(later, "node_modules", "x"), "x")
	lab.spaces = append(lab.spaces, WorkspaceInfo{Path: later, Session: "s-2"})
	if files := measured(t, svc); len(files) != 2 {
		t.Fatalf("listed %+v, want the new session too", files)
	}
	if err := deleteFiles(svc, "s-1"); err != nil {
		t.Fatal(err)
	}
	mkfile(t, filepath.Join(lab.worktree, "node_modules", "again"), "x")
	if files := measured(t, svc); len(files) != 2 {
		t.Fatalf("listed %+v, want the packages installed again", files)
	}
}

func TestSweepDirtyWorktree(t *testing.T) {
	for _, name := range []string{"archived", "open"} {
		t.Run(name, func(t *testing.T) {
			lab := filesLab(t)
			holdsWork = realHoldsWork
			ws := &lab.spaces[0]
			ws.LastActive = storageNow.Add(-22 * 24 * time.Hour)
			ws.Ended = name == "archived"
			ws.EndedAt = storageNow.Add(-4 * 24 * time.Hour)
			runGit(t, lab.worktree, "init", "-q")
			mkfile(t, filepath.Join(lab.worktree, ".gitignore"), "node_modules/\nPods/\n**/ios/build/\n")
			edited := lab.app("ios", "Podfile")
			tracked := lab.app("node_modules", "patched", "index.js")
			mkfile(t, tracked, "mine")
			runGit(t, lab.worktree, "add", "-f", edited, tracked)
			mkfile(t, edited, "unsaved")
			svc := lab.service()
			if err := os.Remove(markerPath(lab.dataDir)); err != nil {
				t.Fatal(err)
			}
			swept := svc.sweepStorage(t.Context())
			if swept.SessionFiles <= 0 || exists(filepath.Join(lab.worktree, "node_modules")) || exists(lab.app("ios", "build")) {
				t.Fatalf("missed ignored output: %+v", swept)
			}
			for path, want := range map[string]string{edited: "unsaved", tracked: "mine", lab.app("android", "build", "tmp.bin"): "tmp"} {
				if got, err := os.ReadFile(path); err != nil || string(got) != want {
					t.Errorf("%s = %q, %v", path, got, err)
				}
			}
			if next := svc.sweepStorage(t.Context()); len(next.Removed) != 0 || next.SessionFiles != 0 {
				t.Fatalf("second sweep: %+v", next)
			}
		})
	}
}

func TestSweepWaitsFromFirstObservationOfUndatedArchive(t *testing.T) {
	lab := filesLab(t)
	lab.spaces[0].Ended = true
	lab.spaces[0].LastActive = storageNow.Add(-1000 * time.Hour)
	for _, hours := range []int{0, 71, 72} {
		svc := lab.service()
		svc.cfg.Now = func() time.Time { return storageNow.Add(time.Duration(hours) * time.Hour) }
		svc.sweepStorage(t.Context())
		if exists(lab.app("node_modules")) != (hours < 72) {
			t.Fatalf("wrong grace at hour %d", hours)
		}
	}
}

func TestSweepProtectsOverlappingActiveSession(t *testing.T) {
	for _, rel := range []string{".", "..", "packages/mobile"} {
		t.Run(rel, func(t *testing.T) {
			lab := filesLab(t)
			lab.spaces[0].Ended = true
			lab.spaces[0].EndedAt = storageNow.Add(-100 * time.Hour)
			lab.spaces[0].LastActive = storageNow.Add(-100 * time.Hour)
			lab.spaces = append(lab.spaces, WorkspaceInfo{Session: "other", Path: filepath.Join(lab.worktree, rel), LastActive: storageNow.Add(-20 * 24 * time.Hour)})
			if swept := lab.service().sweepStorage(t.Context()); !exists(lab.app("node_modules")) || !exists(filepath.Join(lab.worktree, "node_modules")) {
				t.Fatalf("cleaned shared work: %+v", swept)
			}
		})
	}
}

func TestSweepRechecksActivityBeforeMoving(t *testing.T) {
	for _, name := range []string{"restore", "new activity", "restore in progress", "process", "activity during ps"} {
		t.Run(name, func(t *testing.T) {
			lab := filesLab(t)
			ws := &lab.spaces[0]
			ws.LastActive = storageNow.Add(-22 * 24 * time.Hour)
			ws.Ended = name == "restore" || name == "restore in progress"
			ws.EndedAt = storageNow.Add(-100 * time.Hour)
			svc := lab.service()
			holdsWork = func(context.Context, string, string) bool {
				switch name {
				case "restore":
					ws.Ended = false
				case "new activity":
					ws.LastActive = storageNow
				case "activity during ps":
					runningCommands = func(context.Context) (string, error) {
						ws.LastActive = storageNow
						return "", nil
					}
				case "restore in progress":
					svc.cfg.Mutating = func(domain.SessionID) bool { return true }
				case "process":
					running(t, "node "+lab.app("node_modules", "vite"), nil)
				}
				return false
			}
			if swept := svc.sweepStorage(t.Context()); len(swept.Removed) != 0 || !exists(lab.app("node_modules")) {
				t.Fatalf("swept during %s: %+v", name, swept)
			}
		})
	}
}

func TestSweepProtectsRelativePackageProcess(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("requires process working directory lookup")
	}
	t.Run("relative argument", func(t *testing.T) { checkPackageProcess(t, ".", "node_modules/probe.sh") })
	t.Run("package cwd", func(t *testing.T) { checkPackageProcess(t, "node_modules/lib", "probe.sh") })
}

func checkPackageProcess(t *testing.T, dir, script string) {
	lab := newStorageLab(t)
	control := lab.worktree + "0"
	lab.spaces = append(lab.spaces, WorkspaceInfo{Session: "s-10", Path: control, LastActive: lab.spaces[0].LastActive})
	controlPackages := filepath.Join(control, "node_modules")
	mkfile(t, filepath.Join(controlPackages, "pkg", "index.js"), "x")
	workdir := filepath.Join(lab.worktree, dir)
	mkfile(t, filepath.Join(workdir, script), "read -r line\n")
	svc := lab.service()
	cmd := exec.CommandContext(t.Context(), "sh", script)
	cmd.Dir = workdir
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	swept := svc.sweepStorage(t.Context())
	_ = input.Close()
	_ = cmd.Wait()
	if exists(controlPackages) {
		t.Fatal("same sweep did not clean the idle control worktree")
	}
	if !exists(filepath.Join(workdir, script)) {
		t.Fatalf("removed packages in use: %v", swept.Removed)
	}
	// Simulate ps capturing the relative command just before it exited.
	running(t, strconv.Itoa(cmd.Process.Pid)+" sh node_modules/probe.sh\n123 node "+control+"/node_modules/vite", nil)
	if next := svc.sweepStorage(t.Context()); len(next.Removed) == 0 {
		t.Fatal("a process in a sibling worktree blocked cleanup after the local process exited")
	}
}

func TestSweepRechecksFilesAfterInspection(t *testing.T) {
	for _, name := range []string{"tracked edit", "deep write"} {
		t.Run(name, func(t *testing.T) {
			lab := filesLab(t)
			holdsWork = realHoldsWork
			lab.spaces[0].LastActive = storageNow.Add(-22 * 24 * time.Hour)
			runGit(t, lab.worktree, "init", "-q")
			mkfile(t, filepath.Join(lab.worktree, ".gitignore"), "/node_modules/\n")
			file := filepath.Join(lab.worktree, "node_modules", "lib", "index.js")
			mkfile(t, file, "installed")
			svc := lab.service()
			reads := 0
			svc.cfg.Workspaces = func(context.Context) ([]WorkspaceInfo, error) {
				reads++
				if reads == 2 { // Final session check before the move.
					if name == "tracked edit" {
						runGit(t, lab.worktree, "add", "-f", file)
					}
					mkfile(t, file, "changed")
					stamp := storageNow
					if name == "tracked edit" {
						stamp = stamp.Add(-100 * time.Hour) // Only Git can catch this.
					}
					if err := os.Chtimes(file, stamp, stamp); err != nil {
						t.Fatal(err)
					}
				}
				return lab.spaces, nil
			}
			svc.sweepStorage(t.Context())
			if got, err := os.ReadFile(file); err != nil || string(got) != "changed" {
				t.Fatalf("changed file = %q, %v", got, err)
			}
		})
	}
}
