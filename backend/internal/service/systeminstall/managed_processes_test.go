package systeminstall

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestManagedCleanupRetainsDetachedNativeProcessRelease(t *testing.T) {
	for _, name := range []string{"background native hub", "mutable launcher", "unavailable snapshot", "malformed snapshot"} {
		t.Run(name, func(t *testing.T) {
			f := newManagedCodexFixture(t, nil)
			if f.update(t, "1.1.0").Status != StatusSucceeded || f.update(t, "1.2.0").Status != StatusSucceeded {
				t.Fatal("fixture update failed")
			}
			old := filepath.Join(f.root, "codex", "versions", "v1")
			f.s.commands = commandRunnerFunc(func(_ context.Context, _ []string, out, _ io.Writer) error {
				if name == "unavailable snapshot" {
					return errors.New("process inventory unavailable")
				}
				if name == "malformed snapshot" {
					_, err := io.WriteString(out, "unparseable inventory")
					return err
				}
				command := filepath.Join(old, "bin", "codex") + " --native-background-hub"
				if name == "mutable launcher" {
					command = "node " + filepath.Join(f.root, "bin", "codex")
				}
				_, err := io.WriteString(out, "123 1 0 S 01:00 "+command+"\n")
				return err
			})
			f.s.RemoveUnusedManagedReleases(context.Background())
			if _, err := os.Stat(old); err != nil {
				t.Fatalf("deleted a release without proving its detached process exited: %v", err)
			}
			f.s.commands = commandRunnerFunc(func(_ context.Context, _ []string, out, _ io.Writer) error {
				_, err := io.WriteString(out, "1 0 0 S 01:00 ao /usr/local/bin/ao\n")
				return err
			})
			f.s.RemoveUnusedManagedReleases(context.Background())
			if _, err := os.Stat(old); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("unused release not removed after process exit: %v", err)
			}
		})
	}
}

func TestBrewCleanupRetainsDetachedProviderHub(t *testing.T) {
	s, ran := updateWhileRunningService(t, nil)
	s.SetHarnessUpdateObserver(&updateObserverStub{})
	s.deferredCleanups = map[Target]string{TargetKimi: "kimi-code"}
	alive := true
	s.commands = commandRunnerFunc(func(_ context.Context, argv []string, out, _ io.Writer) error {
		text := "1 0 0 S 01:00 ao /usr/local/bin/ao\n"
		if argv[0] == "ps" && alive {
			text = "/opt/homebrew/Cellar/kimi-code/1.2.0/bin/kimi --provider-hub\n"
		}
		if len(argv) > 1 && argv[1] == "--cellar" {
			text = "/opt/homebrew/Cellar/kimi-code\n"
		}
		if len(argv) > 0 && argv[0] == "ps" && !strings.HasPrefix(text, "1 ") {
			text = "123 1 0 S 01:00 " + text
		}
		_, err := io.WriteString(out, text)
		return err
	})
	s.RunDeferredCleanups(context.Background())
	if len(*ran) != 0 {
		t.Fatal("cleaned old keg while detached provider hub still uses it")
	}
	alive = false
	s.RunDeferredCleanups(context.Background())
	if len(*ran) != 1 || (*ran)[0].Argv[1] != "cleanup" {
		t.Fatalf("cleanup did not run after provider exit: %+v", *ran)
	}
}

