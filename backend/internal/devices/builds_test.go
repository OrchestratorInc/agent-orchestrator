package devices

import (
	"archive/zip"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	printA = "f479f549630000000000000000000000000000aa"
	printB = "3567f356d30000000000000000000000000000bb"
)

type abiProvider struct {
	*fakeProvider
	abis       []string
	installErr error
	onInstall  func(path string)
}

func (p *abiProvider) ABIs(context.Context, ports.DeviceInfo) ([]string, error) { return p.abis, nil }

func (p *abiProvider) Install(ctx context.Context, d ports.DeviceInfo, path string) error {
	if _, err := os.Stat(path); err != nil {
		return err
	}
	if p.onInstall != nil {
		p.onInstall(path)
	}
	if p.installErr != nil {
		return p.installErr
	}
	return p.fakeProvider.Install(ctx, d, path)
}

type buildLab struct {
	t        *testing.T
	svc      *Service
	p        *abiProvider
	root     string
	now      time.Time
	sessions map[domain.SessionID]SessionInfo
	projects []domain.ProjectID
	listErr  error
	total    int64
	free     int64
}

func newBuildLab(t *testing.T, platform ports.DevicePlatform) *buildLab {
	t.Helper()
	lab := &buildLab{t: t, root: t.TempDir(), now: time.Now().Add(-time.Hour), total: 1e12, free: 5e11, projects: []domain.ProjectID{"app", "other"}, sessions: map[domain.SessionID]SessionInfo{}}
	fleet := &fakeProvider{platforms: []ports.DevicePlatformAvailability{{Platform: platform, Available: true}}}
	for _, id := range []string{"A", "B", "C"} {
		fleet.devices = append(fleet.devices, ports.DeviceInfo{ID: id, Name: "Device " + id, Platform: platform, Booted: true})
	}
	lab.p = &abiProvider{fakeProvider: fleet, abis: []string{"arm64-v8a"}}
	lab.svc = newAvailable(Config{
		DataDir:        filepath.Join(lab.root, "data"),
		DerivedDataDir: filepath.Join(lab.root, "derived"),
		Provider:       lab.p,
		MemoryBudget:   10 * iosDeviceMemory,
		Now:            func() time.Time { return lab.now },
		DiskSpace:      func(string) (int64, int64, error) { return lab.free, lab.total, nil },
		CloneTree:      func(string, string) error { return errors.New("this disk cannot clone") },
		Projects:       func(context.Context) ([]domain.ProjectID, error) { return lab.projects, lab.listErr },
		Sessions: func(_ context.Context, id domain.SessionID) (SessionInfo, error) {
			info, ok := lab.sessions[id]
			if !ok {
				return SessionInfo{}, ports.ErrSessionNotFound
			}
			return info, nil
		},
	})
	t.Cleanup(func() { _ = lab.svc.Shutdown() })
	if _, err := lab.svc.Setup(context.Background()); err != nil {
		t.Fatal(err)
	}
	return lab
}

func (lab *buildLab) session(id domain.SessionID, project domain.ProjectID, platform ports.DevicePlatform) {
	lab.t.Helper()
	lab.sessions[id] = SessionInfo{WorkspacePath: filepath.Join(lab.root, "worktrees", string(id)), ProjectID: project}
	if _, err := lab.svc.Open(context.Background(), id, OpenRequest{Platform: platform}); err != nil {
		lab.t.Fatal(err)
	}
}

func (lab *buildLab) find(id domain.SessionID, native string) (Installed, error) {
	return lab.svc.Install(context.Background(), id, "", InstallRequest{Fingerprint: native, Toolchain: "27C47"})
}

func (lab *buildLab) wantNone(id domain.SessionID, native string) {
	lab.t.Helper()
	if _, err := lab.find(id, native); apiCode(err) != "NO_SAVED_BUILD" {
		lab.t.Fatalf("looking for a saved build = %v, want NO_SAVED_BUILD", err)
	}
}

func (lab *buildLab) app(id domain.SessionID, name, body string) string {
	path := filepath.Join(lab.root, "worktrees", string(id), "ios", "build", name)
	lab.write(filepath.Join(path, "App"), body)
	lab.write(filepath.Join(path, "Frameworks", "React.framework", "React"), "react")
	return path
}

func (lab *buildLab) write(path, body string) {
	lab.t.Helper()
	mkfile(lab.t, path, body)
	for dir := path; strings.HasPrefix(dir, lab.root) && dir != lab.root; dir = filepath.Dir(dir) {
		if err := os.Chtimes(dir, lab.now, lab.now); err != nil {
			lab.t.Fatal(err)
		}
	}
}

