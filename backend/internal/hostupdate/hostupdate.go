// Package hostupdate updates an Orchestrator host in place: a self-hosted
// service (systemd or launchd), or the desktop app that owns this daemon.
package hostupdate

import (
	"bytes"
	"context"
	"fmt"
	"html"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	updateUnit   = "ao-self-hosted-update.service"
	serviceUnit  = "ao-self-hosted.service"
	launchAgent  = "dev.aoagents.self-hosted"
	cliUnit      = "agent-orchestrator-serve.service"
	cliAgent     = "dev.agent-orchestrator.serve"
	updateLabel  = "dev.aoagents.self-hosted-update"
	installerRun = `set -euo pipefail
installer="$(mktemp)"
trap 'rm -f -- "$installer"' EXIT
curl -fsSL --retry 3 --connect-timeout 20 --max-time 120 "$1" -o "$installer"
# With --retry, curl on macOS 27 exits 0 after a failed download.
[[ -s "$installer" ]] || exit 1
shift
bash "$installer" "$@"`
	cliRun = installerRun + `
"$HOME/.ao/host/current/resources/daemon/ao" service install`
	replaceDaemon = `
if kill %[1]d 2>/dev/null; then
tries=0
while kill -0 %[1]d 2>/dev/null; do
if [[ $((tries += 1)) -gt 120 ]]; then echo "The old daemon did not stop." >&2; exit 1; fi
sleep 0.5
done
"$HOME/.ao/host/current/resources/daemon/ao" service install
fi`
	launchdLimit = `( sleep 1800; echo "The update took longer than 30 minutes." >&2; kill $$ ) &
`
	installerURL    = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/setup-self-hosted.sh"
	cliInstallerURL = "https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/install.sh"
)

