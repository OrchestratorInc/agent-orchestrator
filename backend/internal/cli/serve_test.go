package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/daemonmeta"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionenv"
)

// fakeServeDaemon answers /healthz and /readyz as the Orchestrator daemon
// with the given PID, serving the configured AO_DATA_DIR.
func fakeServeDaemon(t *testing.T, pid int) *httptest.Server {
	t.Helper()
	return fakeServeDaemonIn(t, pid, os.Getenv("AO_DATA_DIR"))
}

func decodeServeResult(t *testing.T, out string) serveResult {
	t.Helper()
	var res serveResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("decode serve --json output: %v\n%s", err, out)
	}
	return res
}

func TestServeReusesRunningDaemon(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemon(t, 4242)
	port := serverPort(t, srv.URL)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: port, StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	started := false
	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(pid int) bool { return pid == 4242 },
		StartDetached: func(processStartConfig) (startedProcess, error) {
			started = true
			return startedProcess{}, nil
		},
	}, "serve", "--json", "--port", fmt.Sprint(port+1))
	if err != nil {
		t.Fatal(err)
	}
	if started {
		t.Fatal("serve started a second daemon although one is serving this data dir")
	}
	res := decodeServeResult(t, out)
	want := serveResult{Status: "ready", Port: port, PID: 4242, URL: fmt.Sprintf("http://127.0.0.1:%d", port), Reused: true, RunFile: cfg.runFile, DataDir: cfg.dataDir}
	if res != want {
		t.Fatalf("serve result = %#v, want %#v", res, want)
	}
	if !strings.Contains(errOut, fmt.Sprintf("--port %d was ignored", port+1)) {
		t.Fatalf("serve did not warn that --port was ignored; stderr:\n%s", errOut)
	}
}

func TestServeStartsDetachedDaemonAndWaitsForReady(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_TELEMETRY_REMOTE", "off")
	srv := fakeServeDaemon(t, 5151)
	port := serverPort(t, srv.URL)
	var got processStartConfig
	out, _, err := executeCLI(t, Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(pid int) bool { return pid == 5151 },
		StartDetached: func(c processStartConfig) (startedProcess, error) {
			got = c
			// The daemon publishes its run file once it is listening.
			if err := runfile.Write(cfg.runFile, runfile.Info{PID: 5151, Port: port, StartedAt: time.Unix(100, 0).UTC()}); err != nil {
				t.Fatal(err)
			}
			return startedProcess{PID: 5151, Exited: make(chan error)}, nil
		},
	}, "serve", "--json", "--port", "4123")
	if err != nil {
		t.Fatal(err)
	}
	if got.Path != "/opt/ao/bin/ao" || strings.Join(got.Args, " ") != "daemon" {
		t.Fatalf("started %q %v, want the hidden `ao daemon`", got.Path, got.Args)
	}
	env := envMap(got.Env)
	if _, ok := env["AO_OWNER"]; ok {
		t.Fatalf("AO_OWNER = %q, want unset (headless daemon)", env["AO_OWNER"])
	}
	if env["AO_PORT"] != "4123" {
		t.Fatalf("AO_PORT = %q, want the --port value", env["AO_PORT"])
	}
	if env["AO_TELEMETRY_REMOTE"] != "off" {
		t.Fatalf("explicit AO_TELEMETRY_REMOTE=off was overridden: %q", env["AO_TELEMETRY_REMOTE"])
	}
	res := decodeServeResult(t, out)
	if res.Status != "ready" || res.PID != 5151 || res.Port != port || res.Reused {
		t.Fatalf("serve result = %#v", res)
	}
}

func TestServeReportsDaemonThatExitsEarly(t *testing.T) {
	setConfigEnv(t)
	exited := make(chan error, 1)
	exited <- errors.New("exit status 1")
	_, _, err := executeCLI(t, Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(int) bool { return false },
		StartDetached: func(processStartConfig) (startedProcess, error) {
			return startedProcess{PID: 9, Exited: exited}, nil
		},
	}, "serve")
	if err == nil || !strings.Contains(err.Error(), "daemon exited before it became ready") || !strings.Contains(err.Error(), "daemon.log") {
		t.Fatalf("err = %v, want an early-exit error pointing at daemon.log", err)
	}
	if ExitCode(err) != 1 {
		t.Fatalf("exit code = %d, want 1", ExitCode(err))
	}
}

func TestServeTimesOutWaitingForReady(t *testing.T) {
	setConfigEnv(t)
	now := time.Unix(0, 0)
	_, _, err := executeCLI(t, Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(int) bool { return false },
		Now:          func() time.Time { return now },
		Sleep:        func(d time.Duration) { now = now.Add(d) },
		StartDetached: func(processStartConfig) (startedProcess, error) {
			return startedProcess{PID: 9, Exited: make(chan error)}, nil
		},
	}, "serve", "--timeout", "1s")
	if err == nil || !strings.Contains(err.Error(), "did not become ready within 1s") {
		t.Fatalf("err = %v, want a readiness timeout", err)
	}
}

func TestServeRejectsBadFlags(t *testing.T) {
	setConfigEnv(t)
	for _, args := range [][]string{{"serve", "--port", "70000"}, {"serve", "--timeout", "0s"}, {"serve", "extra"}, {"serve", "--background", "--foreground"}} {
		_, _, err := executeCLI(t, Deps{}, args...)
		if ExitCode(err) != 2 {
			t.Fatalf("%v: exit code = %d (err %v), want usage error 2", args, ExitCode(err), err)
		}
	}
}

func TestDaemonExitedErrorNamesDataDirLock(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell")
	}
	exitErr := exec.Command("sh", "-c", "exit 75").Run()
	err := daemonExitedError(exitErr, "/d", "/d/daemon.log")
	if !strings.Contains(err.Error(), "another Orchestrator process holds the data dir /d") {
		t.Fatalf("err = %v", err)
	}
}

func TestServeEnvTelemetry(t *testing.T) {
	previousKey := servePostHogKey
	servePostHogKey = "phc_test"
	t.Cleanup(func() { servePostHogKey = previousKey })
	t.Setenv("AO_TELEMETRY_REMOTE", "posthog")
	cases := []struct {
		name       string
		base       []string
		optedOut   bool
		version    string
		wantRemote string
	}{
		{name: "release build exports like the app", version: "1.2.3", wantRemote: "posthog"},
		{name: "dev build never exports", version: "dev", wantRemote: "off"},
		{name: "app opt-out", version: "1.2.3", optedOut: true, wantRemote: "off"},
		{name: "app opt-out beats inherited env", base: []string{"AO_TELEMETRY_REMOTE=posthog"}, version: "1.2.3", optedOut: true, wantRemote: "off"},
		{name: "DO_NOT_TRACK", base: []string{"DO_NOT_TRACK=1"}, version: "1.2.3", wantRemote: "off"},
		{name: "DO_NOT_TRACK beats inherited env", base: []string{"DO_NOT_TRACK=1", "AO_TELEMETRY_REMOTE=posthog"}, version: "1.2.3", wantRemote: "off"},
		{name: "DO_NOT_TRACK=0 is not an opt-out", base: []string{"DO_NOT_TRACK=0"}, version: "1.2.3", wantRemote: "posthog"},
		{name: "explicit env wins", base: []string{"AO_TELEMETRY_REMOTE=off"}, version: "1.2.3", wantRemote: "off"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := serveEnv(append([]string{"PATH=/bin", "AO_OWNER=app"}, tc.base...), 0, tc.optedOut, tc.version)
			m := envMap(env)
			if m["AO_TELEMETRY_REMOTE"] != tc.wantRemote {
				t.Fatalf("AO_TELEMETRY_REMOTE = %q, want %q", m["AO_TELEMETRY_REMOTE"], tc.wantRemote)
			}
			if _, ok := m["AO_OWNER"]; ok || m["PATH"] != "/bin" {
				t.Fatalf("env kept an inherited AO_OWNER or lost caller values: %v", m)
			}
			if _, ok := m["AO_PORT"]; ok {
				t.Fatalf("AO_PORT set without --port: %v", m)
			}
			if m["AO_TELEMETRY_POSTHOG_KEY"] != servePostHogKey || m["AO_TELEMETRY_EVENTS"] != "on" {
				t.Fatalf("telemetry defaults missing: %v", m)
			}
		})
	}
}