func (lab *buildLab) apk(id domain.SessionID, name string, entries ...string) string {
	lab.t.Helper()
	path := filepath.Join(lab.root, "worktrees", string(id), "android", "app", "build", "outputs", name)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		lab.t.Fatal(err)
	}
	f, err := os.Create(path)
	if err != nil {
		lab.t.Fatal(err)
	}
	w := zip.NewWriter(f)
	for _, entry := range append([]string{"AndroidManifest.xml"}, entries...) {
		if _, err := w.Create(entry); err != nil {
			lab.t.Fatal(err)
		}
	}
	if err := errors.Join(w.Close(), f.Close(), os.Chtimes(path, lab.now, lab.now)); err != nil {
		lab.t.Fatal(err)
	}
	return path
}

func (lab *buildLab) install(id domain.SessionID, path, native string) Installed {
	lab.t.Helper()
	out, err := lab.svc.Install(context.Background(), id, "", InstallRequest{Path: path, Fingerprint: native, Toolchain: "27C47"})
	if err != nil {
		lab.t.Fatal(err)
	}
	return out
}

func (lab *buildLab) share(id domain.SessionID, native, body string) {
	lab.t.Helper()
	_, _ = lab.find(id, native)
	lab.now = lab.now.Add(time.Minute)
	if out := lab.install(id, lab.app(id, "App.app", body), native); !out.Shared || out.NotShared != "" {
		lab.t.Fatalf("install = %+v, want it saved for other sessions", out)
	}
}

func (lab *buildLab) saved() []string {
	lab.t.Helper()
	var bodies []string
	files, _ := filepath.Glob(filepath.Join(lab.root, "data", "devices", "builds", "*", "App.app", "App"))
	for _, file := range files {
		if strings.Contains(file, savingPrefix) {
			continue
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			lab.t.Fatal(err)
		}
		bodies = append(bodies, string(raw))
	}
	slices.Sort(bodies)
	return bodies
}

func TestASessionInstallsTheBuildAnotherSessionMade(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformIOS)
	lab.session("s-1", "app", ports.DevicePlatformIOS)
	lab.wantNone("s-1", printA)
	lab.share("s-1", printA, "one")
	savedAt := lab.now
	if err := os.RemoveAll(lab.sessions["s-1"].WorkspacePath); err != nil {
		t.Fatal(err)
	}

	lab.now = lab.now.Add(48 * time.Hour)
	lab.session("s-2", "app", ports.DevicePlatformIOS)
	var body []byte
	lab.p.onInstall = func(path string) { body, _ = os.ReadFile(filepath.Join(path, "App")) }
	out, err := lab.find("s-2", printA)
	if err != nil {
		t.Fatal(err)
	}
	if !out.Reused || !out.SavedAt.Equal(savedAt) || out.Lease.SessionID != "s-2" || string(body) != "one" {
		t.Fatalf("install = %+v with app %q, want the build saved at %s", out, body, savedAt)
	}
}

func TestASavedBuildFitsOnlyTheSameNativeCode(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformIOS)
	lab.session("s-1", "app", ports.DevicePlatformIOS)
	lab.share("s-1", printA, "one")
	lab.session("s-2", "other", ports.DevicePlatformIOS)
	lab.wantNone("s-2", printA)
	lab.wantNone("s-1", printB)
	if _, err := lab.svc.Install(context.Background(), "s-1", "", InstallRequest{Fingerprint: printA, Toolchain: "26A1"}); apiCode(err) != "NO_SAVED_BUILD" {
		t.Fatalf("a build from another Xcode was offered: %v", err)
	}
	if _, err := lab.svc.Install(context.Background(), "s-1", "", InstallRequest{Fingerprint: "../../x"}); apiCode(err) != "FINGERPRINT_INVALID" {
		t.Fatalf("err = %v, want FINGERPRINT_INVALID", err)
	}
}

func TestAnAndroidBuildGoesOnlyOnAMatchingProcessor(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformAndroid)
	lab.session("s-1", "app", ports.DevicePlatformAndroid)
	lab.wantNone("s-1", printB)
	lab.now = lab.now.Add(time.Minute)
	if out := lab.install("s-1", lab.apk("s-1", "app-debug.apk", "lib/arm64-v8a/libapp.so"), printB); !out.Shared {
		t.Fatalf("install = %+v, want it saved", out)
	}
	lab.p.abis = []string{"x86_64"}
	lab.wantNone("s-1", printB)
	lab.p.abis = []string{"arm64-v8a", "armeabi-v7a"}
	if out, err := lab.find("s-1", printB); err != nil || !out.Reused {
		t.Fatalf("install = %+v, %v, want the saved build", out, err)
	}
}