func TestManagedReleasesRunningIdentifiesTheRealRelease(t *testing.T) {
	own, other := strconv.Itoa(os.Geteuid()), strconv.Itoa(os.Geteuid()+1)
	beforeSwitch, afterSwitch := own+" S 2-00:00:00", own+" S 10:00"
	exited, otherUser := own+" Z 2-00:00:00", other+" S 2-00:00:00"
	switched := time.Now().Add(-24 * time.Hour)
	root := filepath.Join(t.TempDir(), "with spaces")
	launcher := filepath.Join(root, "bin", "codex")
	release := func(name string) string { return filepath.Join(root, "codex", "versions", name, "bin", "codex") }
	for _, tt := range []struct {
		name, ps, lsof string
		want           []string
		unknown        bool
	}{
		{name: "explicit release path", ps: "9 1 " + beforeSwitch + " codex " + release("v1"), want: []string{"v1"}},
		{name: "longer release name", ps: "9 1 " + beforeSwitch + " codex " + release("v10"), want: []string{"v10"}},
		{name: "another root", ps: "9 1 " + beforeSwitch + " codex " + root + "-other/codex/versions/v1/bin/codex", lsof: "p9\nn" + root + "-other/codex/versions/v1/bin/codex"},
		{name: "launcher started after the switch", ps: "9 1 " + afterSwitch + " codex " + launcher},
		{name: "old launcher process a clock jump makes look new", ps: "9 1 " + afterSwitch + " codex " + launcher, lsof: "p9\nn" + release("v2"), want: []string{"v2"}},
		{name: "launcher started before the switch", ps: "9 1 " + beforeSwitch + " codex " + launcher, lsof: "p9\nftxt\nn" + release("v2"), want: []string{"v2"}},
		{name: "script launcher known by its native child", ps: "9 1 " + beforeSwitch + " node node " + launcher + "\n10 9 " + beforeSwitch + " codex " + release("v2"), lsof: "p9\nn/usr/bin/node\np10\nn" + release("v2"), want: []string{"v2"}},
		{name: "script launcher that started a newer release", ps: "9 1 " + beforeSwitch + " node node " + launcher + "\n10 9 " + beforeSwitch + " codex " + launcher, lsof: "p9\nn/usr/bin/node\np10\nn" + release("v2"), unknown: true},
		{name: "terminal host and supervisor of a known agent", ps: "9 1 " + beforeSwitch + " ao /app/ao pty-host " + launcher + "\n10 9 " + beforeSwitch + " ao /app/ao agent-process supervise " + launcher + "\n11 10 " + beforeSwitch + " codex " + launcher, lsof: "p9\nn/app/ao\np10\nn/app/ao\np11\nn" + release("v2"), want: []string{"v2"}},
		{name: "a child started after the switch proves nothing", ps: "9 1 " + beforeSwitch + " node node " + launcher + "\n10 9 " + afterSwitch + " codex " + release("v2"), lsof: "p9\nn/usr/bin/node\np10\nn" + release("v2"), unknown: true},
		{name: "unreadable parent of a known child", ps: "9 1 " + beforeSwitch + " codex " + launcher + "\n10 9 " + beforeSwitch + " codex codex", lsof: "p10\nn" + release("v2"), unknown: true},
		{name: "renamed agent", ps: "9 1 " + beforeSwitch + " codex codex", lsof: "p9\nn" + release("v1"), want: []string{"v1"}},
		{name: "terminal host whose agent exited", ps: "9 1 " + beforeSwitch + " ao /app/ao pty-host " + launcher, lsof: "p9\nn/app/ao\nn/usr/lib/dyld"},
		{name: "terminal host with an unidentified child", ps: "9 1 " + beforeSwitch + " ao /app/ao pty-host " + launcher + "\n10 9 " + beforeSwitch + " node node", lsof: "p9\nn/app/ao\np10\nn/usr/bin/node", unknown: true},
		{name: "agent whose prompt names a host", ps: "9 1 " + beforeSwitch + " node node " + launcher + " ao pty-host", lsof: "p9\nn/usr/bin/node", unknown: true},
		{name: "unreadable renamed agent", ps: "9 1 " + beforeSwitch + " codex codex", unknown: true},
		{name: "exited agent not yet reaped", ps: "9 1 " + exited + " codex [codex] <defunct>"},
		{name: "exited child of a known agent", ps: "9 1 " + beforeSwitch + " codex " + launcher + "\n10 9 " + exited + " sh [sh] <defunct>", lsof: "p9\nn" + release("v2"), want: []string{"v2"}},
		{name: "unreadable child of a known agent", ps: "9 1 " + beforeSwitch + " codex " + launcher + "\n10 9 " + beforeSwitch + " ssh-agent ssh-agent -D", lsof: "p9\nn" + release("v2"), want: []string{"v2"}},
		{name: "another user's agent", ps: "9 1 " + otherUser + " codex codex"},
		{name: "another user's process on the shared launcher", ps: "9 1 " + otherUser + " node node " + launcher + "\n10 9 " + beforeSwitch + " codex codex", lsof: "p10\nn" + release("v2"), unknown: true},
		{name: "unreadable launcher process", ps: "9 1 " + beforeSwitch + " codex " + launcher, unknown: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestService("darwin")
			s.managedRoot = root
			s.commands = commandRunnerFunc(func(_ context.Context, argv []string, out, _ io.Writer) error {
				text := tt.ps
				if argv[0] == "lsof" {
					text = tt.lsof
				}
				_, err := io.WriteString(out, text+"\n")
				return err
			})
			snapshot, err := s.snapshotManagedProcesses(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			running, known := s.managedReleasesRunning(t.Context(), snapshot, TargetCodex, managedRecord{CLI: "codex"}, switched, []string{"v1", "v10", "v2", "v3"})
			if known == tt.unknown {
				t.Fatalf("known=%v want %v", known, !tt.unknown)
			}
			if got := slices.Sorted(maps.Keys(running)); !tt.unknown && !slices.Equal(got, tt.want) {
				t.Fatalf("running=%v want %v", got, tt.want)
			}
		})
	}
}

