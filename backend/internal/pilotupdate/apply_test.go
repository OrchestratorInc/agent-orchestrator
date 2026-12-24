package pilotupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const (
	oldSHA = "1111111111aa00000000000000000000000000aa"
	newSHA = "2222222222bb00000000000000000000000000bb"
)

// applyEnv is a sandbox pilot folder with an installed old build and a staged
// new build. A binary is a small file: line 1 is its name, line 2 its commit.
type applyEnv struct {
	t         *testing.T
	o         Options
	a         ApplyOptions
	clock     time.Time
	units     []string
	restarts  int
	chatAlive map[int]bool
	// afterRestart runs inside the first restart. A test uses it to model a
	// restart that kills chat hosts.
	afterRestart func()
	statusExe    string
}

func writeBin(t *testing.T, path, name, commit string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(name+"\n"+commit), 0o700); err != nil {
		t.Fatal(err)
	}
}

func newApplyEnv(t *testing.T, withApp bool, appCommit string) *applyEnv {
	t.Helper()
	e := &applyEnv{t: t, clock: time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC), chatAlive: map[int]bool{}}
	pilot := filepath.Join(t.TempDir(), "task-pilot")
	e.o = Options{PilotDir: pilot, Now: func() time.Time { return e.clock }}
	e.o.Exec = e.exec
	if err := e.o.defaults(); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"ao", "ao-pilot"} {
		writeBin(t, filepath.Join(e.o.BinDir, exeName(n)), n, oldSHA[:12])
		writeBin(t, filepath.Join(e.o.stagingDir(newSHA), "bin", exeName(n)), n, newSHA[:12])
	}
	app := filepath.Join(pilot, "desktop", "app")
	if withApp {
		writeBin(t, filepath.Join(app, "resources", "daemon", exeName("ao")), "ao", oldSHA[:12])
		writeBin(t, filepath.Join(e.o.stagingDir(newSHA), "app", "resources", "daemon", exeName("ao")), "ao", appCommit)
	}
	if err := os.WriteFile(filepath.Join(e.o.stagingDir(newSHA), "manifest.json"), []byte(`{"sha":"`+newSHA+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := WriteState(e.o.Root, State{Phase: "staged", UpdateReady: true, Staged: newSHA, Current: oldSHA[:12]}); err != nil {
		t.Fatal(err)
	}
	data := filepath.Join(pilot, "data")
	if err := WriteRelaunch(e.o.Root, Relaunch{Units: []string{"ao-pilot.service"}, Env: map[string]string{"AO_DATA_DIR": data}}); err != nil {
		t.Fatal(err)
	}
	e.statusExe = filepath.Join(e.o.BinDir, exeName("ao"))
	e.a = ApplyOptions{AppDir: app, Sys: Sys{
		GOOS:     "linux",
		Alive:    func(pid int) bool { return e.chatAlive[pid] },
		Sleep:    func(d time.Duration) { e.clock = e.clock.Add(d) },
		KillMode: func(context.Context, string) (string, error) { return "process\n", nil },
		RestartUnits: func(context.Context, []string) error {
			e.restarts++
			if e.restarts == 1 && e.afterRestart != nil {
				e.afterRestart()
			}
			return nil
		},
	}, StopTimeout: time.Second, ReadyTimeout: 3 * time.Second}
	return e
}

func (e *applyEnv) exec(ctx context.Context, c Cmd) (string, error) {
	if len(c.Args) > 0 && c.Args[0] == "status" {
		b, _ := json.Marshal(daemonStatus{State: "ready", PID: 1, ExecutablePath: e.statusExe})
		return string(b), nil
	}
	data, err := os.ReadFile(c.Name)
	if err != nil {
		return "", err
	}
	lines := strings.Split(string(data), "\n")
	return "main-x commit " + lines[1], nil
}

func (e *applyEnv) read(path string) string {
	e.t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		e.t.Fatal(err)
	}
	return strings.Split(string(data), "\n")[1]
}

func (e *applyEnv) bin(name string) string { return filepath.Join(e.o.BinDir, exeName(name)) }

