package hostupdate

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestInstallRoot(t *testing.T) {
	cases := map[string]string{
		"/home/u/.ao/host/releases/20261115010203-42/resources/daemon/ao": "/home/u/.ao/host",
		"/opt/ao/releases/r1/resources/daemon/ao":                         "/opt/ao",
		"/tmp/.mount_ao/resources/daemon/ao":                              "",
		"/home/u/.ao/host/current/resources/daemon/ao-dev":                "",
	}
	for exe, want := range cases {
		if got := installRoot(exe); got != want {
			t.Errorf("installRoot(%q) = %q, want %q", exe, got, want)
		}
	}
}

type fakeSystemd struct {
	state string
	log   string
	calls [][]string
}

func (f *fakeSystemd) run(_ context.Context, name string, args ...string) ([]byte, error) {
	f.calls = append(f.calls, append([]string{name}, args...))
	switch name {
	case "systemctl":
		if args[1] == "show" && args[2] == "--property=InvocationID" {
			return []byte("4b1d\n"), nil
		}
		if args[1] == "show" {
			return []byte(f.state + "\n"), nil
		}
		return nil, nil
	case "journalctl":
		if args[1] != "_SYSTEMD_INVOCATION_ID=4b1d" {
			return []byte("Updated Orchestrator host to 0.14.0\n"), nil
		}
		return []byte(f.log), nil
	}
	return nil, nil
}

func updater(f *fakeSystemd, version string, env map[string]string) *Updater {
	return &Updater{version: version, kind: kindSystemd, root: "/home/u/.ao/host", run: f.run, getenv: func(name string) string { return env[name] }}
}

func TestStatus(t *testing.T) {
	ctx := context.Background()
	if got := (&Updater{version: "0.15.0"}).Status(ctx); got.Supported || got.State != StateIdle || got.Version != "0.15.0" {
		t.Fatalf("unsupported status = %+v", got)
	}
	for state, want := range map[string]State{"active": StateUpdating, "activating": StateUpdating, "inactive": StateIdle, "": StateIdle, "failed": StateFailed} {
		f := &fakeSystemd{state: state, log: "Downloading Orchestrator release: v0.15.1\nRelease SHA-256 mismatch.\n"}
		got := updater(f, "0.15.0", nil).Status(ctx)
		if !got.Supported || got.Method != MethodService || got.State != want {
			t.Errorf("state %q: got %+v, want %s", state, got, want)
		}
		if want == StateFailed && got.Error != "Release SHA-256 mismatch." {
			t.Errorf("failed error = %q", got.Error)
		}
	}
}

func TestStart(t *testing.T) {
	ctx := context.Background()
	if err := (&Updater{}).Start(ctx, ""); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unsupported start = %v", err)
	}
	if err := updater(&fakeSystemd{state: "active"}, "0.15.0", nil).Start(ctx, ""); !errors.Is(err, ErrInProgress) {
		t.Fatalf("running start = %v", err)
	}

	f := &fakeSystemd{state: "failed"}
	env := map[string]string{"HOME": "/home/u", "PATH": "/usr/bin", "AO_PORT": "3011"}
	if err := updater(f, "0.15.1-nightly.202611140625", env).Start(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(f.calls, func(call []string) bool {
		return strings.Join(call, " ") == "systemctl --user reset-failed "+updateUnit
	}) {
		t.Errorf("failed unit was not reset: %v", f.calls)
	}
	run := f.calls[len(f.calls)-1]
	if run[0] != "systemd-run" {
		t.Fatalf("last call = %v", run)
	}
	for _, want := range []string{"--unit=" + updateUnit, "--property=RuntimeMaxSec=30min", "--setenv=PATH=/usr/bin", "--setenv=AO_PORT=3011", installerURL, "--upgrade", "--nightly"} {
		if !slices.Contains(run, want) {
			t.Errorf("systemd-run args missing %q: %v", want, run)
		}
	}
	if slices.ContainsFunc(run, func(arg string) bool { return strings.HasPrefix(arg, "--setenv=AO_HOST_INSTALL_DIR=") }) {
		t.Errorf("default install root passed explicitly: %v", run)
	}

	stable := &fakeSystemd{}
	if err := (&Updater{version: "0.15.0", kind: kindSystemd, root: "/opt/ao", run: stable.run, getenv: func(name string) string { return env[name] }}).Start(ctx, ""); err != nil {
		t.Fatal(err)
	}
	run = stable.calls[len(stable.calls)-1]
	if slices.Contains(run, "--nightly") || !slices.Contains(run, "--setenv=AO_HOST_INSTALL_DIR=/opt/ao") {
		t.Errorf("stable custom-root args = %v", run)
	}
}

