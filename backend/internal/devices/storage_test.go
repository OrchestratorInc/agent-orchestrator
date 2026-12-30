package devices

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
	"time"
)

var storageNow = time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)

// realHoldsWork is the git check itself, before a lab replaces it.
var realHoldsWork = holdsWork

type storageLab struct {
	t        *testing.T
	dataDir  string
	derived  string
	worktree string // a session's worktree inside AO's worktrees
	spaces   []WorkspaceInfo
	plists   map[string]string // DerivedData folder name -> WorkspacePath
}

// newStorageLab lays out a data dir with device support on, one session
// worktree holding an Expo app's android and ios projects, and a DerivedData
// folder. git is faked to ignore every build output; plist reads come from lab.plists.
func newStorageLab(t *testing.T) *storageLab {
	t.Helper()
	root := t.TempDir()
	lab := &storageLab{
		t:        t,
		dataDir:  filepath.Join(root, "ao"),
		derived:  filepath.Join(root, "DerivedData"),
		worktree: filepath.Join(root, "ao", "worktrees", "proj", "s-1"),
		plists:   map[string]string{},
	}
	mkfile(t, markerPath(lab.dataDir), "")
	mkdir(t, lab.derived)
	app := filepath.Join(lab.worktree, "packages", "mobile")
	mkfile(t, filepath.Join(app, "android", "settings.gradle"), "")
	mkfile(t, filepath.Join(app, "android", "app", "src", "main", "AndroidManifest.xml"), "<manifest/>")
	mkfile(t, filepath.Join(app, "android", "app", "build", "outputs", "app.apk"), "apk-bytes")
	mkfile(t, filepath.Join(app, "android", "app", ".cxx", "obj.o"), "obj")
	mkfile(t, filepath.Join(app, "android", "build", "tmp.bin"), "tmp")
	mkfile(t, filepath.Join(app, "ios", "Podfile"), "")
	mkfile(t, filepath.Join(app, "ios", "build", "App.app", "App"), "binary")
	// A dependency's own android build folder belongs to node_modules.
	mkfile(t, filepath.Join(app, "node_modules", "lib", "android", "settings.gradle"), "")
	mkfile(t, filepath.Join(app, "node_modules", "lib", "android", "build", "x"), "x")
	mkfile(t, filepath.Join(lab.worktree, "node_modules", "lib", "android", "settings.gradle"), "")
	mkfile(t, filepath.Join(lab.worktree, "node_modules", "lib", "android", "build", "x"), "x")

	prevHolds, prevRead := holdsWork, readWorkspacePath
	holdsWork = func(context.Context, string, string) bool { return false }
	readWorkspacePath = func(_ context.Context, plist string) (string, error) {
		if path, ok := lab.plists[filepath.Base(filepath.Dir(plist))]; ok {
			return path, nil
		}
		return "", os.ErrNotExist
	}
	t.Cleanup(func() { holdsWork, readWorkspacePath = prevHolds, prevRead })
	return lab
}

// service is a sweeper over the lab as laid out so far, every file in it
// last written long before storageNow.
func (lab *storageLab) service() *Service {
	lab.age(filepath.Dir(lab.dataDir), storageNow.Add(-100*time.Hour))
	return &Service{
		cfg: Config{
			DataDir:        lab.dataDir,
			DerivedDataDir: lab.derived,
			Workspaces:     func(context.Context) ([]WorkspaceInfo, error) { return lab.spaces, nil },
			Now:            func() time.Time { return storageNow },
		},
		log: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
}

// age sets everything under root as last written at t.
func (lab *storageLab) age(root string, t time.Time) {
	lab.t.Helper()
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.Type()&fs.ModeSymlink != 0 {
			return err
		}
		return os.Chtimes(path, t, t)
	})
	if err != nil {
		lab.t.Fatal(err)
	}
}

func (lab *storageLab) app(parts ...string) string {
	return filepath.Join(append([]string{lab.worktree, "packages", "mobile"}, parts...)...)
}