func TestApplySwapsAllFilesRestartsAndRecordsTheJournal(t *testing.T) {
	e := newApplyEnv(t, true, newSHA[:12])
	res, err := Apply(context.Background(), e.o, e.a)
	if err != nil {
		t.Fatal(err)
	}
	if res.RolledBack || e.restarts != 1 {
		t.Fatalf("result = %#v, restarts = %d", res, e.restarts)
	}
	for _, n := range []string{"ao", "ao-pilot"} {
		if got := e.read(e.bin(n)); got != newSHA[:12] {
			t.Errorf("%s names %s", n, got)
		}
	}
	if got := e.read(filepath.Join(e.a.AppDir, "resources", "daemon", exeName("ao"))); got != newSHA[:12] {
		t.Errorf("app daemon names %s", got)
	}
	if len(res.Versions) != 4 {
		t.Errorf("versions = %v, want 4 lines", res.Versions)
	}
	j, err := readJournal(e.o.Root)
	if err != nil || j.Status != "installed" || j.SHA != newSHA || len(j.Swaps) != 3 {
		t.Fatalf("journal = %#v, %v", j, err)
	}
	for _, s := range j.Swaps {
		if _, err := os.Lstat(s.Old); err != nil {
			t.Errorf("old copy %s is missing: %v", s.Old, err)
		}
	}
	st, _ := ReadState(e.o.Root)
	if st.Phase != "installed" || st.UpdateReady || st.Current != newSHA {
		t.Fatalf("state = %#v", st)
	}
}

func TestApplyPutsTheOldBuildBackWhenTheNewAppHasAnOldDaemon(t *testing.T) {
	// The false pass: new bin files, but the new app still bundles the old daemon.
	e := newApplyEnv(t, true, oldSHA[:12])
	res, err := Apply(context.Background(), e.o, e.a)
	if err == nil || !res.RolledBack {
		t.Fatalf("err = %v, result = %#v. A mixed build must fail and roll back", err, res)
	}
	if !strings.Contains(err.Error(), "app daemon") {
		t.Errorf("the error should name the app daemon: %v", err)
	}
	for _, n := range []string{"ao", "ao-pilot"} {
		if got := e.read(e.bin(n)); got != oldSHA[:12] {
			t.Errorf("%s names %s after the rollback", n, got)
		}
	}
	if got := e.read(filepath.Join(e.a.AppDir, "resources", "daemon", exeName("ao"))); got != oldSHA[:12] {
		t.Errorf("app daemon names %s after the rollback", got)
	}
	if e.restarts != 2 {
		t.Errorf("restarts = %d, want 2 (new build, then old build)", e.restarts)
	}
	st, _ := ReadState(e.o.Root)
	if st.Phase != "failed" || !strings.Contains(st.Message, "old build is back") {
		t.Fatalf("state = %#v", st)
	}
}

func TestApplyUndoesTheSwapsWhenARenameFails(t *testing.T) {
	e := newApplyEnv(t, true, newSHA[:12])
	calls := 0
	e.a.Sys.Rename = func(a, b string) error {
		calls++
		if calls == 5 { // the app folder, after both binaries
			return errors.New("disk is busy")
		}
		return os.Rename(a, b)
	}
	if _, err := Apply(context.Background(), e.o, e.a); err == nil {
		t.Fatal("want an error")
	}
	for _, n := range []string{"ao", "ao-pilot"} {
		if got := e.read(e.bin(n)); got != oldSHA[:12] {
			t.Errorf("%s names %s after the failed swap", n, got)
		}
	}
	if e.restarts != 0 {
		t.Errorf("restarts = %d, want 0. A failed swap must not restart the pilot", e.restarts)
	}
}

func TestApplyRefusesAKillModeThatStopsChatHosts(t *testing.T) {
	e := newApplyEnv(t, false, "")
	e.a.Sys.KillMode = func(context.Context, string) (string, error) { return "control-group", nil }
	if _, err := Apply(context.Background(), e.o, e.a); err == nil || !strings.Contains(err.Error(), "KillMode") {
		t.Fatalf("err = %v", err)
	}
	if got := e.read(e.bin("ao")); got != oldSHA[:12] || e.restarts != 0 {
		t.Fatalf("files changed (%s) or restarted (%d)", got, e.restarts)
	}
	e.a.AcceptChatResume = true
	if _, err := Apply(context.Background(), e.o, e.a); err != nil {
		t.Fatalf("with --accept-chat-resume: %v", err)
	}
}