var (
	savedEnv        = regexp.MustCompile(`Environment="(PATH|AO_PORT|AO_DATA_DIR|AO_RUN_FILE|AO_LOCAL_ONLY|DO_NOT_TRACK|AO_TELEMETRY_\w+)=((?:[^"\\]|\\.)*)"|<key>(PATH|AO_PORT|AO_DATA_DIR|AO_RUN_FILE|AO_LOCAL_ONLY|DO_NOT_TRACK|AO_TELEMETRY_\w+)</key>\s*<string>([^<]*)</string>`)
	systemdUnescape = strings.NewReplacer(`\\`, `\`, `\"`, `"`, `%%`, "%", `\n`, "\n", `\r`, "\r")
)

// Start refuses with these.
var (
	ErrUnsupported = errors.New("this host was not installed as a self-hosted service; update Orchestrator on that computer")
	ErrInProgress  = errors.New("an update is already running on this host")
	ErrNoCheck     = errors.New("this host installs the newest release of its channel and names no version first")
)

// State is the last update's progress.
type State string

// States of the last update.
const (
	StateIdle     State = "idle"
	StateUpdating State = "updating"
	StateFailed   State = "failed"
)

// Methods a host updates by.
const (
	MethodService = "service"
	MethodApp     = "app"
)

type kind string

const (
	kindSystemd kind = "systemd"
	kindLaunchd kind = "launchd"
	kindApp     kind = "app"
)

// Status is this host's version and its last update.
type Status struct {
	Version   string
	Supported bool
	Method    string
	State     State
	Error     string
}

type runner func(ctx context.Context, name string, args ...string) ([]byte, error)

// Updater reads and starts this host's update.
type Updater struct {
	mu       sync.Mutex
	lookupMu sync.Mutex
	lookup   func()
	version  string
	kind     kind
	root     string
	run      runner
	getenv   func(string) string
	cliFile  string

	app         AppControl
	resultPath  string
	restartWait time.Duration
	appRunning  bool
	appErr      string
	notApplied  string
}

// New picks how this host updates: through the desktop app that owns this
// daemon on macOS, or through the service setup-self-hosted.sh or
// `ao service install` installed.
func New(version, dataDir string, app AppControl) *Updater {
	u := &Updater{version: version, run: runCommand, getenv: os.Getenv}
	if runtime.GOOS == "darwin" && os.Getenv("AO_OWNER") == "app" && app != nil {
		u.kind, u.app, u.resultPath, u.restartWait = kindApp, app, filepath.Join(dataDir, resultFile), 2*time.Minute
		u.loadAppResult()
		return u
	}
	exe, err := os.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		return u
	}
	root := installRoot(exe)
	home, err := os.UserHomeDir()
	if root == "" || err != nil {
		return u
	}
	u.root = root
	units, agents := filepath.Join(home, ".config", "systemd", "user"), filepath.Join(home, "Library", "LaunchAgents")
	switch {
	case runtime.GOOS == "linux" && (runtime.GOARCH == "amd64" || runtime.GOARCH == "arm64") && onPath("systemd-run"):
		u.lookup = func() { u.detect(kindSystemd, filepath.Join(units, serviceUnit), filepath.Join(units, cliUnit)) }
	case runtime.GOOS == "darwin" && onPath("launchctl"):
		u.lookup = func() {
			u.detect(kindLaunchd, filepath.Join(agents, launchAgent+".plist"), filepath.Join(agents, cliAgent+".plist"))
		}
	}
	return u
}

// Off reports the version and offers no update.
func Off(version string) *Updater {
	return &Updater{version: version}
}

func (u *Updater) findService() {
	if u.kind == "" && u.lookup != nil {
		u.lookup()
	}
}

func (u *Updater) detect(manager kind, selfHosted, cli string) {
	switch {
	case exists(selfHosted):
		u.kind = manager
	case exists(cli) && u.defaultRoot() && u.getenv("AO_DATA_DIR") == "" && u.getenv("AO_RUN_FILE") == "":
		saved := savedServiceEnv(cli)
		if saved["AO_DATA_DIR"] == "" && saved["AO_RUN_FILE"] == "" {
			u.kind, u.cliFile = manager, cli
		}
	}
}

func installRoot(exe string) string {
	daemonDir := filepath.Dir(exe)
	resources := filepath.Dir(daemonDir)
	release := filepath.Dir(resources)
	releases := filepath.Dir(release)
	if filepath.Base(exe) != "ao" || filepath.Base(daemonDir) != "daemon" || filepath.Base(resources) != "resources" || filepath.Base(releases) != "releases" {
		return ""
	}
	return filepath.Dir(releases)
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func onPath(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

func runCommand(ctx context.Context, name string, args ...string) ([]byte, error) {
	out, err := process.CommandContext(ctx, name, args...).Output()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && len(bytes.TrimSpace(exitErr.Stderr)) > 0 {
		return out, errors.Errorf("%w: %s", err, bytes.TrimSpace(exitErr.Stderr))
	}
	return out, err
}

// Status reads the last update's state.
func (u *Updater) Status(ctx context.Context) Status {
	u.lookupMu.Lock()
	defer u.lookupMu.Unlock()
	u.findService()
	return u.status(ctx)
}

func (u *Updater) status(ctx context.Context) Status {
	status := Status{Version: u.version, Supported: u.kind != "", State: StateIdle}
	switch u.kind {
	case kindSystemd:
		status.Method = MethodService
		switch u.activeState(ctx) {
		case "active", "activating", "reloading", "deactivating":
			status.State = StateUpdating
		case "failed":
			status.State = StateFailed
			status.Error = u.lastLine(ctx)
		}
	case kindLaunchd:
		status.Method = MethodService
		status.State = u.launchdState(ctx)
		if status.State == StateFailed {
			status.Error = lastLogLine(u.logPath())
		}
	case kindApp:
		status.Method = MethodApp
		u.mu.Lock()
		switch {
		case u.appRunning:
			status.State = StateUpdating
		case u.appErr != "":
			status.State, status.Error = StateFailed, u.appErr
		}
		u.mu.Unlock()
	}
	return status
}

func (u *Updater) activeState(ctx context.Context) string {
	out, err := u.run(ctx, "systemctl", "--user", "show", "--property=ActiveState", "--value", updateUnit)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func (u *Updater) lastLine(ctx context.Context) string {
	invocation, err := u.run(ctx, "systemctl", "--user", "show", "--property=InvocationID", "--value", updateUnit)
	if err != nil || strings.TrimSpace(string(invocation)) == "" {
		return ""
	}
	out, err := u.run(ctx, "journalctl", "--user", "_SYSTEMD_INVOCATION_ID="+strings.TrimSpace(string(invocation)), "--lines=20", "--output=cat", "--no-pager")
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}

func launchdDomain() string { return "gui/" + strconv.Itoa(os.Getuid()) }

func (u *Updater) launchdState(ctx context.Context) State {
	out, err := u.run(ctx, "launchctl", "print", launchdDomain()+"/"+updateLabel)
	if err != nil {
		return StateIdle
	}
	state := StateIdle
	for _, line := range strings.Split(string(out), "\n") {
		key, value, ok := strings.Cut(strings.TrimPrefix(line, "\t"), " = ")
		if !ok || strings.HasPrefix(key, "\t") {
			continue
		}
		switch {
		case key == "state" && value == "running":
			return StateUpdating
		case key == "last exit code" && value != "0" && value != "(never exited)", key == "last terminating signal":
			state = StateFailed
		}
	}
	return state
}

func (u *Updater) logPath() string { return filepath.Join(u.root, "logs", "update.log") }

func lastLogLine(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}

// Start begins the update and returns once it is running. A desktop app host
// installs only version when one is given; a service host ignores it.
func (u *Updater) Start(ctx context.Context, version string) error {
	u.lookupMu.Lock()
	defer u.lookupMu.Unlock()
	u.findService()
	switch u.kind {
	case "":
		return ErrUnsupported
	case kindApp:
		return u.startApp(version)
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.status(ctx).State == StateUpdating {
		return ErrInProgress
	}
	if u.kind == kindLaunchd {
		return u.startLaunchd(ctx)
	}
	_, _ = u.run(ctx, "systemctl", "--user", "reset-failed", updateUnit)
	_, err := u.run(ctx, "systemd-run", u.startArgs()...)
	return err
}

func (u *Updater) startLaunchd(ctx context.Context) error {
	if err := os.MkdirAll(filepath.Dir(u.logPath()), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(u.logPath(), nil, 0o600); err != nil {
		return err
	}
	plist := filepath.Join(u.root, "update.plist")
	if err := os.WriteFile(plist, u.launchdPlist(), 0o600); err != nil {
		return err
	}
	_, _ = u.run(ctx, "launchctl", "bootout", launchdDomain()+"/"+updateLabel)
	_, err := u.run(ctx, "launchctl", "bootstrap", launchdDomain(), plist)
	return err
}

func (u *Updater) launchdPlist() []byte {
	var b bytes.Buffer
	text := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>` + updateLabel + `</string>
<key>ProgramArguments</key><array>`)
	for _, arg := range append([]string{"/bin/bash", "-c", launchdLimit + u.script(os.Getpid())}, u.installerArgs()...) {
		b.WriteString("<string>" + text(arg) + "</string>")
	}
	b.WriteString("</array>\n<key>EnvironmentVariables</key><dict>")
	for _, pair := range u.installerEnv() {
		name, value, _ := strings.Cut(pair, "=")
		b.WriteString("<key>" + text(name) + "</key><string>" + text(value) + "</string>")
	}
	b.WriteString("</dict>\n<key>RunAtLoad</key><true/>\n")
	b.WriteString("<key>StandardOutPath</key><string>" + text(u.logPath()) + "</string>\n")
	b.WriteString("<key>StandardErrorPath</key><string>" + text(u.logPath()) + "</string>\n</dict></plist>\n")
	return b.Bytes()
}