func TestTelemetryOptedOutReadsAppMarker(t *testing.T) {
	dir := t.TempDir()
	if telemetryOptedOut(dir) {
		t.Fatal("opted out without a marker")
	}
	if err := os.WriteFile(filepath.Join(dir, "telemetry_opt_out"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if !telemetryOptedOut(dir) {
		t.Fatal("the app's opt-out marker was not honoured")
	}
}

// Source builds must have no production telemetry credentials.
func TestServePostHogKeyMatchesDesktopApp(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "..", "..", "frontend", "src", "shared", "posthog-config.ts"))
	if err != nil {
		t.Skipf("frontend source not available: %v", err)
	}
	if servePostHogKey != "" || !strings.Contains(string(src), `DEFAULT_POSTHOG_PROJECT_KEY = ""`) {
		t.Fatalf("servePostHogKey differs from DEFAULT_POSTHOG_PROJECT_KEY in posthog-config.ts")
	}
}

// A login-time service start is bootstrapping, not usage, like `ao start`.
func TestServeDoesNotEmitCLIInvocation(t *testing.T) {
	for _, cmd := range NewRootCommand(Deps{}).Commands() {
		if cmd.Name() == "serve" {
			if shouldEmitCLIInvocation(cmd) {
				t.Fatal("ao serve emits cli-invoked")
			}
			return
		}
	}
	t.Fatal("serve not registered")
}

// fakeServeDaemonIn is fakeServeDaemon reporting the data dir it serves, as
// the real daemon does through its working directory.
func fakeServeDaemonIn(t *testing.T, pid int, dataDir string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		status := map[string]string{"/healthz": "ok", "/readyz": "ready"}[r.URL.Path]
		if status == "" {
			http.NotFound(w, r)
			return
		}
		_, _ = fmt.Fprintf(w, `{"status":%q,"service":%q,"pid":%d,"workingDirectory":%q}`, status, daemonmeta.ServiceName, pid, dataDir)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestServeRefusesDaemonOfAnotherDataDir(t *testing.T) {
	cfg := setConfigEnv(t)
	other := t.TempDir()
	srv := fakeServeDaemonIn(t, 4242, other)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(pid int) bool { return pid == 4242 }}, "serve", "--json")
	if err == nil || !strings.Contains(err.Error(), "serves data dir") || !strings.Contains(err.Error(), "AO_RUN_FILE") {
		t.Fatalf("err = %v, want a data-dir conflict", err)
	}
}

func TestServeReusesDaemonOfSameDataDir(t *testing.T) {
	cfg := setConfigEnv(t)
	if err := os.MkdirAll(cfg.dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	srv := fakeServeDaemonIn(t, 4242, cfg.dataDir)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(pid int) bool { return pid == 4242 }}, "serve", "--json")
	if err != nil {
		t.Fatal(err)
	}
	if res := decodeServeResult(t, out); !res.Reused {
		t.Fatalf("result = %#v, want reused", res)
	}
}

// foregroundHarness drives `ao serve --foreground` against a fake daemon whose
// fate is decided after a few watch ticks.
type foregroundHarness struct {
	t       *testing.T
	cfg     testConfig
	alive   map[int]bool
	now     time.Time
	ticks   int
	atTick  int
	onTick  func()
	started int
	// failPorts makes every probe of these ports fail at the transport, so
	// a daemon there reads unhealthy without depending on ambient ports.
	failPorts map[int]bool
	// firstFailedProbe is when a probe first hit failPorts.
	firstFailedProbe time.Time
	// sleepHook, when set, runs after every sleep.
	sleepHook func()
}

// failingProbeTransport fails requests to the harness's failPorts and sends
// the rest to the real fake daemons.
type failingProbeTransport struct{ h *foregroundHarness }

func (f failingProbeTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if port, err := strconv.Atoi(r.URL.Port()); err == nil && f.h.failPorts[port] {
		if f.h.firstFailedProbe.IsZero() {
			f.h.firstFailedProbe = f.h.now
		}
		return nil, errors.New("connection reset by fake unhealthy daemon")
	}
	return http.DefaultTransport.RoundTrip(r)
}

func newForegroundHarness(t *testing.T) *foregroundHarness {
	return &foregroundHarness{t: t, cfg: setConfigEnv(t), alive: map[int]bool{}, now: time.Unix(1000, 0), atTick: 3}
}

func (h *foregroundHarness) daemon(pid int, owner string) {
	h.t.Helper()
	srv := fakeServeDaemon(h.t, pid)
	if err := runfile.Write(h.cfg.runFile, runfile.Info{PID: pid, Port: serverPort(h.t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Owner: owner}); err != nil {
		h.t.Fatal(err)
	}
	h.alive[pid] = true
}

func (h *foregroundHarness) run(args ...string) (string, error) {
	h.t.Helper()
	old := serveForegroundDaemon
	h.t.Cleanup(func() { serveForegroundDaemon = old })
	serveForegroundDaemon = func([]string) error {
		h.started++
		return nil
	}
	out, _, err := executeCLI(h.t, Deps{
		HTTPClient:     &http.Client{Transport: failingProbeTransport{h}},
		ProcessAlive:   func(pid int) bool { return h.alive[pid] },
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return h.now },
		Sleep: func(d time.Duration) {
			h.now = h.now.Add(d)
			h.ticks++
			if h.ticks == h.atTick && h.onTick != nil {
				h.onTick()
			}
			if h.sleepHook != nil {
				h.sleepHook()
			}
		},
	}, append([]string{"serve", "--foreground"}, args...)...)
	return out, err
}

func TestServeForegroundWatchesReusedDaemonUntilCleanStop(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "persistent")
	h.onTick = func() {
		h.alive[4242] = false
		_ = runfile.Remove(h.cfg.runFile)
	}
	out, err := h.run("--json")
	if err != nil {
		t.Fatalf("clean stop should exit 0: %v", err)
	}
	if h.started != 0 {
		t.Fatal("a second daemon was started beside the running one")
	}
	if res := decodeServeResult(t, out); !res.Reused || res.PID != 4242 {
		t.Fatalf("result = %#v", res)
	}
}