func TestABuildThatIsNotSafeToShareStillInstalls(t *testing.T) {
	ios := func(change func(lab *buildLab, req *InstallRequest)) func(*testing.T) {
		return func(t *testing.T) {
			lab := newBuildLab(t, ports.DevicePlatformIOS)
			lab.session("s-1", "app", ports.DevicePlatformIOS)
			lab.wantNone("s-1", printA)
			lab.now = lab.now.Add(time.Minute)
			req := InstallRequest{Path: lab.app("s-1", "App.app", "one"), Fingerprint: printA, Toolchain: "27C47"}
			change(lab, &req)
			lab.wantInstalledOnly(req)
		}
	}
	t.Run("own JavaScript", ios(func(lab *buildLab, req *InstallRequest) { lab.write(filepath.Join(req.Path, "main.jsbundle"), "js") }))
	t.Run("native code changed", ios(func(_ *buildLab, req *InstallRequest) { req.Fingerprint = printB }))
	t.Run("another Xcode", ios(func(_ *buildLab, req *InstallRequest) { req.Toolchain = "26A1" }))
	t.Run("unknown Xcode", ios(func(_ *buildLab, req *InstallRequest) { req.Toolchain = "" }))
	t.Run("private", ios(func(_ *buildLab, req *InstallRequest) { req.Private = true }))
	t.Run("not Expo", ios(func(_ *buildLab, req *InstallRequest) { req.Fingerprint = "" }))
	t.Run("no lookup", ios(func(lab *buildLab, _ *InstallRequest) { lab.svc.lookups = nil }))
	t.Run("built before the lookup", ios(func(lab *buildLab, req *InstallRequest) {
		lab.svc.lookups = nil
		lab.now = lab.now.Add(time.Minute)
		lab.wantNone("s-1", printA)
	}))
	t.Run("from another folder", ios(func(lab *buildLab, req *InstallRequest) { req.Path = lab.app("s-9", "App.app", "one") }))
	t.Run("a link to another folder", ios(func(lab *buildLab, req *InstallRequest) {
		link := filepath.Join(filepath.Dir(req.Path), "Linked.app")
		if err := os.Symlink(lab.app("s-9", "App.app", "one"), link); err != nil {
			lab.t.Fatal(err)
		}
		req.Path = link
	}))
	t.Run("a test runner", ios(func(lab *buildLab, req *InstallRequest) {
		req.Path = lab.app("s-1", "AppUITests-Runner.app", "one")
	}))
	t.Run("disk nearly full", ios(func(lab *buildLab, _ *InstallRequest) { lab.free = lab.total / 1000 }))
	for name, apk := range map[string][]string{
		"Android with its own JavaScript": {"app-release.apk", "assets/index.android.bundle"},
		"an Android test app":             {"app-debug-androidTest.apk", "classes.dex"},
	} {
		t.Run(name, func(t *testing.T) {
			lab := newBuildLab(t, ports.DevicePlatformAndroid)
			lab.session("s-1", "app", ports.DevicePlatformAndroid)
			lab.wantNone("s-1", printA)
			lab.now = lab.now.Add(time.Minute)
			lab.wantInstalledOnly(InstallRequest{Path: lab.apk("s-1", apk[0], apk[1]), Fingerprint: printA, Toolchain: "27C47"})
		})
	}
}

func TestAnOldBuildIsNotSavedWhenTheInstallIsCancelled(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformIOS)
	lab.session("s-1", "app", ports.DevicePlatformIOS)
	path := lab.app("s-1", "App.app", "old")
	lab.now = lab.now.Add(time.Minute)
	lab.wantNone("s-1", printA)
	ctx, cancel := context.WithCancel(context.Background())
	lab.p.onInstall = func(string) { cancel() }
	out, err := lab.svc.Install(ctx, "s-1", "", InstallRequest{Path: path, Fingerprint: printA, Toolchain: "27C47"})
	if out.Shared || len(lab.saved()) != 0 {
		t.Fatalf("install = %+v, %v, want the old app not saved", out, err)
	}
}

func TestARefusedBuildIsNotSavedLater(t *testing.T) {
	for name, refused := range map[string]InstallRequest{
		"native code changed": {Fingerprint: printB, Toolchain: "27C47"},
		"private":             {Private: true},
		"no fingerprint":      {Toolchain: "27C47"},
		"unknown Xcode":       {Fingerprint: printB},
	} {
		t.Run(name, func(t *testing.T) {
			lab := newBuildLab(t, ports.DevicePlatformIOS)
			lab.session("s-1", "app", ports.DevicePlatformIOS)
			lab.wantNone("s-1", printA)
			lab.now = lab.now.Add(time.Minute)
			refused.Path = lab.app("s-1", "App.app", "one")
			lab.wantInstalledOnly(refused)
			lab.wantInstalledOnly(InstallRequest{Path: refused.Path, Fingerprint: printA, Toolchain: "27C47"})
			lab.share("s-1", printA, "two")
		})
	}
}