func TestSleepUntilKilled(t *testing.T) {
	if os.Getenv("SLEEP_UNTIL_KILLED") == "" {
		t.Skip("helper process")
	}
	time.Sleep(time.Minute)
}

func TestManagedReleasesRunningReadsARealProcess(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("the shared launcher is a symlink on Unix")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	program, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	launcher, current := filepath.Join(root, "bin", "codex"), filepath.Join(root, "codex", "current")
	for _, step := range []func() error{
		func() error { return os.MkdirAll(filepath.Join(root, "codex", "versions", "v1", "bin"), 0o755) },
		func() error { return os.Mkdir(filepath.Dir(launcher), 0o755) },
		func() error {
			return os.WriteFile(filepath.Join(root, "codex", "versions", "v1", "bin", "codex"), program, 0o755)
		},
		func() error { return os.Symlink(filepath.Join("versions", "v1"), current) },
		func() error { return os.Symlink(filepath.Join(current, "bin", "codex"), launcher) },
	} {
		if err := step(); err != nil {
			t.Fatal(err)
		}
	}
	agent := exec.Command(launcher, "-test.run=^TestSleepUntilKilled$") //nolint:gosec // a copy of this test binary
	agent.Env = append(os.Environ(), "SLEEP_UNTIL_KILLED=1")
	if err := agent.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = agent.Process.Kill()
		_ = agent.Wait()
	})
	s := newTestService(runtime.GOOS)
	s.managedRoot = root
	snapshot, err := s.snapshotManagedProcesses(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	running, known := s.managedReleasesRunning(t.Context(), snapshot, TargetCodex, managedRecord{CLI: "codex"}, time.Now(), []string{"v1", "v2"})
	if !known || !running["v1"] || running["v2"] {
		t.Fatalf("running=%v known=%v; want only v1", running, known)
	}
	if runtime.GOOS != "linux" {
		return
	}
	script := exec.Command(self, "-test.run=^TestSleepUntilKilled$", launcher) //nolint:gosec // this test binary stands in for a script runtime
	script.Env = agent.Env
	if err := script.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = script.Process.Kill()
		_ = script.Wait()
	})
	if snapshot, err = s.snapshotManagedProcesses(t.Context()); err != nil {
		t.Fatal(err)
	}
	if running, known := s.managedReleasesRunning(t.Context(), snapshot, TargetCodex, managedRecord{CLI: "codex"}, time.Now().Add(-time.Hour), []string{"v1", "v2"}); known {
		t.Fatalf("running=%v; a script whose release is unreadable was trusted for looking new", running)
	}
}

func TestWindowsManagedProcessReferencesKeepOpaqueScriptRuntimes(t *testing.T) {
	s := newTestService("windows")
	s.managedRoot = t.TempDir()
	for _, tt := range []struct {
		name, image, command, process string
		want                          bool
	}{
		{"native image", filepath.Join(s.managedRoot, "codex", "versions", "v1", "bin", "codex.exe"), "", "codex.exe", true},
		{"new native image", filepath.Join(s.managedRoot, "codex", "versions", "v2", "bin", "codex.exe"), "", "codex.exe", false},
		{"opaque node script", `C:\Program Files\nodejs\node.exe`, "", "node.exe", true},
		{"opaque command script", `C:\Windows\System32\cmd.exe`, "", "cmd.exe", true},
		{"case insensitive command", "", strings.ToUpper(filepath.Join(s.managedRoot, "codex", "versions", "v1", "bin", "codex.exe")), "codex.exe", true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			data, err := json.Marshal([]map[string]string{{"ExecutablePath": tt.image, "CommandLine": tt.command, "Name": tt.process}})
			if err != nil {
				t.Fatal(err)
			}
			s.commands = commandRunnerFunc(func(_ context.Context, argv []string, out, _ io.Writer) error {
				if argv[0] != "powershell.exe" {
					t.Fatalf("unexpected process probe %q", argv)
				}
				_, err := out.Write(data)
				return err
			})
			snapshot, err := s.snapshotManagedProcesses(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			running, known := s.managedReleasesRunning(t.Context(), snapshot, TargetCodex, managedRecord{CLI: "codex", Method: "npm"}, time.Now(), []string{"v1", "v2"})
			if got := !known || running["v1"]; got != tt.want {
				t.Fatalf("referenced=%v want %v", got, tt.want)
			}
		})
	}
}