func TestServeForegroundExitsNonZeroWhenWatchedDaemonCrashes(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "persistent")
	h.onTick = func() { h.alive[4242] = false } // run file left behind
	_, err := h.run()
	if err == nil || !strings.Contains(err.Error(), "exited without shutting down") {
		t.Fatalf("err = %v, want a crash error so the service restarts", err)
	}
}

func TestServeForegroundExitsNonZeroWhenAppDaemonQuits(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "app")
	h.onTick = func() {
		h.alive[4242] = false
		_ = runfile.Remove(h.cfg.runFile)
	}
	_, err := h.run()
	if err == nil || !strings.Contains(err.Error(), "stopped with the app") {
		t.Fatalf("err = %v, want a restart error when the app's daemon goes away", err)
	}
}

func TestServeForegroundFollowsAppReplacement(t *testing.T) {
	h := newForegroundHarness(t)
	h.atTick = 2
	old := serveForegroundDaemon
	t.Cleanup(func() { serveForegroundDaemon = old })
	// The desktop app shuts the in-process daemon down and starts its own
	// persistent daemon on the same data dir, which is later stopped cleanly.
	h.onTick = func() {
		h.alive[6161] = false
		_ = runfile.Remove(h.cfg.runFile)
	}
	out, err := h.runWithDaemon(func() { h.daemon(6161, "persistent") })
	if err != nil {
		t.Fatalf("clean stop of the replacement should exit 0: %v", err)
	}
	if !strings.Contains(out, "pid 6161") {
		t.Fatalf("serve did not follow the replacement daemon:\n%s", out)
	}
}

// runWithDaemon is run with an in-process daemon that, when it returns,
// leaves replace() running in its place.
func (h *foregroundHarness) runWithDaemon(replace func()) (string, error) {
	h.t.Helper()
	serveForegroundDaemon = func([]string) error {
		h.started++
		replace()
		return nil
	}
	out, _, err := executeCLI(h.t, Deps{
		HTTPClient:     &http.Client{Transport: failingProbeTransport{h}},
		ProcessAlive:   func(pid int) bool { return h.alive[pid] },
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return h.now },
		Sleep: func(d time.Duration) {
			h.now = h.now.Add(d)
			h.ticks++
			if h.ticks == h.atTick && h.onTick != nil {
				h.onTick()
			}
			if h.sleepHook != nil {
				h.sleepHook()
			}
		},
	}, "serve", "--foreground")
	return out, err
}

func TestServeRefusesDaemonThatDoesNotReportItsDataDir(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemonIn(t, 4242, "")
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	started := false
	_, _, err := executeCLI(t, Deps{
		ProcessAlive:  func(pid int) bool { return pid == 4242 },
		StartDetached: func(processStartConfig) (startedProcess, error) { started = true; return startedProcess{}, nil },
	}, "serve")
	if err == nil || !strings.Contains(err.Error(), "does not report its data dir") {
		t.Fatalf("err = %v, want an unverifiable-identity error", err)
	}
	if started {
		t.Fatal("started a second daemon beside one it could not verify")
	}
}

func TestSameDirComparesFilesystemIdentity(t *testing.T) {
	dir := t.TempDir()
	a := filepath.Join(dir, "a")
	b := filepath.Join(dir, "b")
	for _, d := range []string{a, b} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if !sameDir(a, a+string(filepath.Separator)) {
		t.Fatal("the same directory did not match itself")
	}
	if sameDir(a, b) {
		t.Fatal("two distinct directories matched")
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(a, link); err == nil && !sameDir(link, a) {
		t.Fatal("a symlink did not match its target")
	}
}

func TestServeForegroundRefusesReplacementForAnotherDataDir(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "persistent")
	h.onTick = func() {
		// The run file now names a ready daemon that serves another data dir.
		srv := fakeServeDaemonIn(h.t, 7070, h.t.TempDir())
		if err := runfile.Write(h.cfg.runFile, runfile.Info{PID: 7070, Port: serverPort(h.t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
			h.t.Fatal(err)
		}
		h.alive[4242], h.alive[7070] = false, true
	}
	_, err := h.run()
	if err == nil || !strings.Contains(err.Error(), "serves data dir") {
		t.Fatalf("err = %v, want a data-dir conflict instead of following pid 7070", err)
	}
}

func TestServeForegroundRestartsWhenReplacementCrashes(t *testing.T) {
	h := newForegroundHarness(t)
	h.atTick = 2
	old := serveForegroundDaemon
	t.Cleanup(func() { serveForegroundDaemon = old })
	// The in-process daemon is shut down; the app's replacement writes its run
	// file and dies before it is ready.
	_, err := h.runWithDaemon(func() {
		if err := runfile.Write(h.cfg.runFile, runfile.Info{PID: 8080, Port: 1, StartedAt: time.Unix(100, 0).UTC(), Owner: "persistent"}); err != nil {
			h.t.Fatal(err)
		}
	})
	if err == nil || !strings.Contains(err.Error(), "replacement daemon (pid 8080) exited without shutting down") {
		t.Fatalf("err = %v, want a restart error for the crashed replacement", err)
	}
}

// `ao setup` and the installer call `ao serve --background`; it is the default.
func TestServeAcceptsBackgroundFlag(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemon(t, 4242)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(pid int) bool { return pid == 4242 }}, "serve", "--background", "--json")
	if err != nil {
		t.Fatal(err)
	}
	if res := decodeServeResult(t, out); res.Status != "ready" {
		t.Fatalf("result = %#v", res)
	}
}

// The foreground daemon reads this process's environment, so an inherited
// AO_OWNER must be removed there too, not only from the detached child's env.
func TestApplyProcessEnvRemovesInheritedOwner(t *testing.T) {
	t.Setenv("AO_OWNER", "app")
	t.Setenv("AO_SERVE_TEST_KEEP", "1")
	before := os.Environ()
	t.Cleanup(func() {
		if err := applyProcessEnv(before); err != nil {
			t.Error(err)
		}
	})
	if err := applyProcessEnv(serveEnv(os.Environ(), 4100, false, "dev")); err != nil {
		t.Fatal(err)
	}
	if v, ok := os.LookupEnv("AO_OWNER"); ok {
		t.Fatalf("AO_OWNER = %q still set for the foreground daemon", v)
	}
	if os.Getenv("AO_PORT") != "4100" || os.Getenv("AO_SERVE_TEST_KEEP") != "1" {
		t.Fatalf("env not applied: AO_PORT=%q keep=%q", os.Getenv("AO_PORT"), os.Getenv("AO_SERVE_TEST_KEEP"))
	}
}