func (lab *storageLab) derivedFor(name, workspace string) string {
	dir := filepath.Join(lab.derived, name)
	mkfile(lab.t, filepath.Join(dir, "info.plist"), "")
	mkfile(lab.t, filepath.Join(dir, "Build", "Products", "App.app", "App"), "derived-bytes")
	lab.plists[name] = workspace
	return dir
}

func TestTheSweepDeletesBuildOutputsOfASessionUntouchedForThreeDays(t *testing.T) {
	lab := newStorageLab(t)
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-73 * time.Hour)}}
	swept := lab.service().sweepStorage(context.Background())
	for _, gone := range []string{lab.app("android", "app", "build"), lab.app("android", "app", ".cxx"), lab.app("android", "build"), lab.app("ios", "build")} {
		if exists(gone) {
			t.Errorf("%s still there", gone)
		}
		if !slices.Contains(swept.Removed, gone) {
			t.Errorf("sweep did not report %s: %v", gone, swept.Removed)
		}
	}
	if want := int64(len("apk-bytes") + len("obj") + len("tmp") + len("binary")); swept.BuildOutputs != want {
		t.Errorf("freed %d bytes of build outputs, want %d", swept.BuildOutputs, want)
	}
	for _, kept := range []string{lab.app("android", "app", "src", "main", "AndroidManifest.xml"), lab.app("ios", "Podfile"), lab.app("node_modules", "lib", "android", "build", "x"), filepath.Join(lab.worktree, "node_modules", "lib", "android", "build", "x")} {
		if !exists(kept) {
			t.Errorf("deleted %s, which is not a build output of the app", kept)
		}
	}
}

func TestTheSweepLeavesSessionsThatMayStillBuild(t *testing.T) {
	cases := map[string]WorkspaceInfo{
		"active an hour ago":        {LastActive: storageNow.Add(-time.Hour)},
		"untouched but working now": {LastActive: storageNow.Add(-100 * time.Hour), Busy: true},
		"last activity unknown":     {},
		"just short of three days":  {LastActive: storageNow.Add(-71 * time.Hour)},
	}
	for name, ws := range cases {
		t.Run(name, func(t *testing.T) {
			lab := newStorageLab(t)
			ws.Path = lab.worktree
			lab.spaces = []WorkspaceInfo{ws}
			if swept := lab.service().sweepStorage(context.Background()); len(swept.Removed) != 0 {
				t.Fatalf("deleted %v", swept.Removed)
			}
			if !exists(lab.app("android", "app", "build", "outputs", "app.apk")) {
				t.Fatal("deleted the build of a session that may still build")
			}
		})
	}
}

func TestTheSweepNeverTouchesAProjectOutsideAOsWorktrees(t *testing.T) {
	lab := newStorageLab(t)
	own := filepath.Join(t.TempDir(), "my-app")
	mkfile(t, filepath.Join(own, "android", "settings.gradle"), "")
	mkfile(t, filepath.Join(own, "android", "app", "build", "app.apk"), "apk")
	lab.spaces = []WorkspaceInfo{{Path: own, LastActive: storageNow.Add(-1000 * time.Hour)}}
	lab.service().sweepStorage(context.Background())
	if !exists(filepath.Join(own, "android", "app", "build", "app.apk")) {
		t.Fatal("deleted a build in the user's own project")
	}
}

func TestTheSweepWaitsWhileDeviceSupportIsOff(t *testing.T) {
	lab := newStorageLab(t)
	if err := os.Remove(markerPath(lab.dataDir)); err != nil {
		t.Fatal(err)
	}
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	leftovers := []string{filepath.Join(lab.dataDir, "devices", "swept"), filepath.Join(lab.dataDir, "worktrees", ".swept")}
	for _, dir := range leftovers {
		mkfile(t, filepath.Join(dir, "folder-1", "x", "lib.js"), "x")
	}
	if swept := lab.service().sweepStorage(context.Background()); len(swept.Removed) != 0 {
		t.Fatalf("swept with device support off: %v", swept.Removed)
	}
	for _, dir := range leftovers {
		if exists(dir) {
			t.Errorf("left what an unfinished delete moved to %s", dir)
		}
	}
}