func TestDefaultRootThroughSymlinkedHome(t *testing.T) {
	realHome := t.TempDir()
	if err := os.MkdirAll(filepath.Join(realHome, ".ao", "host"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "home")
	if err := os.Symlink(realHome, link); err != nil {
		t.Fatal(err)
	}
	root, err := filepath.EvalSymlinks(filepath.Join(realHome, ".ao", "host"))
	if err != nil {
		t.Fatal(err)
	}
	u := &Updater{root: root, getenv: func(name string) string { return map[string]string{"HOME": link}[name] }}
	if slices.ContainsFunc(u.startArgs(), func(arg string) bool { return strings.HasPrefix(arg, "--setenv=AO_HOST_INSTALL_DIR=") }) {
		t.Errorf("symlinked default root passed explicitly: %v", u.startArgs())
	}
}

func TestRunCommandKeepsStderr(t *testing.T) {
	_, err := runCommand(context.Background(), "sh", "-c", "echo 'Failed to connect to bus' >&2; exit 1")
	if err == nil || !strings.Contains(err.Error(), "Failed to connect to bus") {
		t.Fatalf("err = %v", err)
	}
}

func TestStartOutlivesTheRequest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var cancelled []string
	u := &Updater{version: "0.15.0", kind: kindSystemd, root: "/opt/ao", getenv: func(string) string { return "" }, run: func(ctx context.Context, name string, _ ...string) ([]byte, error) {
		if ctx.Err() != nil {
			cancelled = append(cancelled, name)
		}
		return nil, nil
	}}
	if err := u.Start(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if len(cancelled) > 0 {
		t.Fatalf("commands ran with the request's cancelled context: %v", cancelled)
	}
}

func TestInstallerRunFailsWhenCurlDownloadsNothing(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("self-hosted services run on macOS and Linux")
	}
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "curl"), []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil { //nolint:gosec // A test stub has to be executable.
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	cmd := exec.CommandContext(t.Context(), "bash", "-c", installerRun, "ao-host-update", installerURL)
	_ = cmd.Run()
	if got := cmd.ProcessState.ExitCode(); got != 1 {
		t.Fatalf("exit code = %d, want 1", got)
	}
}