func (u *Updater) defaultRoot() bool {
	home := u.getenv("HOME")
	if home == "" {
		return false
	}
	want := filepath.Join(home, ".ao", "host")
	if resolved, err := filepath.EvalSymlinks(want); err == nil {
		want = resolved
	}
	return want == u.root
}

func savedServiceEnv(file string) map[string]string {
	env := map[string]string{}
	if file == "" {
		return env
	}
	data, _ := os.ReadFile(file)
	for _, match := range savedEnv.FindAllStringSubmatch(string(data), -1) {
		if match[1] != "" {
			env[match[1]] = systemdUnescape.Replace(match[2])
		} else {
			env[match[3]] = html.UnescapeString(match[4])
		}
	}
	delete(env, "AO_TELEMETRY_APP_VERSION")
	return env
}

func (u *Updater) installerEnv() []string {
	saved := savedServiceEnv(u.cliFile)
	for _, name := range []string{"PATH", "HOME", "AO_DATA_DIR", "AO_RUN_FILE", "AO_PORT"} {
		if value := u.getenv(name); value != "" && saved[name] == "" {
			saved[name] = value
		}
	}
	env := make([]string, 0, len(saved)+1)
	for _, name := range slices.Sorted(maps.Keys(saved)) {
		env = append(env, name+"="+saved[name])
	}
	if !u.defaultRoot() {
		env = append(env, "AO_HOST_INSTALL_DIR="+u.root)
	}
	return env
}

func (u *Updater) script(daemonPID int) string {
	if u.cliFile != "" {
		return cliRun + fmt.Sprintf(replaceDaemon, daemonPID)
	}
	return installerRun
}

func (u *Updater) installerArgs() []string {
	args := []string{"ao-host-update", installerURL, "--upgrade"}
	if u.cliFile != "" {
		args = []string{"ao-host-update", cliInstallerURL}
	}
	if strings.Contains(u.version, "-nightly.") {
		args = append(args, "--nightly")
	}
	return args
}

func (u *Updater) startArgs() []string {
	env := u.installerEnv()
	args := make([]string, 0, 4+len(env))
	args = append(args, "--user", "--unit="+updateUnit, "--description=Orchestrator self-hosted update", "--property=RuntimeMaxSec=30min")
	for _, pair := range env {
		args = append(args, "--setenv="+pair)
	}
	return slices.Concat(args, []string{"/bin/bash", "-c", u.script(os.Getpid())}, u.installerArgs())
}