func TestTheSweepDoesNotFollowASymlinkedBuildFolder(t *testing.T) {
	lab := newStorageLab(t)
	elsewhere := filepath.Join(t.TempDir(), "keep")
	mkfile(t, filepath.Join(elsewhere, "precious"), "data")
	link := lab.app("android", "app", "build")
	if err := os.RemoveAll(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, link); err != nil {
		t.Fatal(err)
	}
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	lab.service().sweepStorage(context.Background())
	if !exists(filepath.Join(elsewhere, "precious")) {
		t.Fatal("deleted what a symlinked build folder points at")
	}
	if !exists(link) {
		t.Fatal("removed the symlink itself")
	}
}

func TestTheSweepDoesNotFollowASymlinkedParentOutOfTheWorktree(t *testing.T) {
	lab := newStorageLab(t)
	elsewhere := filepath.Join(t.TempDir(), "shared-app")
	mkfile(t, filepath.Join(elsewhere, "build", "precious"), "data")
	app := lab.app("android", "app")
	if err := os.RemoveAll(app); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, app); err != nil {
		t.Fatal(err)
	}
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	lab.service().sweepStorage(context.Background())
	if !exists(filepath.Join(elsewhere, "build", "precious")) {
		t.Fatal("deleted a build folder outside the worktree through a symlinked parent")
	}
}

func TestTheSweepDeletesOnlyBuildFoldersGitIgnores(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	lab := newStorageLab(t)
	holdsWork = realHoldsWork
	// Ignored: the .cxx folders and android/app/build's outputs. A note written
	// there by hand is not, and neither is android/build.
	mkfile(t, filepath.Join(lab.worktree, ".gitignore"), ".cxx/\npackages/mobile/android/app/build/outputs/\n")
	mkfile(t, lab.app("android", "app", "build", "NOTES.md"), "not committed yet")
	runGit(t, lab.worktree, "init", "-q")
	runGit(t, lab.worktree, "add", "-f", filepath.Join("packages", "mobile", "ios", "build"))
	runGit(t, lab.worktree, "-c", "user.email=lab@example.com", "-c", "user.name=lab", "commit", "-q", "-m", "build")
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	lab.service().sweepStorage(context.Background())
	if !exists(lab.app("ios", "build", "App.app", "App")) {
		t.Error("deleted a build folder git tracks")
	}
	if !exists(lab.app("android", "app", "build", "NOTES.md")) || !exists(lab.app("android", "app", "build", "outputs", "app.apk")) {
		t.Error("deleted a build folder holding a file nobody committed or ignored")
	}
	if !exists(lab.app("android", "build", "tmp.bin")) {
		t.Error("deleted a build folder git does not ignore")
	}
	if exists(lab.app("android", "app", ".cxx")) {
		t.Error("kept an ignored build folder")
	}
}

// Someone building by hand in a quiet session's worktree, or a build running
// as the sweep passes, writes to the folder: it is kept.
func TestTheSweepKeepsFoldersWrittenLately(t *testing.T) {
	lab := newStorageLab(t)
	removed := lab.derivedFor("Removed-aaa", filepath.Join(lab.dataDir, "worktrees", "proj", "s-gone", "ios", "App.xcworkspace"))
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	svc := lab.service()
	lately := storageNow.Add(-time.Hour)
	apk := lab.app("android", "app", "build", "outputs", "app.apk")
	plist := filepath.Join(removed, "Build", "Products", "App.app", "App")
	for _, path := range []string{apk, plist} {
		if err := os.Chtimes(path, lately, lately); err != nil {
			t.Fatal(err)
		}
	}
	svc.sweepStorage(context.Background())
	if !exists(apk) {
		t.Error("deleted a build folder written an hour ago")
	}
	if !exists(plist) {
		t.Error("deleted DerivedData written an hour ago")
	}
	if exists(lab.app("ios", "build")) {
		t.Error("kept a build folder untouched for days")
	}
}