// An `ao stop` that is still shutting the daemon down while the service's
// serve starts must stick: serve exits 0 instead of starting its own daemon.
func TestServeForegroundHonoursStopDuringStartup(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "")
	h.atTick = 2
	// Shutting down: the PID is alive but its listener is already closed.
	if err := runfile.Write(h.cfg.runFile, runfile.Info{PID: 4242, Port: 1, StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	h.onTick = func() {
		h.alive[4242] = false
		_ = runfile.Remove(h.cfg.runFile)
	}
	if _, err := h.run(); err != nil {
		t.Fatalf("a stop during startup should exit 0: %v", err)
	}
	if h.started != 0 {
		t.Fatal("serve started its own daemon in place of one that was being stopped")
	}
}

func TestServeForegroundWritesAttachMarkerWhileWatching(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "")
	marker := serveAttachMarker(h.cfg.runFile, os.Getpid())
	seen := false
	h.onTick = func() {
		_, err := os.Stat(marker)
		seen = err == nil
		h.alive[4242] = false
		_ = runfile.Remove(h.cfg.runFile)
	}
	if _, err := h.run(); err != nil {
		t.Fatal(err)
	}
	if !seen {
		t.Fatal("no attach marker while watching")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("attach marker left behind after exit: %v", err)
	}
}

// On a fresh home the run file's directory does not exist yet.
func TestServeForegroundCreatesMarkerDirOnFreshHome(t *testing.T) {
	h := newForegroundHarness(t)
	fresh := filepath.Join(t.TempDir(), "fresh", ".ao")
	h.cfg.runFile = filepath.Join(fresh, "running.json")
	t.Setenv("AO_RUN_FILE", h.cfg.runFile)
	marker := serveAttachMarker(h.cfg.runFile, os.Getpid())
	seen := false
	h.atTick = 1
	old := serveForegroundDaemon
	t.Cleanup(func() { serveForegroundDaemon = old })
	_, err := h.runWithDaemon(func() {
		_, statErr := os.Stat(marker)
		seen = statErr == nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !seen {
		t.Fatal("no attach marker while the daemon ran on a fresh home")
	}
}

// An agent's `ao serve` must not hand its own session and agent variables to
// the daemon, which passes its environment to every session it spawns.
func TestServeEnvScrubsCallerSession(t *testing.T) {
	base := []string{
		"PATH=/bin", "HOME=/h",
		"CLAUDECODE=1", "CLAUDE_CODE_ENTRYPOINT=cli", "CLAUDE_CODE_SESSION_ID=s1",
		"CLAUDE_CODE_MESSAGING_TOKEN=secret", "CLAUDE_CODE_USE_BEDROCK=1",
		"CODEX_THREAD_ID=t", "GEMINI_CLI=1", "CURSOR_AGENT=1", "OPENCODE=1", "AI_AGENT=claude",
		"AO_SESSION_ID=ao-1", "AO_SESSION=ao-1", "AO_PROJECT_ID=p", "AO_OWNER=app", "AO_APP_RUN_ID=r",
		"AO_DATA_DIR=/d", "AO_RUN_FILE=/r.json", "AO_PORT=3101",
	}
	env := envMap(serveEnv(base, 0, false, "dev"))
	for _, k := range []string{"CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_TOKEN", "CODEX_THREAD_ID", "GEMINI_CLI", "CURSOR_AGENT", "OPENCODE", "AI_AGENT", "AO_SESSION_ID", "AO_SESSION", "AO_PROJECT_ID", "AO_OWNER", "AO_APP_RUN_ID"} {
		if v, ok := env[k]; ok {
			t.Errorf("%s=%q reached the daemon", k, v)
		}
	}
	for k, want := range map[string]string{"PATH": "/bin", "HOME": "/h", "CLAUDE_CODE_USE_BEDROCK": "1", "AO_DATA_DIR": "/d", "AO_RUN_FILE": "/r.json", "AO_PORT": "3101"} {
		if env[k] != want {
			t.Errorf("%s = %q, want %q kept", k, env[k], want)
		}
	}
}

func TestServeAnalyticsNoticeShownOnce(t *testing.T) {
	cfg := setConfigEnv(t)
	c := config.Config{RunFilePath: cfg.runFile}
	var first, second, off bytes.Buffer
	noteAnalyticsOnce(&off, c, []string{"AO_TELEMETRY_REMOTE=off"})
	noteAnalyticsOnce(&first, c, []string{"AO_TELEMETRY_REMOTE=posthog"})
	noteAnalyticsOnce(&second, c, []string{"AO_TELEMETRY_REMOTE=posthog"})
	if off.Len() != 0 {
		t.Fatalf("notice printed with analytics off: %q", off.String())
	}
	if !strings.Contains(first.String(), "DO_NOT_TRACK=1") {
		t.Fatalf("first notice = %q, want the opt-out", first.String())
	}
	if second.Len() != 0 {
		t.Fatalf("notice printed twice: %q", second.String())
	}
}

// An explicit --port wins over an invalid inherited AO_PORT.
func TestServePortFlagOverridesInvalidEnvPort(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemon(t, 4242)
	port := serverPort(t, srv.URL)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: port, StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_PORT", "not-a-port")
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(pid int) bool { return pid == 4242 }}, "serve", "--json", "--port", fmt.Sprint(port))
	if err != nil {
		t.Fatalf("--port did not override the invalid AO_PORT: %v", err)
	}
	if res := decodeServeResult(t, out); res.PID != 4242 {
		t.Fatalf("result = %#v", res)
	}
	t.Setenv("AO_PORT", "not-a-port")
	if _, _, err := executeCLI(t, Deps{}, "serve"); err == nil || !strings.Contains(err.Error(), "invalid AO_PORT") {
		t.Fatalf("err = %v, want the invalid AO_PORT rejected without --port", err)
	}
}

// A daemon seen ready at startup that then stops cleanly is an `ao stop`:
// serve must not start one in its place.
func TestServeForegroundReadyThenStoppedDuringStartup(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "")
	checks := 0
	old := serveForegroundDaemon
	t.Cleanup(func() { serveForegroundDaemon = old })
	serveForegroundDaemon = func([]string) error { h.started++; return nil }
	_, _, err := executeCLI(t, Deps{
		ProcessAlive: func(pid int) bool {
			checks++
			if checks == 1 {
				return true // settleStartup: ready
			}
			_ = runfile.Remove(h.cfg.runFile) // `ao stop` lands before the next look
			return false
		},
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return h.now },
		Sleep:          func(d time.Duration) { h.now = h.now.Add(d) },
	}, "serve", "--foreground")
	if err != nil {
		t.Fatalf("a stop during startup should exit 0: %v", err)
	}
	if h.started != 0 {
		t.Fatal("serve started a daemon in place of one that was just stopped")
	}
}

// A child that lost the data-dir lock to a concurrent start is not a failure
// when that winner serves this data dir.
func TestServeAcceptsConcurrentWinnerAfterChildExit(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemon(t, 5151)
	exited := make(chan error, 1)
	exited <- errors.New("exit status 75")
	killCalled := false
	start := time.Now()
	out, _, err := executeCLI(t, Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(pid int) bool { return pid == 5151 },
		StartDetached: func(processStartConfig) (startedProcess, error) {
			// The winner is ready by the time the child's exit is seen.
			if err := runfile.Write(cfg.runFile, runfile.Info{PID: 5151, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
				t.Fatal(err)
			}
			return startedProcess{PID: 9, Exited: exited, Kill: func() error { killCalled = true; return nil }}, nil
		},
	}, "serve", "--json")
	if err != nil {
		t.Fatalf("serve failed although a same-dir daemon is ready: %v", err)
	}
	if res := decodeServeResult(t, out); res.PID != 5151 || !res.Reused {
		t.Fatalf("result = %#v, want the winner, reused", res)
	}
	// The child's exit was already seen: no kill, no wait for a second one.
	if killCalled {
		t.Fatal("killed a child that had already exited")
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("serve took %s; it waited for an exit it had already seen", took)
	}
}