func TestWindowsManagedProcessReferencesKeepOpaqueNativeChildren(t *testing.T) {
	s := newTestService("windows")
	s.managedRoot = t.TempDir()
	record := managedRecord{CLI: "copilot", Method: "npm"}
	for _, tt := range []struct {
		process string
		want    bool
	}{
		{"copilot-win32-x64.exe", true},
		{"copilot.exe", true},
		{"codex.exe", false},
	} {
		t.Run(tt.process, func(t *testing.T) {
			snapshot := managedProcessSnapshot{opaque: []string{tt.process}}
			if _, known := s.managedReleasesRunning(t.Context(), snapshot, TargetCopilot, record, time.Now(), []string{"v1", "v2"}); known == tt.want {
				t.Fatalf("known=%v want %v", known, !tt.want)
			}
		})
	}
}

func TestManagedCleanupRetainsRealDetachedProcess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process fixture")
	}
	f := newManagedCodexFixture(t, nil)
	f.update(t, "1.1.0")
	f.update(t, "1.2.0")
	old := filepath.Join(f.root, "codex", "versions", "v1")
	script := filepath.Join(old, "bin", "provider-hub")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nread ignored\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(script)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	t.Cleanup(func() {
		_ = stdin.Close()
		if !waited {
			_ = cmd.Wait()
		}
	})
	f.s.commands = testCommandRunner(func(ctx context.Context, argv []string) *exec.Cmd {
		return exec.CommandContext(ctx, argv[0], argv[1:]...)
	})
	f.s.RemoveUnusedManagedReleases(context.Background())
	if _, err := os.Stat(old); err != nil {
		t.Fatalf("removed release used by real detached process: %v", err)
	}
	restarted := NewWithDeps(f.s.executables, f.s.commands, Deps{
		ManagedRoot: f.root, Releases: f.releases, Sessions: sessionListerStub{},
	})
	t.Cleanup(func() { _ = restarted.Close(context.Background()) })
	restarted.RemoveUnusedManagedReleases(context.Background())
	if _, err := os.Stat(old); err != nil {
		t.Fatalf("restart lost detached process reference: %v", err)
	}
	_ = stdin.Close()
	_ = cmd.Wait()
	waited = true
	restarted.RemoveUnusedManagedReleases(context.Background())
	if _, err := os.Stat(old); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old release not removed after process exited: %v", err)
	}
}

func TestBrewCleanupRetainsMutableScriptLauncher(t *testing.T) {
	s, ran := updateWhileRunningService(t, nil)
	s.SetHarnessUpdateObserver(&updateObserverStub{})
	s.deferredCleanups = map[Target]string{TargetKimi: "kimi-code"}
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/opt/homebrew/bin/kimi"}, nil
	})
	s.commands = commandRunnerFunc(func(_ context.Context, argv []string, out, _ io.Writer) error {
		text := "node node /opt/homebrew/bin/kimi\n"
		if len(argv) > 1 && argv[1] == "--cellar" {
			text = "/opt/homebrew/Cellar/kimi-code\n"
		}
		if len(argv) > 0 && argv[0] == "ps" && !strings.HasPrefix(text, "1 ") {
			text = "123 1 0 S 01:00 " + text
		}
		_, err := io.WriteString(out, text)
		return err
	})
	s.RunDeferredCleanups(context.Background())
	if len(*ran) != 0 {
		t.Fatal("cleaned keg while mutable Node launcher could still load it")
	}
}

func TestManagedCleanupPrunesPeriodicallyWithoutProcessProbe(t *testing.T) {
	f := newManagedCodexFixture(t, nil)
	if f.update(t, "1.1.0").Status != StatusSucceeded {
		t.Fatal("fixture update failed")
	}
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	f.s.now = func() time.Time { return now }
	probes := 0
	f.s.commands = commandRunnerFunc(func(context.Context, []string, io.Writer, io.Writer) error {
		probes++
		return errors.New("unexpected process snapshot")
	})

	f.s.RemoveUnusedManagedReleases(context.Background())
	if got := f.releases.prunes(); got != 1 {
		t.Fatalf("initial prune count = %d, want 1", got)
	}
	now = now.Add(managedReleasePruneInterval - time.Minute)
	f.s.RemoveUnusedManagedReleases(context.Background())
	if got := f.releases.prunes(); got != 1 {
		t.Fatalf("prune count before interval = %d, want 1", got)
	}
	now = now.Add(time.Minute)
	f.s.RemoveUnusedManagedReleases(context.Background())
	if got := f.releases.prunes(); got != 2 {
		t.Fatalf("prune count after interval = %d, want 2", got)
	}
	if probes != 0 {
		t.Fatalf("process snapshot calls = %d, want 0 when no extra release exists", probes)
	}
}