func (lab *buildLab) wantInstalledOnly(req InstallRequest) {
	lab.t.Helper()
	out, err := lab.svc.Install(context.Background(), "s-1", "", req)
	if err != nil || out.Shared {
		lab.t.Fatalf("install = %+v, %v, want it installed and not saved", out, err)
	}
	if quiet := req.Private || req.Fingerprint == "" || req.Toolchain == ""; quiet != (out.NotShared == "") {
		lab.t.Fatalf("reason it was not saved = %q", out.NotShared)
	}
	if !slices.Contains(lab.p.installed, req.Path) {
		lab.t.Fatalf("installed %v, want %s", lab.p.installed, req.Path)
	}
	if entries, _ := os.ReadDir(filepath.Join(lab.root, "data", "devices", "builds")); len(entries) != 0 {
		lab.t.Fatalf("saved %v", entries)
	}
}

func TestABuildInXcodesOwnFolderIsShared(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformIOS)
	prev := readWorkspacePath
	t.Cleanup(func() { readWorkspacePath = prev })
	readWorkspacePath = func(context.Context, string) (string, error) {
		return filepath.Join(lab.sessions["s-1"].WorkspacePath, "ios", "App.xcworkspace"), nil
	}
	lab.session("s-1", "app", ports.DevicePlatformIOS)
	lab.wantNone("s-1", printA)
	lab.now = lab.now.Add(time.Minute)
	path := filepath.Join(lab.root, "derived", "App-abc", "Build", "Products", "Debug-iphonesimulator", "App.app")
	lab.write(filepath.Join(path, "App"), "one")
	if out := lab.install("s-1", path, printA); !out.Shared {
		t.Fatalf("install = %+v, want it saved", out)
	}
}

func TestLookingAgainKeepsTheBuildMadeInBetween(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformIOS)
	lab.session("s-1", "app", ports.DevicePlatformIOS)
	lab.wantNone("s-1", printA)
	lab.now = lab.now.Add(time.Minute)
	path := lab.app("s-1", "App.app", "one")
	lab.now = lab.now.Add(time.Minute)
	lab.wantNone("s-1", printA)
	if out := lab.install("s-1", path, printA); !out.Shared {
		t.Fatalf("install = %+v, want it saved", out)
	}
}

func TestANewerBuildReplacesTheSavedOne(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformIOS)
	lab.session("s-1", "app", ports.DevicePlatformIOS)
	lab.share("s-1", printA, "one")
	lab.share("s-1", printA, "two")
	if got := lab.saved(); !slices.Equal(got, []string{"two"}) {
		t.Fatalf("saved = %v, want only the newer build", got)
	}
}

func TestSavedBuildsStayUnderTheirShareOfTheDisk(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformIOS)
	lab.session("s-1", "app", ports.DevicePlatformIOS)
	lab.total, lab.free = 50*250, 50*250
	lab.share("s-1", printA, strings.Repeat("a", 100))
	lab.share("s-1", printB, strings.Repeat("b", 100))
	lab.now = lab.now.Add(time.Minute)
	if _, err := lab.find("s-1", printA); err != nil {
		t.Fatal(err)
	}
	lab.share("s-1", "cc"+printA[2:], strings.Repeat("c", 100))
	if got := lab.saved(); !slices.Equal(got, []string{strings.Repeat("a", 100), strings.Repeat("c", 100)}) {
		t.Fatalf("saved = %v, want the least recently used one gone", got)
	}
}