func TestApplyReportsChatHostsThatStopped(t *testing.T) {
	e := newApplyEnv(t, false, "")
	hostDir := filepath.Join(e.o.dataDir(Relaunch{Env: map[string]string{"AO_DATA_DIR": filepath.Join(e.o.PilotDir, "data")}}), "chat-hosts", "s1")
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostDir, "host.json"), []byte(`{"sessionId":"s1","pid":4242,"token":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	e.chatAlive[4242] = true
	e.afterRestart = func() { e.chatAlive[4242] = false }
	res, err := Apply(context.Background(), e.o, e.a)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.ChatsLost) != 1 || res.ChatsLost[0].SessionID != "s1" {
		t.Fatalf("lost = %#v", res.ChatsLost)
	}
	out, _ := json.Marshal(res)
	if strings.Contains(string(out), "secret") {
		t.Fatal("the result must not hold the host token")
	}
}

func TestApplyOnWindowsRefusesWhileTheAppRunsAndKillsNothing(t *testing.T) {
	e := newApplyEnv(t, false, "")
	e.a.Sys.GOOS = "windows"
	if err := WriteRelaunch(e.o.Root, Relaunch{Exe: "app.exe", AppPID: 777}); err != nil {
		t.Fatal(err)
	}
	e.chatAlive[777] = true
	closed := false
	e.a.Sys.Close = func(context.Context, int) error { closed = true; return nil }
	_, err := Apply(context.Background(), e.o, e.a)
	if err == nil || !strings.Contains(err.Error(), "still running") {
		t.Fatalf("err = %v", err)
	}
	if closed {
		t.Error("the updater must not close an app that it did not start")
	}
	if got := e.read(e.bin("ao")); got != oldSHA[:12] {
		t.Errorf("files changed: %s", got)
	}
}

func TestApplyOnWindowsClosesOnlyTheAppItStartedWhenRollingBack(t *testing.T) {
	e := newApplyEnv(t, true, oldSHA[:12])
	e.a.Sys.GOOS = "windows"
	if err := WriteRelaunch(e.o.Root, Relaunch{Exe: "app.exe"}); err != nil {
		t.Fatal(err)
	}
	const started = 9001
	var closedPID int
	launches := 0
	e.a.Sys.Launch = func(context.Context, Relaunch) (int, error) {
		launches++
		if launches == 1 {
			e.chatAlive[started] = true
			return started, nil
		}
		return 9002, nil
	}
	e.a.Sys.Close = func(_ context.Context, pid int) error { closedPID = pid; e.chatAlive[pid] = false; return nil }
	if _, err := Apply(context.Background(), e.o, e.a); err == nil {
		t.Fatal("want an error from the version check")
	}
	if closedPID != started {
		t.Fatalf("closed pid %d, want %d", closedPID, started)
	}
	if got := e.read(e.bin("ao")); got != oldSHA[:12] || launches != 2 {
		t.Fatalf("ao names %s, launches %d", got, launches)
	}
}

func TestRollbackRestoresTheFilesOfTheLastApply(t *testing.T) {
	e := newApplyEnv(t, false, "")
	if _, err := Apply(context.Background(), e.o, e.a); err != nil {
		t.Fatal(err)
	}
	e.restarts = 0
	if _, err := Rollback(context.Background(), e.o, e.a); err != nil {
		t.Fatal(err)
	}
	if got := e.read(e.bin("ao")); got != oldSHA[:12] || e.restarts != 1 {
		t.Fatalf("ao names %s, restarts %d", got, e.restarts)
	}
	if _, err := Rollback(context.Background(), e.o, e.a); !errors.Is(err, errNoJournal) {
		t.Fatalf("a second rollback gave %v", err)
	}
}

func TestApplyRefusesWhenNothingIsStagedOrAlreadyInstalled(t *testing.T) {
	e := newApplyEnv(t, false, "")
	_ = WriteState(e.o.Root, State{Phase: "idle"})
	if _, err := Apply(context.Background(), e.o, e.a); err == nil {
		t.Fatal("want an error without a staged build")
	}
	_ = WriteState(e.o.Root, State{Phase: "staged", UpdateReady: true, Staged: newSHA})
	writeBin(t, e.bin("ao"), "ao", newSHA[:12])
	if _, err := Apply(context.Background(), e.o, e.a); err == nil || !strings.Contains(err.Error(), "already installed") {
		t.Fatalf("err = %v", err)
	}
}

func TestGuardNotSession(t *testing.T) {
	env := map[string]string{}
	get := func(k string) string { return env[k] }
	if err := GuardNotSession(get); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"AO_SESSION_ID", "AO_SHELL_TERMINAL"} {
		env = map[string]string{k: "x"}
		if err := GuardNotSession(get); err == nil || !strings.Contains(err.Error(), k) {
			t.Errorf("%s: err = %v", k, err)
		}
	}
}

func TestPruneOldKeepsTheNewestCopies(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "ao")
	for i := 0; i < 4; i++ {
		p := fmt.Sprintf("%s.c%d.old", target, i)
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(time.Duration(i) * time.Hour)
		_ = os.Chtimes(p, at, at)
	}
	pruneOld(target, 2)
	left, _ := filepath.Glob(target + ".*.old")
	if len(left) != 2 {
		t.Fatalf("left %v", left)
	}
	for _, l := range left {
		if strings.HasSuffix(l, "c0.old") || strings.HasSuffix(l, "c1.old") {
			t.Errorf("an old copy stayed: %s", l)
		}
	}
}

// ---- GUI build ----

var ciArgs []string

func guiTools(nodeVersion string, packaged *bool) func(context.Context, Cmd) (string, error) {
	return func(ctx context.Context, c Cmd) (string, error) {
		if len(c.Args) >= 1 && c.Args[0] == "ci" {
			ciArgs = append(ciArgs, strings.Join(c.Args, " "))
		}
		switch strings.TrimSuffix(strings.TrimSuffix(filepath.Base(c.Name), ".cmd"), ".exe") {
		case "node":
			if nodeVersion == "" {
				return "", errors.New("not found")
			}
			return nodeVersion, nil
		case "npm":
			if len(c.Args) >= 2 && c.Args[0] == "run" && c.Args[1] == "package" {
				*packaged = true
				plat := runtime.GOOS + "-" + runtime.GOARCH
				if runtime.GOOS == "windows" {
					plat = "win32-" + electronArch()
				}
				return "", os.MkdirAll(filepath.Join(c.Dir, "out", "AO-"+plat, "resources", "daemon"), 0o700)
			}
			return "1.0.0", nil
		}
		return "", fmt.Errorf("unexpected command %s", c.Name)
	}
}

func TestGUIToolchainStopsWithAClearMessage(t *testing.T) {
	var packaged bool
	for _, c := range []struct{ node, want string }{{"", "Node 22 to 24"}, {"v20.1.0", "node v20.1.0"}, {"v26.13.1", "node v26.13.1"}} {
		err := CheckGUIToolchain(context.Background(), guiTools(c.node, &packaged), "")
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("node %q: err = %v, want text %q", c.node, err, c.want)
		}
	}
	if err := CheckGUIToolchain(context.Background(), guiTools("v24.0.0", &packaged), ""); err != nil {
		t.Fatal(err)
	}
}

func TestBuildGUIPackagesAndMovesTheAppFolder(t *testing.T) {
	var packaged bool
	o := Options{PilotDir: filepath.Join(t.TempDir(), "p")}
	if err := o.defaults(); err != nil {
		t.Fatal(err)
	}
	o.Exec = guiTools("v24.1.0", &packaged)
	o.NodeDir = filepath.Join(t.TempDir(), "node24")
	ciArgs = nil
	if err := os.MkdirAll(filepath.Join(o.srcDir(), "packages", "product-ui"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(o.srcDir(), "frontend"), 0o700); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(t.TempDir(), "app")
	if err := o.buildGUI(context.Background(), nil, dest); err != nil {
		t.Fatal(err)
	}
	if !packaged || !dirExists(filepath.Join(dest, "resources", "daemon")) {
		t.Fatalf("packaged = %v", packaged)
	}
	if len(ciArgs) != 2 || !strings.Contains(ciArgs[0], "--ignore-scripts") {
		t.Fatalf("npm ci calls = %v, want two with --ignore-scripts", ciArgs)
	}
}

func TestVerifyAppRefusesAnAppWithAnOldDaemon(t *testing.T) {
	e := newApplyEnv(t, true, oldSHA[:12])
	app := filepath.Join(e.o.stagingDir(newSHA), "app")
	if err := e.o.verifyApp(context.Background(), app, newSHA); err == nil {
		t.Fatal("an app whose daemon names the old commit must fail")
	}
	writeBin(t, filepath.Join(app, "resources", "daemon", exeName("ao")), "ao", newSHA[:12])
	if err := e.o.verifyApp(context.Background(), app, newSHA); err != nil {
		t.Fatal(err)
	}
}

func TestApplyOnWindowsRollsBackWhenTheNewAppAlreadyExited(t *testing.T) {
	e := newApplyEnv(t, true, oldSHA[:12])
	e.a.Sys.GOOS = "windows"
	if err := WriteRelaunch(e.o.Root, Relaunch{Exe: "app.exe"}); err != nil {
		t.Fatal(err)
	}
	launches := 0
	e.a.Sys.Launch = func(context.Context, Relaunch) (int, error) { launches++; return 9100 + launches, nil }
	e.a.Sys.Close = func(context.Context, int) error { t.Error("a dead app must not get a close request"); return nil }
	if _, err := Apply(context.Background(), e.o, e.a); err == nil {
		t.Fatal("want an error from the version check")
	}
	if got := e.read(e.bin("ao")); got != oldSHA[:12] || launches != 2 {
		t.Fatalf("ao names %s, launches %d", got, launches)
	}
}