// The desktop app's own daemon quitting while serve starts is a reason to run
// one: serve exits non-zero so the service manager starts it again.
func TestServeForegroundAppDaemonQuitsDuringStartup(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "app")
	checks := 0
	old := serveForegroundDaemon
	t.Cleanup(func() { serveForegroundDaemon = old })
	serveForegroundDaemon = func([]string) error { h.started++; return nil }
	_, _, err := executeCLI(t, Deps{
		ProcessAlive: func(pid int) bool {
			checks++
			if checks == 1 {
				return true // settleStartup: the app's daemon is ready
			}
			_ = runfile.Remove(h.cfg.runFile) // it quits with the app
			return false
		},
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return h.now },
		Sleep:          func(d time.Duration) { h.now = h.now.Add(d) },
	}, "serve", "--foreground")
	if err == nil || !strings.Contains(err.Error(), "stopped with the app") {
		t.Fatalf("err = %v, want a restart error when the app's daemon quits during startup", err)
	}
	if h.started != 0 {
		t.Fatal("serve started a daemon itself; the service manager restart should")
	}
}

// fakeBootingDaemon answers /healthz but not yet /readyz, like a daemon that
// is still starting.
func fakeBootingDaemon(t *testing.T, pid int) *httptest.Server {
	t.Helper()
	dataDir := os.Getenv("AO_DATA_DIR")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		status := map[string]string{"/healthz": "ok", "/readyz": "starting"}[r.URL.Path]
		if status == "" {
			http.NotFound(w, r)
			return
		}
		_, _ = fmt.Fprintf(w, `{"status":%q,"service":%q,"pid":%d,"workingDirectory":%q}`, status, daemonmeta.ServiceName, pid, dataDir)
	}))
	t.Cleanup(srv.Close)
	return srv
}

// `ao stop` while the daemon a foreground serve waits on is still booting
// sticks: serve exits 0 (or non-zero for the app's own daemon) instead of
// timing out into a restart.
func TestServeForegroundStopWhileDaemonBoots(t *testing.T) {
	for _, tc := range []struct {
		owner   string
		wantErr string
	}{{owner: ""}, {owner: "app", wantErr: "stopped with the app while it was starting"}} {
		t.Run("owner="+tc.owner, func(t *testing.T) {
			h := newForegroundHarness(t)
			srv := fakeBootingDaemon(t, 4242)
			if err := runfile.Write(h.cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Owner: tc.owner}); err != nil {
				t.Fatal(err)
			}
			h.alive[4242] = true
			h.atTick = 2
			h.onTick = func() {
				h.alive[4242] = false
				_ = runfile.Remove(h.cfg.runFile)
			}
			_, err := h.run()
			if tc.wantErr == "" && err != nil {
				t.Fatalf("a stop while booting should exit 0: %v", err)
			}
			if tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)) {
				t.Fatalf("err = %v, want %q", err, tc.wantErr)
			}
			if h.started != 0 {
				t.Fatal("serve started a daemon in place of the stopped one")
			}
		})
	}
}

// On Windows environment names are case-insensitive, so a mixed-case
// opt-out must still turn analytics off.
func TestServeEnvHonoursMixedCaseOptOutOnWindows(t *testing.T) {
	old := sessionenv.CaseInsensitiveEnv
	t.Cleanup(func() { sessionenv.CaseInsensitiveEnv = old })
	sessionenv.CaseInsensitiveEnv = true
	env := envMap(serveEnv([]string{"Do_Not_Track=1", "Ao_Telemetry_Remote=posthog", "Path=C:\\bin"}, 0, false, "1.2.3"))
	if env["AO_TELEMETRY_REMOTE"] != "off" {
		t.Fatalf("AO_TELEMETRY_REMOTE = %q, want off for Do_Not_Track=1 (env %v)", env["AO_TELEMETRY_REMOTE"], env)
	}
	for k := range env {
		if strings.EqualFold(k, "AO_TELEMETRY_REMOTE") && k != "AO_TELEMETRY_REMOTE" {
			t.Fatalf("mixed-case %s survives next to AO_TELEMETRY_REMOTE", k)
		}
	}
}

// A stop that lands right after existingDaemon saw the daemon booting, before
// waitServeReady's first poll, is still a stop: serve exits 0.
func TestServeForegroundStopRightAfterBootingObservation(t *testing.T) {
	h := newForegroundHarness(t)
	srv := fakeBootingDaemon(t, 4242)
	if err := runfile.Write(h.cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	checks := 0
	old := serveForegroundDaemon
	t.Cleanup(func() { serveForegroundDaemon = old })
	serveForegroundDaemon = func([]string) error { h.started++; return nil }
	_, _, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool {
			checks++
			if checks <= 2 { // settleStartup and existingDaemon: booting
				return true
			}
			_ = runfile.Remove(h.cfg.runFile) // `ao stop` before the first poll
			return false
		},
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return h.now },
		Sleep:          func(d time.Duration) { h.now = h.now.Add(d) },
	}, "serve", "--foreground", "--timeout", "5s")
	if err != nil {
		t.Fatalf("a stop right after the booting observation should exit 0: %v", err)
	}
	if h.started != 0 {
		t.Fatal("serve started a daemon in place of the stopped one")
	}
}

// The in-process daemon chdirs into its data dir, so relative state paths
// are made absolute first.
func TestAbsoluteStatePaths(t *testing.T) {
	cfg := config.Config{DataDir: "/work/data", RunFilePath: "/work/running.json"}
	got := absoluteStatePaths([]string{"AO_DATA_DIR=data", "AO_RUN_FILE=running.json", "PATH=/bin"}, cfg)
	want := []string{"AO_DATA_DIR=/work/data", "AO_RUN_FILE=/work/running.json", "PATH=/bin"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("absoluteStatePaths = %v, want %v", got, want)
	}
}

// When a concurrent serve wins the start, the loser's child (still waiting
// on the data-dir lock) is killed and reaped, so it cannot become a second
// daemon once the winner stops.
func TestServeKillsLosingChildAfterConcurrentWin(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemon(t, 5151)
	exited := make(chan error, 1)
	killed := false
	out, _, err := executeCLI(t, Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(pid int) bool { return pid == 5151 },
		StartDetached: func(processStartConfig) (startedProcess, error) {
			if err := runfile.Write(cfg.runFile, runfile.Info{PID: 5151, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
				t.Fatal(err)
			}
			return startedProcess{PID: 9, Exited: exited, Kill: func() error {
				killed = true
				exited <- errors.New("signal: killed")
				return nil
			}}, nil
		},
	}, "serve", "--json")
	if err != nil {
		t.Fatal(err)
	}
	if res := decodeServeResult(t, out); res.PID != 5151 {
		t.Fatalf("result = %#v, want the winner", res)
	}
	if !killed {
		t.Fatal("the losing child was left running")
	}
}