// A folder the sweep cannot read through may hide a recent write: kept.
func TestTheSweepKeepsFoldersItCannotReadThrough(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads every folder")
	}
	lab := newStorageLab(t)
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	svc := lab.service()
	locked := lab.app("android", "app", "build", "outputs")
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o755) })
	svc.sweepStorage(context.Background())
	if !exists(locked) {
		t.Error("deleted a build folder holding a folder it could not read")
	}
	if exists(lab.app("ios", "build")) {
		t.Error("kept a readable build folder untouched for days")
	}
}

func TestTheSweepDeletesDerivedDataOfAOWorktreesOnly(t *testing.T) {
	lab := newStorageLab(t)
	removed := lab.derivedFor("Removed-aaa", filepath.Join(lab.dataDir, "worktrees", "proj", "s-gone", "ios", "App.xcworkspace"))
	live := lab.derivedFor("Live-bbb", lab.app("ios", "App.xcworkspace"))
	mkdir(t, lab.app("ios", "App.xcworkspace"))
	own := lab.derivedFor("Own-ccc", filepath.Join(t.TempDir(), "gone", "Own.xcworkspace"))
	unreadable := filepath.Join(lab.derived, "Unreadable-ddd")
	mkfile(t, filepath.Join(unreadable, "info.plist"), "")
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-time.Hour)}}

	swept := lab.service().sweepStorage(context.Background())
	if exists(removed) {
		t.Error("kept DerivedData of a removed AO worktree")
	}
	if swept.DerivedData != int64(len("derived-bytes")) {
		t.Errorf("freed %d bytes of DerivedData, want %d", swept.DerivedData, len("derived-bytes"))
	}
	for name, dir := range map[string]string{"a live session's": live, "the user's own project's": own, "an unreadable": unreadable} {
		if !exists(dir) {
			t.Errorf("deleted %s DerivedData", name)
		}
	}
}

func TestTheSweepDeletesDerivedDataOfAStaleSession(t *testing.T) {
	lab := newStorageLab(t)
	mkdir(t, lab.app("ios", "App.xcworkspace"))
	stale := lab.derivedFor("Stale-eee", lab.app("ios", "App.xcworkspace"))
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	lab.service().sweepStorage(context.Background())
	if exists(stale) {
		t.Fatal("kept DerivedData of a session untouched for three days")
	}
}