func TestTheSweepDeletesSavedBuildsNobodyNeeds(t *testing.T) {
	setup := func(t *testing.T) *buildLab {
		lab := newBuildLab(t, ports.DevicePlatformIOS)
		lab.session("s-1", "app", ports.DevicePlatformIOS)
		lab.share("s-1", printA, "one")
		return lab
	}
	check := func(t *testing.T, lab *buildLab, want int) {
		t.Helper()
		lab.svc.sweepBuilds(context.Background())
		if got := lab.saved(); len(got) != want {
			t.Fatalf("saved = %v, want %d", got, want)
		}
	}
	t.Run("used lately", func(t *testing.T) {
		lab := setup(t)
		lab.now = lab.now.Add(13 * 24 * time.Hour)
		check(t, lab, 1)
	})
	t.Run("unused for 14 days", func(t *testing.T) {
		lab := setup(t)
		lab.now = lab.now.Add(14 * 24 * time.Hour)
		check(t, lab, 0)
	})
	t.Run("project removed", func(t *testing.T) {
		lab := setup(t)
		lab.projects = []domain.ProjectID{"other"}
		check(t, lab, 0)
	})
	t.Run("projects unread", func(t *testing.T) {
		lab := setup(t)
		lab.projects, lab.listErr = nil, errors.New("database is locked")
		check(t, lab, 1)
	})
	t.Run("being installed", func(t *testing.T) {
		lab := setup(t)
		lab.p.onInstall = func(string) {
			lab.now = lab.now.Add(30 * 24 * time.Hour)
			check(t, lab, 1)
		}
		if _, err := lab.find("s-1", printA); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("half written", func(t *testing.T) {
		lab := setup(t)
		left := filepath.Join(lab.root, "data", "devices", "builds", ".saving-1", "App.app", "App")
		lab.write(left, "half")
		check(t, lab, 1)
		if !exists(left) {
			t.Fatal("deleted a copy that may still be under way")
		}
		lab.now = lab.now.Add(2 * time.Hour)
		check(t, lab, 1)
		if exists(left) {
			t.Fatal("kept a copy a crash left behind")
		}
	})
}

func TestSavedBuildsAreListedAndDeleted(t *testing.T) {
	lab := newBuildLab(t, ports.DevicePlatformIOS)
	lab.session("s1", "app", ports.DevicePlatformIOS)
	lab.session("s2", "app", ports.DevicePlatformIOS)
	lab.share("s1", printA, "app one")
	if err := os.Remove(markerPath(lab.svc.cfg.DataDir)); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	builds := func() []StorageItem {
		return slices.DeleteFunc(lab.svc.Storage(ctx).Items, func(item StorageItem) bool { return item.Kind != StorageBuild })
	}
	got := builds()
	if len(got) != 1 || got[0].Name != "iOS" || got[0].Detail != "app" || got[0].Bytes <= 0 || !got[0].UsedAt.Equal(lab.now) || got[0].State != StorageFree {
		t.Fatalf("listed %+v", got)
	}
	id := got[0].ID
	if err := os.WriteFile(markerPath(lab.svc.cfg.DataDir), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var during []StorageItem
	var refused error
	lab.p.onInstall = func(string) {
		during, refused = builds(), lab.svc.DeleteStorage(ctx, StorageBuild, id)
	}
	if _, err := lab.find("s2", printA); err != nil {
		t.Fatal(err)
	}
	if len(during) != 1 || during[0].State != StorageInUse || errorCode(refused) != codeStorageInUse {
		t.Fatalf("while it installs: %+v, delete: %v", during, refused)
	}
	outside := filepath.Join(lab.svc.cfg.DataDir, "devices", "outside")
	mkfile(t, filepath.Join(outside, savedBuildFile), `{"file":"App.app"}`)
	if err := lab.svc.DeleteStorage(ctx, StorageBuild, "../outside"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(outside); err != nil || len(lab.saved()) != 1 {
		t.Fatalf("an id that is a path deleted something: %v, saved %v", err, lab.saved())
	}
	if runtime.GOOS != "windows" && os.Getuid() != 0 {
		app := filepath.Join(lab.svc.buildsDir(), id, "App.app")
		mkfile(t, filepath.Join(app, "left"), strings.Repeat("x", 20_000))
		if err := os.Chmod(app, 0o500); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if err := lab.svc.DeleteStorage(ctx, StorageBuild, id); errorCode(err) != codeStorageFailed || len(builds()) != 1 || builds()[0].Bytes != dirSize(app) {
				t.Fatalf("a delete that failed: %v, listed %+v, left %d", err, builds(), dirSize(app))
			}
		}
		lab.wantNone("s2", printA)
		if err := os.Chmod(app, 0o700); err != nil { //nolint:gosec // a folder
			t.Fatal(err)
		}
	}
	// A full disk: the record cannot be written again.
	mkfile(t, filepath.Join(lab.svc.buildsDir(), id, savedBuildFile+".tmp", "full"), "")
	for range 2 {
		if err := lab.svc.DeleteStorage(ctx, StorageBuild, id); err != nil {
			t.Fatal(err)
		}
	}
	if len(lab.saved()) != 0 || len(builds()) != 0 {
		t.Fatalf("after the delete: %v", lab.saved())
	}
	lab.wantNone("s2", printA)
}