// A requested port the daemon could not bind is reported, not silent.
func TestServeWarnsWhenRequestedPortIsTaken(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemon(t, 5151)
	got := serverPort(t, srv.URL)
	_, errOut, err := executeCLI(t, Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(pid int) bool { return pid == 5151 },
		StartDetached: func(processStartConfig) (startedProcess, error) {
			// The daemon fell back to another port and recorded it.
			if err := runfile.Write(cfg.runFile, runfile.Info{PID: 5151, Port: got, StartedAt: time.Unix(100, 0).UTC()}); err != nil {
				t.Fatal(err)
			}
			return startedProcess{PID: 5151, Exited: make(chan error)}, nil
		},
	}, "serve", "--port", fmt.Sprint(got+1))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(errOut, fmt.Sprintf("port %d was not available; the daemon is serving on port %d", got+1, got)) {
		t.Fatalf("stderr = %q, want a port fallback warning", errOut)
	}
}

// The watcher follows an app replacement while it still boots, so if the app
// quits before it is ready, its owner makes serve exit non-zero.
func TestServeForegroundFollowsBootingAppReplacement(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "")
	app := fakeBootingDaemon(t, 7070)
	old := serveForegroundDaemon
	t.Cleanup(func() { serveForegroundDaemon = old })
	serveForegroundDaemon = func([]string) error { h.started++; return nil }
	ticks := 0
	_, _, err := executeCLI(t, Deps{
		ProcessAlive:   func(pid int) bool { return h.alive[pid] },
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return h.now },
		Sleep: func(d time.Duration) {
			h.now = h.now.Add(d)
			ticks++
			switch ticks {
			case 1: // the app swaps in its daemon, which is still booting
				h.alive[4242], h.alive[7070] = false, true
				if err := runfile.Write(h.cfg.runFile, runfile.Info{PID: 7070, Port: serverPort(t, app.URL), StartedAt: time.Unix(100, 0).UTC(), Owner: "app"}); err != nil {
					t.Fatal(err)
				}
			case 2: // the app quits before its daemon is ready
				h.alive[7070] = false
				_ = runfile.Remove(h.cfg.runFile)
			}
		},
	}, "serve", "--foreground")
	if err == nil || !strings.Contains(err.Error(), "stopped with the app") {
		t.Fatalf("err = %v, want a restart error for the app's booting replacement", err)
	}
}

// A child already known to have exited is neither killed nor waited for.
func TestStopLosingChildSkipsExitedChild(t *testing.T) {
	done := make(chan struct{})
	close(done)
	killed := false
	start := time.Now()
	stopLosingChild(startedProcess{Kill: func() error { killed = true; return nil }}, done)
	if killed || time.Since(start) > time.Second {
		t.Fatalf("killed=%t after %s; want an immediate return", killed, time.Since(start))
	}
}

// A daemon that only becomes ready after the deadline is a timeout: one
// deadline bounds the probe, the sleep and the success check.
func TestServeTimeoutAppliesBeforeAcceptingReady(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemon(t, 5151)
	now := time.Unix(1000, 0)
	_, _, err := executeCLI(t, Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(pid int) bool { return pid == 5151 },
		Now:          func() time.Time { return now },
		Sleep: func(d time.Duration) {
			// The daemon becomes ready, but only once the deadline has passed.
			now = now.Add(2 * time.Second)
			_ = runfile.Write(cfg.runFile, runfile.Info{PID: 5151, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()})
		},
		StartDetached: func(processStartConfig) (startedProcess, error) {
			return startedProcess{PID: 5151, Exited: make(chan error)}, nil
		},
	}, "serve", "--timeout", "1s")
	if err == nil || !strings.Contains(err.Error(), "did not become ready within 1s") {
		t.Fatalf("err = %v, want a timeout for a daemon ready only after the deadline", err)
	}
}

// waitServeReady given an already-delivered child exit returns a ready
// same-dir winner instead of the exit error (deterministic: the exit is the
// first thing the wait sees).
func TestWaitServeReadyAcceptsWinnerOnChildExit(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeServeDaemon(t, 5151)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 5151, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	exited <- errors.New("exit status 75")
	c := &commandContext{deps: Deps{ProcessAlive: func(pid int) bool { return pid == 5151 }, PIDMayBeHidden: func() bool { return false }}.withDefaults()}
	loaded, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	res, err := c.waitServeReady(context.Background(), loaded, 9, exited, time.Minute, false, nil)
	if err != nil || res == nil || res.PID != 5151 || !res.Reused {
		t.Fatalf("res=%#v err=%v, want the ready winner", res, err)
	}
}

func TestServeRejectsExplicitPortZero(t *testing.T) {
	setConfigEnv(t)
	for _, args := range [][]string{{"serve", "--port=0"}, {"service", "install", "--port", "0"}} {
		if _, _, err := executeCLI(t, Deps{}, args...); ExitCode(err) != 2 {
			t.Fatalf("%v: exit %d (err %v), want usage error 2", args, ExitCode(err), err)
		}
	}
}

// A booting daemon that becomes ready on another port than asked warns too.
func TestServeWarnsForBootingDaemonOnOtherPort(t *testing.T) {
	cfg := setConfigEnv(t)
	ready := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		status := "ok"
		if r.URL.Path == "/readyz" {
			status = "starting"
			if ready {
				status = "ready"
			}
		}
		_, _ = fmt.Fprintf(w, `{"status":%q,"service":%q,"pid":4242,"workingDirectory":%q}`, status, daemonmeta.ServiceName, cfg.dataDir)
	}))
	t.Cleanup(srv.Close)
	port := serverPort(t, srv.URL)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: port, StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	_, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(pid int) bool { return pid == 4242 },
		Sleep:        func(time.Duration) { ready = true },
	}, "serve", "--port", fmt.Sprint(port+1))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(errOut, fmt.Sprintf("--port %d was ignored", port+1)) {
		t.Fatalf("stderr = %q, want the ignored-port warning for the booting daemon", errOut)
	}
}