func TestTheSweepRunsAfterItsDelayAndStopsWithTheService(t *testing.T) {
	lab := newStorageLab(t)
	prevDelay, prevEvery := sweepDelay, sweepEvery
	sweepDelay, sweepEvery = time.Millisecond, time.Hour
	t.Cleanup(func() { sweepDelay, sweepEvery = prevDelay, prevEvery })
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	svc := lab.service()
	ctx, cancel := context.WithCancel(context.Background())
	svc.background.Add(1)
	go svc.sweepStorageLoop(ctx)
	deadline := time.Now().Add(5 * time.Second)
	for exists(lab.app("android", "app", "build")) {
		if time.Now().After(deadline) {
			cancel()
			t.Fatal("the first sweep never ran")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	svc.background.Wait()
}

func TestPlutilReadsAWorkspacePath(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("plutil is macOS only")
	}
	plist := filepath.Join(t.TempDir(), "info.plist")
	mkfile(t, plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>LastAccessedDate</key><date>2026-12-01T10:00:00Z</date>
<key>WorkspacePath</key><string>/Users/demo/.ao/data/worktrees/proj/s-1/ios/App.xcworkspace</string>
</dict></plist>`)
	got, err := readWorkspacePath(context.Background(), plist)
	if err != nil {
		t.Fatal(err)
	}
	if want := "/Users/demo/.ao/data/worktrees/proj/s-1/ios/App.xcworkspace"; got != want {
		t.Fatalf("read %q, want %q", got, want)
	}
}

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	// A commit starts maintenance in the background, whose lock file comes and
	// goes while a test walks the folder.
	if out, err := exec.Command("git", append([]string{"-C", dir, "-c", "maintenance.auto=false"}, args...)...).CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func mkdir(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
}

func mkfile(t *testing.T, path, content string) {
	t.Helper()
	mkdir(t, filepath.Dir(path))
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// A submodule's (or nested repository's) build folder may hold files that
// repository tracks, which the worktree's git does not list: kept.
func TestTheSweepLeavesBuildFoldersInsideASubmodule(t *testing.T) {
	lab := newStorageLab(t)
	mkfile(t, lab.app(".git"), "gitdir: ../../.git/modules/mobile\n")
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	lab.service().sweepStorage(context.Background())
	for _, kept := range []string{lab.app("android", "app", "build"), lab.app("ios", "build")} {
		if !exists(kept) {
			t.Errorf("deleted %s inside a submodule", kept)
		}
	}
}

// A symlinked parent that points elsewhere in the same worktree would let git
// check the alias, not the real folder, whose files it may track: kept.
func TestTheSweepDoesNotFollowASymlinkedParentInsideTheWorktree(t *testing.T) {
	lab := newStorageLab(t)
	native := filepath.Join(lab.worktree, "native-app")
	mkfile(t, filepath.Join(native, "build", "precious"), "data")
	app := lab.app("android", "app")
	if err := os.RemoveAll(app); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(native, app); err != nil {
		t.Fatal(err)
	}
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	lab.service().sweepStorage(context.Background())
	if !exists(filepath.Join(native, "build", "precious")) {
		t.Fatal("deleted a folder through a symlinked parent inside the worktree")
	}
	if exists(lab.app("ios", "build")) {
		t.Fatal("kept a real build folder")
	}
}

// A session still in use keeps its DerivedData even when its workspace file
// is gone (renamed), and so does a worktree that still exists for a session
// the sweep was not told about.
func TestTheSweepKeepsDerivedDataWhoseWorktreeStillExists(t *testing.T) {
	lab := newStorageLab(t)
	renamed := lab.derivedFor("Renamed-fff", lab.app("ios", "Old.xcworkspace"))
	other := filepath.Join(lab.dataDir, "worktrees", "proj", "s-2")
	mkfile(t, filepath.Join(other, ".git"), "gitdir: x\n")
	unlisted := lab.derivedFor("Unlisted-ggg", filepath.Join(other, "ios", "Gone.xcworkspace"))
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-time.Hour)}}
	lab.service().sweepStorage(context.Background())
	if !exists(renamed) {
		t.Error("deleted DerivedData of a session in use whose workspace file moved")
	}
	if !exists(unlisted) {
		t.Error("deleted DerivedData of a worktree that still exists")
	}
}

// A data dir reached through a symlink records worktrees one way while Xcode
// records the resolved path: the stale session still matches its DerivedData.
func TestTheSweepMatchesStaleWorktreesThroughASymlinkedDataDir(t *testing.T) {
	lab := newStorageLab(t)
	link := filepath.Join(filepath.Dir(lab.dataDir), "ao-link")
	if err := os.Symlink(lab.dataDir, link); err != nil {
		t.Fatal(err)
	}
	resolvedIOS, err := filepath.EvalSymlinks(lab.app("ios"))
	if err != nil {
		t.Fatal(err)
	}
	mkdir(t, lab.app("ios", "App.xcworkspace"))
	// A real worktree: still there, so only matching it as stale deletes.
	mkfile(t, filepath.Join(lab.worktree, ".git"), "gitdir: x\n")
	stale := lab.derivedFor("Stale-hhh", filepath.Join(resolvedIOS, "App.xcworkspace"))
	linked, err := filepath.Rel(lab.dataDir, lab.worktree)
	if err != nil {
		t.Fatal(err)
	}
	lab.spaces = []WorkspaceInfo{{Path: filepath.Join(link, linked), LastActive: storageNow.Add(-100 * time.Hour)}}
	svc := lab.service()
	svc.cfg.DataDir = link
	svc.sweepStorage(context.Background())
	if exists(stale) {
		t.Fatal("kept DerivedData of a stale session recorded through a symlinked data dir")
	}
}

// The same for a session in use: recorded through the link, its DerivedData
// (whose workspace file moved) is still recognised as its own and kept.
func TestTheSweepMatchesLiveWorktreesThroughASymlinkedDataDir(t *testing.T) {
	lab := newStorageLab(t)
	link := filepath.Join(filepath.Dir(lab.dataDir), "ao-link")
	if err := os.Symlink(lab.dataDir, link); err != nil {
		t.Fatal(err)
	}
	resolvedIOS, err := filepath.EvalSymlinks(lab.app("ios"))
	if err != nil {
		t.Fatal(err)
	}
	renamed := lab.derivedFor("Renamed-iii", filepath.Join(resolvedIOS, "Old.xcworkspace"))
	linked, err := filepath.Rel(lab.dataDir, lab.worktree)
	if err != nil {
		t.Fatal(err)
	}
	lab.spaces = []WorkspaceInfo{{Path: filepath.Join(link, linked), LastActive: storageNow.Add(-time.Hour)}}
	svc := lab.service()
	svc.cfg.DataDir = link
	svc.sweepStorage(context.Background())
	if !exists(renamed) {
		t.Fatal("deleted DerivedData of a session in use recorded through a symlinked data dir")
	}
}

// A session that comes back to work while the sweep is busy elsewhere keeps
// its build folders: the sweep asks again right before each deletion.
func TestTheSweepKeepsFoldersOfASessionThatResumesMidSweep(t *testing.T) {
	lab := newStorageLab(t)
	mkdir(t, lab.app("ios", "App.xcworkspace"))
	derived := lab.derivedFor("Resumed-fff", lab.app("ios", "App.xcworkspace"))
	svc := lab.service()
	calls := 0
	svc.cfg.Workspaces = func(context.Context) ([]WorkspaceInfo, error) {
		calls++
		ws := WorkspaceInfo{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}
		if calls > 1 {
			ws.Busy = true
		}
		return []WorkspaceInfo{ws}, nil
	}
	if swept := svc.sweepStorage(context.Background()); len(swept.Removed) != 0 {
		t.Fatalf("deleted %v from a session that resumed", swept.Removed)
	}
	for _, kept := range []string{lab.app("android", "app", "build"), lab.app("ios", "build"), derived} {
		if !exists(kept) {
			t.Errorf("deleted %s", kept)
		}
	}
	if calls < 2 {
		t.Fatalf("listed the sessions %d times, want a fresh look before deleting", calls)
	}
}

// A session that stays idle all through the sweep is swept as before, and
// nothing deleted is left behind in the folder it was moved to.
func TestTheSweepMovesFoldersAsideAndEmptiesThem(t *testing.T) {
	lab := newStorageLab(t)
	mkdir(t, lab.app("ios", "App.xcworkspace"))
	derived := lab.derivedFor("Idle-ggg", lab.app("ios", "App.xcworkspace"))
	leftover := filepath.Join(lab.dataDir, "devices", "swept", "folder-old", "x", "obj.o")
	mkfile(t, leftover, "left by a failed delete")
	var moved []string
	prev := renameDir
	renameDir = func(from, to string) error {
		moved = append(moved, from)
		return os.Rename(from, to)
	}
	t.Cleanup(func() { renameDir = prev })
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	swept := lab.service().sweepStorage(context.Background())
	if exists(lab.app("android", "app", "build")) || exists(derived) {
		t.Fatalf("kept folders of a session idle all through the sweep: %v", swept.Removed)
	}
	if !slices.Equal(moved, swept.Removed) {
		t.Fatalf("moved %v aside, deleted %v: want every folder moved before it is deleted", moved, swept.Removed)
	}
	if entries, _ := os.ReadDir(filepath.Join(lab.dataDir, "devices", "swept")); len(entries) != 0 {
		t.Fatalf("left %d folders in the swept folder", len(entries))
	}
}

// A folder that cannot be moved (another volume) is deleted where it is.
func TestTheSweepDeletesInPlaceWhenAFolderCannotBeMoved(t *testing.T) {
	lab := newStorageLab(t)
	prev := renameDir
	renameDir = func(string, string) error { return &os.LinkError{Op: "rename", Err: errCrossDevice} }
	t.Cleanup(func() { renameDir = prev })
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	swept := lab.service().sweepStorage(context.Background())
	if exists(lab.app("android", "app", "build")) || swept.BuildOutputs == 0 {
		t.Fatalf("kept a build folder it could not move: %+v", swept)
	}
	if entries, _ := os.ReadDir(filepath.Join(lab.dataDir, "devices", "swept")); len(entries) != 0 {
		t.Fatalf("left %d empty folders in the swept folder", len(entries))
	}
}

var errCrossDevice = errors.New("cross-device link")

// A folder moved aside but not fully deleted is out of the build's way all
// the same; the next sweep finishes deleting it.
func TestTheSweepFinishesAFailedDeleteOnTheNextRun(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root deletes from read-only folders")
	}
	lab := newStorageLab(t)
	locked := lab.app("android", "app", "build", "locked")
	mkfile(t, filepath.Join(locked, "f"), "f")
	if err := os.Chmod(locked, 0o500); err != nil {
		t.Fatal(err)
	}
	swept := filepath.Join(lab.dataDir, "devices", "swept")
	t.Cleanup(func() {
		_ = filepath.WalkDir(swept, func(path string, d os.DirEntry, err error) error {
			if err == nil && d.IsDir() {
				_ = os.Chmod(path, 0o700)
			}
			return nil
		})
	})
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	first := lab.service().sweepStorage(context.Background())
	if exists(lab.app("android", "app", "build")) || !slices.Contains(first.Removed, lab.app("android", "app", "build")) {
		t.Fatalf("build folder not moved out of the worktree: %v", first.Removed)
	}
	if entries, _ := os.ReadDir(swept); len(entries) != 1 {
		t.Fatalf("swept folder holds %d entries, want the one that failed to delete", len(entries))
	}
	_ = filepath.WalkDir(swept, func(path string, d os.DirEntry, err error) error {
		if err == nil && d.IsDir() {
			_ = os.Chmod(path, 0o700)
		}
		return nil
	})
	lab.service().sweepStorage(context.Background())
	if exists(swept) {
		t.Fatal("next sweep left the folder that failed to delete")
	}
}

// An ended session and the live one that replaced it can share a worktree:
// the live one keeps its build outputs.
func TestTheSweepKeepsBuildOutputsOfAWorktreeAnotherSessionStillUses(t *testing.T) {
	lab := newStorageLab(t)
	lab.spaces = []WorkspaceInfo{
		{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)},
		{Path: lab.worktree + string(filepath.Separator), LastActive: storageNow.Add(-100 * time.Hour), Busy: true},
	}
	if swept := lab.service().sweepStorage(context.Background()); len(swept.Removed) != 0 {
		t.Fatalf("deleted %v from a worktree a busy session uses", swept.Removed)
	}
}

// Xcode records the worktree itself as the workspace of a Swift package; a
// worktree no session lists but that is still there keeps its DerivedData.
func TestTheSweepKeepsDerivedDataRecordedForAWorktreeRoot(t *testing.T) {
	lab := newStorageLab(t)
	other := filepath.Join(lab.dataDir, "worktrees", "proj", "s-2")
	mkfile(t, filepath.Join(other, ".git"), "gitdir: x\n")
	pkg := lab.derivedFor("Package-hhh", other)
	lab.service().sweepStorage(context.Background())
	if !exists(pkg) {
		t.Fatal("deleted DerivedData of a worktree that still exists")
	}
}

// A build folder that is itself a repository is not a build output: its
// files and history are not the outer worktree's to delete.
func TestTheSweepLeavesABuildFolderThatIsARepository(t *testing.T) {
	lab := newStorageLab(t)
	mkdir(t, lab.app("android", "app", "build", ".git"))
	mkdir(t, lab.app("android", "build", "deps", "fork", ".git"))
	mkdir(t, lab.app("ios", "build", "SourcePackages", "checkouts", "swift-lib", ".git"))
	lab.spaces = []WorkspaceInfo{{Path: lab.worktree, LastActive: storageNow.Add(-100 * time.Hour)}}
	swept := lab.service().sweepStorage(context.Background())
	if !exists(lab.app("android", "app", "build", ".git")) || !exists(lab.app("android", "build", "deps", "fork", ".git")) {
		t.Fatal("deleted a nested repository")
	}
	if exists(lab.app("ios", "build")) {
		t.Fatalf("kept an ordinary build folder: %v", swept.Removed)
	}
}