func TestDetectAndUpdateServiceInstallHost(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".ao", "host")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	selfHosted, cli := filepath.Join(home, serviceUnit), filepath.Join(home, cliUnit)
	detect := func(env map[string]string) *Updater {
		u := &Updater{version: "0.16.3-nightly.202612231938", root: root, run: (&fakeSystemd{}).run, getenv: func(name string) string { return env[name] }}
		u.lookup = func() { u.detect(kindSystemd, selfHosted, cli) }
		u.findService()
		return u
	}
	env := map[string]string{"HOME": home, "PATH": "/usr/bin", "AO_PORT": "3011"}
	running := detect(env)
	if running.Status(t.Context()).Supported {
		t.Fatal("a host without a service is updatable")
	}
	unit := "[Service]\nEnvironment=\"AO_TELEMETRY_APP_VERSION=0.16.3\"\nEnvironment=\"AO_TELEMETRY_REMOTE=off\"\nEnvironment=\"DO_NOT_TRACK=1\"\nEnvironment=\"AO_LOCAL_ONLY=1\"\nEnvironment=\"AO_PORT=3012\"\nEnvironment=\"PATH=/svc/a%%b \\\"c\\\"\"\n"
	if err := os.WriteFile(cli, []byte(unit), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cli, []byte(unit+"Environment=\"AO_DATA_DIR="+home+"/.ao/data\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if running.Status(t.Context()).Supported {
		t.Fatal("an update would drop the service's own data dir")
	}
	if err := os.WriteFile(cli, []byte(unit), 0o600); err != nil {
		t.Fatal(err)
	}
	if !running.Status(t.Context()).Supported {
		t.Fatal("a service installed after the daemon started is not found")
	}
	if detect(map[string]string{"HOME": home, "AO_DATA_DIR": "/lab"}).kind != "" {
		t.Fatal("a daemon for another data dir would restart the main service")
	}
	args := detect(env).startArgs()
	if slices.Contains(args, "--setenv=AO_TELEMETRY_APP_VERSION=0.16.3") {
		t.Error("the updated host would keep reporting its old version")
	}
	want := []string{"ao-host-update", cliInstallerURL, "--nightly"}
	if !slices.Equal(args[len(args)-len(want):], want) {
		t.Errorf("command = %q, want %q", args[len(args)-len(want):], want)
	}
	for _, pair := range []string{`PATH=/svc/a%b "c"`, "AO_PORT=3012", "DO_NOT_TRACK=1", "AO_LOCAL_ONLY=1", "AO_TELEMETRY_REMOTE=off"} {
		if !slices.Contains(args, "--setenv="+pair) {
			t.Errorf("the reinstalled service loses %s: %q", pair, args)
		}
	}
	plist := "<key>AO_TELEMETRY_REMOTE</key>\n\t\t<string>off</string>\n<key>PATH</key>\n<string>/a&amp;b&#34;</string>"
	if err := os.WriteFile(cli, []byte(plist), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := detect(env).installerEnv(); !slices.Contains(got, "AO_TELEMETRY_REMOTE=off") || !slices.Contains(got, `PATH=/a&b"`) || !slices.Contains(got, "AO_PORT=3011") {
		t.Errorf("launchd service settings lost: %q", got)
	}
	if err := os.WriteFile(selfHosted, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if u := detect(env); u.kind != kindSystemd || u.cliFile != "" {
		t.Errorf("self-hosted service not preferred: %+v", u)
	}
}

func TestServiceInstallUpdateReplacesTheRunningDaemon(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("self-hosted services run on macOS and Linux")
	}
	home, bin := t.TempDir(), t.TempDir()
	daemon := filepath.Join(home, ".ao", "host", "current", "resources", "daemon")
	if err := os.MkdirAll(daemon, 0o755); err != nil {
		t.Fatal(err)
	}
	for path, script := range map[string]string{
		filepath.Join(daemon, "ao"): "echo \"ao $*\"",
		filepath.Join(bin, "curl"):  "while [ \"$1\" != -o ]; do shift; done; echo 'echo \"installer $*\"' > \"$2\"",
	} {
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o700); err != nil { //nolint:gosec // A test stub has to be executable.
			t.Fatal(err)
		}
	}
	oldDaemon := exec.CommandContext(t.Context(), "sleep", "60")
	if err := oldDaemon.Start(); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan error, 1)
	go func() { stopped <- oldDaemon.Wait() }()
	t.Setenv("HOME", home)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	out, err := exec.CommandContext(t.Context(), "bash", "-c", (&Updater{cliFile: "service"}).script(oldDaemon.Process.Pid), "ao-host-update", cliInstallerURL, "--nightly").CombinedOutput()
	if want := "installer --nightly\nao service install\nao service install\n"; err != nil || string(out) != want {
		t.Fatalf("output = %q, %v, want %q", out, err, want)
	}
	if err := <-stopped; err == nil {
		t.Fatal("the old daemon was not stopped")
	}
}