// A daemon shutting down while serve starts may be an app swap: serve waits
// for the replacement and watches it rather than exiting.
func TestServeForegroundFollowsSwapDuringStartupShutdown(t *testing.T) {
	h := newForegroundHarness(t)
	if err := runfile.Write(h.cfg.runFile, runfile.Info{PID: 4242, Port: 1, StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	h.alive[4242] = true // unhealthy: alive, listener closed
	app := fakeServeDaemon(t, 7070)
	old := serveForegroundDaemon
	t.Cleanup(func() { serveForegroundDaemon = old })
	serveForegroundDaemon = func([]string) error { h.started++; return nil }
	ticks := 0
	out, _, err := executeCLI(t, Deps{
		ProcessAlive:   func(pid int) bool { return h.alive[pid] },
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return h.now },
		Sleep: func(d time.Duration) {
			h.now = h.now.Add(d)
			ticks++
			switch ticks {
			case 1: // the old daemon finishes shutting down
				h.alive[4242] = false
				_ = runfile.Remove(h.cfg.runFile)
			case 2: // the app's replacement is up
				h.alive[7070] = true
				_ = runfile.Write(h.cfg.runFile, runfile.Info{PID: 7070, Port: serverPort(t, app.URL), StartedAt: time.Unix(100, 0).UTC(), Owner: "persistent"})
			case 6: // later it is stopped cleanly
				h.alive[7070] = false
				_ = runfile.Remove(h.cfg.runFile)
			}
		},
	}, "serve", "--foreground")
	if err != nil {
		t.Fatal(err)
	}
	if h.started != 0 || !strings.Contains(out, "pid 7070") {
		t.Fatalf("started=%d out=%q; want serve to watch the replacement 7070", h.started, out)
	}
}

// An app replacement seen booting during the wait, then gone, restarts.
func TestWaitForReplacementRemembersBootingAppReplacement(t *testing.T) {
	cfg := setConfigEnv(t)
	app := fakeBootingDaemon(t, 7070)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 7070, Port: serverPort(t, app.URL), StartedAt: time.Unix(100, 0).UTC(), Owner: "app"}); err != nil {
		t.Fatal(err)
	}
	alive := true
	now := time.Unix(1000, 0)
	c := &commandContext{deps: Deps{
		ProcessAlive:   func(int) bool { return alive },
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return now },
		Sleep: func(d time.Duration) {
			now = now.Add(d)
			alive = false
			_ = runfile.Remove(cfg.runFile) // the app quits before it is ready
		},
	}.withDefaults()}
	loaded, _ := config.Load()
	if _, err := c.waitForReplacement(context.Background(), loaded); err == nil || !strings.Contains(err.Error(), "replacement daemon (pid 7070) stopped with the app") {
		t.Fatalf("err = %v, want a restart error for the app's booting replacement", err)
	}
}

func TestTelemetryOptedOutFailsClosed(t *testing.T) {
	notADir := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(notADir, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if !telemetryOptedOut(notADir) {
		t.Fatal("an opt-out marker that cannot be checked must count as opted out")
	}
	if !telemetryOptedOut(filepath.Join(notADir, "child")) {
		t.Fatal("a data directory underneath a file must count as opted out")
	}
	dir := t.TempDir()
	if telemetryOptedOut(dir) {
		t.Fatal("a marker known to be absent is not an opt-out")
	}
	if telemetryOptedOut(filepath.Join(dir, "fresh", "nested")) {
		t.Fatal("a fresh data directory under an existing directory is not an opt-out")
	}
}

func TestApplyProcessEnvKeepsEmptyValues(t *testing.T) {
	before := os.Environ()
	t.Cleanup(func() { _ = applyProcessEnv(before) })
	_ = os.Unsetenv("AO_SERVE_TEST_EMPTY")
	if err := applyProcessEnv(append(os.Environ(), "AO_SERVE_TEST_EMPTY=")); err != nil {
		t.Fatal(err)
	}
	if v, ok := os.LookupEnv("AO_SERVE_TEST_EMPTY"); !ok || v != "" {
		t.Fatalf("explicitly empty variable lost: %q, %t", v, ok)
	}
}

// A replacement seen booting that never becomes ready is reported, so the
// service manager restarts serve, instead of a clean exit that would leave
// that daemon unsupervised.
func TestWaitForReplacementStuckBootingIsAnError(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := fakeBootingDaemon(t, 7070)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 7070, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Owner: "persistent"}); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1000, 0)
	start := now
	c := &commandContext{deps: Deps{
		ProcessAlive:   func(int) bool { return true },
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return now },
		Sleep:          func(d time.Duration) { now = now.Add(d) },
	}.withDefaults()}
	loaded, _ := config.Load()
	res, err := c.waitForReplacement(context.Background(), loaded)
	if err == nil || !strings.Contains(err.Error(), "replacement daemon (pid 7070) did not become ready") {
		t.Fatalf("res = %v, err = %v; want an error for a replacement stuck booting", res, err)
	}
	if waited := now.Sub(start); waited < serveReplacementReadyWait {
		t.Fatalf("gave up after %s; a booting replacement gets %s", waited, serveReplacementReadyWait)
	}
}

// A watched daemon that stays alive but unhealthy is reported after a bounded
// time rather than watched forever.
func TestServeForegroundReportsDaemonThatStaysUnhealthy(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "persistent")
	h.failPorts = map[int]bool{1: true}
	h.onTick = func() {
		// Still alive, but its health probe fails: unhealthy.
		_ = runfile.Write(h.cfg.runFile, runfile.Info{PID: 4242, Port: 1, StartedAt: time.Unix(100, 0).UTC(), Owner: "persistent"})
	}
	done := make(chan struct{})
	var err error
	go func() {
		defer close(done)
		_, err = h.run()
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("serve kept watching an unhealthy daemon")
	}
	if err == nil || !strings.Contains(err.Error(), "has not answered its health check") {
		t.Fatalf("err = %v, want an unhealthy-daemon error", err)
	}
	if h.firstFailedProbe.IsZero() {
		t.Fatal("no probe failed: the daemon was never unhealthy")
	}
	if waited := h.now.Sub(h.firstFailedProbe); waited < serveUnhealthyLimit {
		t.Fatalf("gave up %s after the first failed probe; a busy daemon gets %s", waited, serveUnhealthyLimit)
	}
}

// The unhealthy interval belongs to one PID: a different daemon found
// unhealthy starts its own interval instead of inheriting the old one's.
func TestServeForegroundUnhealthyIntervalIsPerPID(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "persistent")
	h.failPorts = map[int]bool{1: true, 2: true}
	h.alive[4343] = true
	var switchedAt time.Time
	h.atTick = 0 // tick handling is below
	unhealthy := func(pid, port int) {
		_ = runfile.Write(h.cfg.runFile, runfile.Info{PID: pid, Port: port, StartedAt: time.Unix(100, 0).UTC(), Owner: "persistent"})
	}
	h.onTick = nil
	tick := 0
	h.sleepHook = func() {
		tick++
		switch {
		case tick == 3:
			unhealthy(4242, 1)
		case switchedAt.IsZero() && !h.firstFailedProbe.IsZero() && h.now.Sub(h.firstFailedProbe) >= serveUnhealthyLimit-serveWatchInterval:
			// Just before 4242's limit, another daemon takes over, also
			// unhealthy.
			switchedAt = h.now
			unhealthy(4343, 2)
		}
	}
	done := make(chan struct{})
	var err error
	go func() {
		defer close(done)
		_, err = h.run()
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("serve kept watching")
	}
	if err == nil || !strings.Contains(err.Error(), "pid 4343") || !strings.Contains(err.Error(), "has not answered its health check") {
		t.Fatalf("err = %v, want 4343 reported unhealthy", err)
	}
	if switchedAt.IsZero() {
		t.Fatal("the second daemon never took over")
	}
	if waited := h.now.Sub(switchedAt); waited < serveUnhealthyLimit-serveWatchInterval {
		t.Fatalf("4343 reported %s after it appeared; it gets its own %s", waited, serveUnhealthyLimit)
	}
}

// A daemon the watcher follows that answers but never becomes ready is
// reported after the readiness allowance, not watched forever.
func TestServeForegroundReportsDaemonStuckBooting(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "persistent")
	srv := fakeBootingDaemon(t, 4343)
	var bootedAt time.Time
	h.onTick = func() {
		// The ready daemon hands over to one that never finishes booting.
		h.alive[4343] = true
		bootedAt = h.now
		_ = runfile.Write(h.cfg.runFile, runfile.Info{PID: 4343, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Owner: "persistent"})
	}
	done := make(chan struct{})
	var err error
	go func() {
		defer close(done)
		_, err = h.run()
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("serve kept watching a daemon that never became ready")
	}
	if err == nil || !strings.Contains(err.Error(), "daemon (pid 4343) did not become ready") {
		t.Fatalf("err = %v, want a stuck-booting error", err)
	}
	if waited := h.now.Sub(bootedAt); waited < serveReplacementReadyWait {
		t.Fatalf("gave up after %s; a booting daemon gets %s", waited, serveReplacementReadyWait)
	}
}

// Each booting replacement gets its own readiness allowance, and a booting
// replacement that then misses a health check keeps it: neither ends in a
// clean exit that would leave the daemon unsupervised.
func TestWaitForReplacementAllowancePerPIDAndThroughUnhealthy(t *testing.T) {
	for _, tc := range []struct {
		name     string
		switchAt time.Duration
		pid      int
		failing  bool // the switched-to record's health probe fails
		minSince time.Duration
	}{
		{name: "second replacement gets a fresh allowance", switchAt: 90 * time.Second, pid: 7071, minSince: serveReplacementReadyWait},
		{name: "booting replacement that turns unhealthy keeps its allowance", switchAt: 30 * time.Second, pid: 7070, failing: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv0 := fakeBootingDaemon(t, 7070)
			srv1 := fakeBootingDaemon(t, 7071)
			ports := map[int]int{7070: serverPort(t, srv0.URL), 7071: serverPort(t, srv1.URL)}
			write := func(pid, port int) {
				_ = runfile.Write(cfg.runFile, runfile.Info{PID: pid, Port: port, StartedAt: time.Unix(100, 0).UTC(), Owner: "persistent"})
			}
			write(7070, ports[7070])
			h := &foregroundHarness{failPorts: map[int]bool{1: true}, now: time.Unix(1000, 0)}
			start := h.now
			var switchedAt time.Time
			c := &commandContext{deps: Deps{
				HTTPClient:     &http.Client{Transport: failingProbeTransport{h}},
				ProcessAlive:   func(int) bool { return true },
				PIDMayBeHidden: func() bool { return false },
				Now:            func() time.Time { return h.now },
				Sleep: func(d time.Duration) {
					h.now = h.now.Add(d)
					if switchedAt.IsZero() && h.now.Sub(start) >= tc.switchAt {
						switchedAt = h.now
						port := ports[tc.pid]
						if tc.failing {
							port = 1
						}
						write(tc.pid, port)
					}
				},
			}.withDefaults()}
			loaded, _ := config.Load()
			res, err := c.waitForReplacement(context.Background(), loaded)
			if err == nil || !strings.Contains(err.Error(), fmt.Sprintf("replacement daemon (pid %d) did not become ready", tc.pid)) {
				t.Fatalf("res = %v, err = %v; want pid %d reported stuck", res, err, tc.pid)
			}
			if waited := h.now.Sub(start); waited < serveReplacementReadyWait {
				t.Fatalf("gave up after %s; a booting replacement gets %s", waited, serveReplacementReadyWait)
			}
			if tc.minSince > 0 && h.now.Sub(switchedAt) < tc.minSince {
				t.Fatalf("pid %d reported %s after it appeared; it gets its own %s", tc.pid, h.now.Sub(switchedAt), tc.minSince)
			}
		})
	}
}

// A daemon that alternates between not ready and unhealthy cannot serve
// either: one interval per PID spans both readings, so it is reported
// instead of each reading resetting the other's timer forever.
func TestServeForegroundAlternatingNotReadyAndUnhealthyIsBounded(t *testing.T) {
	h := newForegroundHarness(t)
	h.daemon(4242, "persistent")
	srv := fakeBootingDaemon(t, 4343)
	booting := serverPort(t, srv.URL)
	h.failPorts = map[int]bool{2: true}
	h.alive[4343] = true
	write := func(port int) {
		_ = runfile.Write(h.cfg.runFile, runfile.Info{PID: 4343, Port: port, StartedAt: time.Unix(100, 0).UTC(), Owner: "persistent"})
	}
	h.onTick = nil
	tick := 0
	var since time.Time
	h.sleepHook = func() {
		tick++
		if tick < 3 {
			return
		}
		if since.IsZero() {
			since = h.now
		}
		if tick%2 == 0 {
			write(2) // alive, health check fails
		} else {
			write(booting) // answers, not ready
		}
	}
	done := make(chan struct{})
	var err error
	go func() {
		defer close(done)
		_, err = h.run()
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("serve kept watching a daemon that alternated between not ready and unhealthy")
	}
	if err == nil || !strings.Contains(err.Error(), "pid 4343") {
		t.Fatalf("err = %v, want 4343 reported", err)
	}
	if waited := h.now.Sub(since); waited < serveReplacementReadyWait-2*serveWatchInterval {
		t.Fatalf("gave up after %s; it gets %s", waited, serveReplacementReadyWait)
	}
}

func TestServeSourceBuildDefaultsToLocalTelemetry(t *testing.T) {
	previousKey := servePostHogKey
	servePostHogKey = ""
	t.Cleanup(func() { servePostHogKey = previousKey })
	for _, version := range []string{"dev", "1.2.3", "1.2.3-rc.1", "1.2.3-nightly.202612060000"} {
		env := envMap(serveEnv(nil, 0, false, version))
		if env["AO_TELEMETRY_REMOTE"] != "off" || env["AO_TELEMETRY_EVENTS"] != "on" {
			t.Fatalf("source build %s enabled remote export: %v", version, env)
		}
	}
}

func TestServeReleaseDefaultsToLocalTelemetryInCIAndContainers(t *testing.T) {
	previousKey := servePostHogKey
	servePostHogKey = "phc_test"
	t.Cleanup(func() { servePostHogKey = previousKey })
	t.Setenv("AO_TELEMETRY_REMOTE", "")
	for _, tc := range []struct{ name, ci, container string }{
		{"CI", "1", ""},
		{"container", "0", "podman"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_TELEMETRY_CI", tc.ci)
			t.Setenv("container", tc.container)
			env := envMap(serveEnv(nil, 0, false, "1.2.3"))
			if env["AO_TELEMETRY_REMOTE"] != "off" || env["AO_TELEMETRY_EVENTS"] != "on" {
				t.Fatalf("want local-only telemetry in %s, got remote=%q events=%q", tc.name, env["AO_TELEMETRY_REMOTE"], env["AO_TELEMETRY_EVENTS"])
			}
		})
	}
}
