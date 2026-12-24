package pilotupdate

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

// Sys holds the system calls that apply uses. Tests replace them.
type Sys struct {
	GOOS   string
	Alive  func(pid int) bool
	Rename func(oldPath, newPath string) error
	Sleep  func(time.Duration)
	// Launch starts the desktop app again (Windows). It returns the PID, or 0
	// when the app started through a scheduled task.
	Launch func(ctx context.Context, r Relaunch) (int, error)
	// Close asks a program that the updater started to close. It does not
	// force it and does not stop its children, so chat hosts stay alive.
	Close func(ctx context.Context, pid int) error
	// RestartUnits restarts systemd user units in order (Linux).
	RestartUnits func(ctx context.Context, units []string) error
	// KillMode returns the KillMode of a systemd user unit (Linux).
	KillMode func(ctx context.Context, unit string) (string, error)
}

// ApplyOptions are the settings of apply and rollback.
type ApplyOptions struct {
	// AppDir is the desktop app folder. Default: <pilot>/desktop/app.
	AppDir string
	// Relaunch overrides relaunch.json. nil reads the file.
	Relaunch *Relaunch
	// AcceptChatResume lets a Linux apply go on when a unit does not keep chat
	// hosts alive. The chats then resume by native resume.
	AcceptChatResume bool
	StopTimeout      time.Duration // wait for the app and daemon to exit
	ReadyTimeout     time.Duration // wait for the new daemon to be ready
	Sys              Sys
}

// ApplyResult is the answer of Apply and Rollback.
type ApplyResult struct {
	SHA          string     `json:"sha"`
	Previous     string     `json:"previous,omitempty"`
	RolledBack   bool       `json:"rolledBack"`
	Versions     []string   `json:"versions,omitempty"`
	ChatsBefore  []ChatHost `json:"chatsBefore,omitempty"`
	ChatsAfter   []ChatHost `json:"chatsAfter,omitempty"`
	ChatsLost    []ChatHost `json:"chatsLost,omitempty"`
	FailedReason string     `json:"failedReason,omitempty"`
}

func (a *ApplyOptions) defaults(o Options) {
	if a.AppDir == "" {
		a.AppDir = filepath.Join(o.PilotDir, "desktop", "app")
	}
	if a.StopTimeout == 0 {
		a.StopTimeout = 120 * time.Second
	}
	if a.ReadyTimeout == 0 {
		a.ReadyTimeout = 120 * time.Second
	}
	s := &a.Sys
	if s.GOOS == "" {
		s.GOOS = runtime.GOOS
	}
	if s.Alive == nil {
		s.Alive = processalive.Alive
	}
	if s.Rename == nil {
		s.Rename = os.Rename
	}
	if s.Sleep == nil {
		s.Sleep = time.Sleep
	}
	if s.Launch == nil {
		s.Launch = func(ctx context.Context, r Relaunch) (int, error) {
			if r.Exe == "" {
				return 0, errorf("relaunch.json has no exe. The desktop app writes it before an update")
			}
			return startApp(r.Exe, r.Args, r.Dir, r.Env, append(cleanEnv(), r.envList()...))
		}
	}
	if s.Close == nil {
		s.Close = closeProgram
	}
	if s.RestartUnits == nil {
		s.RestartUnits = func(ctx context.Context, units []string) error {
			for _, u := range units {
				if _, err := RunCommand(ctx, Cmd{Name: "systemctl", Args: []string{"--user", "restart", u}}); err != nil {
					return err
				}
			}
			return nil
		}
	}
	if s.KillMode == nil {
		s.KillMode = func(ctx context.Context, unit string) (string, error) {
			return RunCommand(ctx, Cmd{Name: "systemctl", Args: []string{"--user", "show", "-p", "KillMode", "--value", unit}})
		}
	}
}

// GuardNotSession refuses to run from an agent session. An agent must not
// start an update: the update stops the daemon that the agent talks to.
func GuardNotSession(getenv func(string) string) error {
	for _, name := range []string{"AO_SESSION_ID", "AO_SHELL_TERMINAL"} {
		if getenv(name) != "" {
			return errorf("this command must not run from an agent session or an AO terminal (%s is set). Start it from the desktop or from a plain terminal", name)
		}
	}
	return nil
}

func (o Options) dataDir(r Relaunch) string {
	if d := r.Env["AO_DATA_DIR"]; d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".ao", "data")
}

// Apply installs the staged build. It replaces ao, ao-pilot and, when the
// staged build has one, the app folder, together. It then restarts the pilot
// and checks four versions. If anything fails after the swap, it puts the old
// files back.
func Apply(ctx context.Context, o Options, a ApplyOptions) (res ApplyResult, err error) {
	if err := o.defaults(); err != nil {
		return res, err
	}
	a.defaults(o)
	if err := os.MkdirAll(o.Root, 0o700); err != nil {
		return res, err
	}
	lock, err := datadirlock.Acquire(ctx, o.Root, 0)
	if err != nil {
		return res, errorf("another update is running: %w", err)
	}
	defer func() { _ = lock.Release() }()

	st, _ := ReadState(o.Root)
	if !st.UpdateReady || st.Staged == "" {
		return res, errorf("no staged build. Run `ao-pilot update build` first")
	}
	sha := st.Staged
	res.SHA = sha
	staging := o.stagingDir(sha)
	if _, ok := readManifest(staging); !ok {
		return res, errorf("the staged build %s has no manifest", short(sha))
	}
	if err := o.verifyStaged(ctx, filepath.Join(staging, "bin"), sha); err != nil {
		return res, err
	}
	previous := installedCommit(ctx, o)
	res.Previous = previous
	if previous != "" && SameCommit(previous, sha) {
		return res, errorf("%s is already installed", short(sha))
	}
	relaunch, err := a.relaunch(o)
	if err != nil {
		return res, err
	}
	if a.Sys.GOOS != "windows" && !a.AcceptChatResume {
		for _, u := range relaunch.Units {
			mode, kerr := a.Sys.KillMode(ctx, u)
			if kerr != nil {
				return res, errorf("cannot read KillMode of %s: %w", u, kerr)
			}
			if m := strings.TrimSpace(mode); m != "process" && m != "none" {
				return res, errorf("%s has KillMode=%s. A restart would stop the chat hosts. Set KillMode=process, or use --accept-chat-resume to let chats resume by native resume", u, m)
			}
		}
	}

	fail := func(e error) (ApplyResult, error) {
		res.FailedReason = e.Error()
		st.Phase, st.Message, st.UpdatedAt = "failed", e.Error(), o.Now()
		_ = WriteState(o.Root, st)
		return res, e
	}

	res.ChatsBefore = SnapshotChatHosts(o.dataDir(relaunch), a.Sys.Alive)
	if err := a.waitForExit(o, relaunch); err != nil {
		return fail(err)
	}

	swaps := o.planSwaps(a, staging, previous)
	j := Journal{SHA: sha, Previous: previous, Status: "swapping", At: o.Now(), Swaps: swaps}
	if err := writeJournal(o.Root, j); err != nil {
		return fail(err)
	}
	if _, err := swapIn(a.Sys.Rename, swaps); err != nil {
		j.Status = "rolledBack"
		_ = writeJournal(o.Root, j)
		return fail(err)
	}
	j.Status = "installed"
	_ = writeJournal(o.Root, j)

	versions, startedPID, err := o.restartAndCheck(ctx, a, relaunch, sha)
	if err != nil {
		res.RolledBack = true
		if rerr := o.rollbackJournal(ctx, a, relaunch, j, startedPID); rerr != nil {
			return fail(errorf("%w. The rollback also failed: %v", err, rerr))
		}
		return fail(errorf("%w. The old build is back", err))
	}
	res.Versions = versions
	res.ChatsAfter = SnapshotChatHosts(o.dataDir(relaunch), a.Sys.Alive)
	res.ChatsLost = LostChatHosts(res.ChatsBefore, res.ChatsAfter)
	for _, s := range swaps {
		pruneOld(s.Target, 2)
	}
	st.Phase, st.Current, st.UpdateReady, st.Staged, st.UpdatedAt = "installed", sha, false, "", o.Now()
	st.Message = "Installed " + short(sha) + "."
	if len(res.ChatsLost) > 0 {
		st.Message += " Chat hosts that stopped: " + chatList(res.ChatsLost) + "."
	}
	return res, WriteState(o.Root, st)
}

// Rollback puts the files of the last apply back and restarts the pilot.
func Rollback(ctx context.Context, o Options, a ApplyOptions) (ApplyResult, error) {
	var res ApplyResult
	if err := o.defaults(); err != nil {
		return res, err
	}
	a.defaults(o)
	if err := os.MkdirAll(o.Root, 0o700); err != nil {
		return res, err
	}
	lock, err := datadirlock.Acquire(ctx, o.Root, 0)
	if err != nil {
		return res, errorf("another update is running: %w", err)
	}
	defer func() { _ = lock.Release() }()
	j, err := readJournal(o.Root)
	if err != nil || j.Status != "installed" {
		return res, errNoJournal
	}
	relaunch, err := a.relaunch(o)
	if err != nil {
		return res, err
	}
	res.SHA, res.Previous, res.RolledBack = j.SHA, j.Previous, true
	if err := a.waitForExit(o, relaunch); err != nil {
		return res, err
	}
	if err := o.rollbackJournal(ctx, a, relaunch, j, 0); err != nil {
		return res, err
	}
	st, _ := ReadState(o.Root)
	st.Phase, st.Current, st.UpdatedAt, st.Message = "rolledBack", j.Previous, o.Now(), "Rolled back "+short(j.SHA)+"."
	return res, WriteState(o.Root, st)
}

func chatList(hs []ChatHost) string {
	var parts []string
	for _, h := range hs {
		parts = append(parts, h.SessionID)
	}
	return strings.Join(parts, ", ")
}

func (a ApplyOptions) relaunch(o Options) (Relaunch, error) {
	if a.Relaunch != nil {
		return *a.Relaunch, nil
	}
	return ReadRelaunch(o.Root)
}

// waitForExit waits until the app and the pilot daemon have exited. It never
// stops a process. On Linux the units restart the daemon, so it waits for
// nothing.
func (a ApplyOptions) waitForExit(o Options, r Relaunch) error {
	if a.Sys.GOOS != "windows" {
		return nil
	}
	pids := map[string]int{}
	if r.AppPID > 0 {
		pids["the desktop app"] = r.AppPID
	}
	if rf := r.Env["AO_RUN_FILE"]; rf != "" {
		if info, err := runfile.Read(rf); err == nil && info != nil && info.PID > 0 {
			pids["the pilot daemon"] = info.PID
		}
	}
	deadline := o.Now().Add(a.StopTimeout)
	for name, pid := range pids {
		for a.Sys.Alive(pid) {
			if !o.Now().Before(deadline) {
				return errorf("%s (pid %d) is still running. Close it and run the update again. The updater does not stop it", name, pid)
			}
			a.Sys.Sleep(500 * time.Millisecond)
		}
	}
	return nil
}

func (o Options) planSwaps(a ApplyOptions, staging, previous string) []Swap {
	var swaps []Swap
	for _, name := range []string{"ao", "ao-pilot"} {
		target := filepath.Join(o.BinDir, exeName(name))
		s := Swap{Target: target, Staged: filepath.Join(staging, "bin", exeName(name))}
		if _, err := os.Lstat(target); err == nil {
			s.Old = oldName(target, previous, o.Now())
		}
		swaps = append(swaps, s)
	}
	if appStaged := filepath.Join(staging, "app"); dirExists(appStaged) {
		s := Swap{Target: a.AppDir, Staged: appStaged}
		if dirExists(a.AppDir) {
			s.Old = oldName(a.AppDir, previous, o.Now())
		}
		swaps = append(swaps, s)
	}
	return swaps
}

func dirExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

// restartAndCheck restarts the pilot, waits for it to be ready and compares the
// versions. It returns the version lines that it compared.
func (o Options) restartAndCheck(ctx context.Context, a ApplyOptions, r Relaunch, sha string) ([]string, int, error) {
	pid, err := a.restart(ctx, r)
	if err != nil {
		return nil, pid, err
	}
	status, err := o.waitReady(ctx, a, r)
	if err != nil {
		return nil, pid, err
	}
	versions, err := o.checkVersions(ctx, a, status, sha)
	return versions, pid, err
}

// restart starts the pilot again. It returns the PID of an app that it
// started, or 0.
func (a ApplyOptions) restart(ctx context.Context, r Relaunch) (int, error) {
	if a.Sys.GOOS == "windows" {
		return a.Sys.Launch(ctx, r)
	}
	if len(r.Units) == 0 {
		return 0, errorf("relaunch.json lists no systemd units to restart")
	}
	return 0, a.Sys.RestartUnits(ctx, r.Units)
}

type daemonStatus struct {
	State          string `json:"state"`
	PID            int    `json:"pid"`
	ExecutablePath string `json:"executablePath"`
}

// waitReady polls `ao status --json` of the installed ao until the daemon is
// ready.
func (o Options) waitReady(ctx context.Context, a ApplyOptions, r Relaunch) (daemonStatus, error) {
	ao := filepath.Join(o.BinDir, exeName("ao"))
	deadline := o.Now().Add(a.ReadyTimeout)
	var last string
	for {
		out, err := o.Exec(ctx, Cmd{Name: ao, Args: []string{"status", "--json"}, Env: cleanEnv(r.envList()...)})
		if err == nil {
			var st daemonStatus
			if json.Unmarshal([]byte(out), &st) == nil {
				last = st.State
				if st.State == "ready" {
					return st, nil
				}
			}
		}
		if !o.Now().Before(deadline) {
			return daemonStatus{}, errorf("the pilot daemon was not ready in %s (last state %q)", a.ReadyTimeout, last)
		}
		select {
		case <-ctx.Done():
			return daemonStatus{}, ctx.Err()
		default:
		}
		a.Sys.Sleep(time.Second)
	}
}

// checkVersions compares the version of ao, ao-pilot, the daemon in the app
// folder and the daemon that runs now. All must name the target commit. A new
// app with an old bin CLI must fail here.
func (o Options) checkVersions(ctx context.Context, a ApplyOptions, st daemonStatus, sha string) ([]string, error) {
	type probe struct{ label, path string }
	probes := []probe{
		{"bin/ao", filepath.Join(o.BinDir, exeName("ao"))},
		{"bin/ao-pilot", filepath.Join(o.BinDir, exeName("ao-pilot"))},
	}
	if dirExists(a.AppDir) {
		d := findBundledDaemon(a.AppDir)
		if d == "" {
			return nil, errorf("the app folder %s holds no bundled daemon, so its version cannot be checked", a.AppDir)
		}
		probes = append(probes, probe{"app daemon", d})
	}
	if st.ExecutablePath == "" {
		return nil, errorf("the running daemon does not report its executable, so its version cannot be checked")
	}
	probes = append(probes, probe{"running daemon", st.ExecutablePath})
	var lines []string
	for _, p := range probes {
		out, err := o.Exec(ctx, Cmd{Name: p.path, Args: []string{"version"}, Env: cleanEnv()})
		if err != nil {
			return lines, errorf("%s does not run: %w", p.label, err)
		}
		lines = append(lines, p.label+": "+out)
		if got := CommitOf(out); !SameCommit(got, sha) {
			return lines, errorf("%s names commit %q, not %s", p.label, got, short(sha))
		}
	}
	return lines, nil
}

// findBundledDaemon returns the ao binary that the app carries in a folder
// named daemon. It looks a few levels deep.
func findBundledDaemon(appDir string) string {
	name := exeName("ao")
	var found string
	_ = filepath.WalkDir(appDir, func(path string, d os.DirEntry, err error) error {
		if err != nil || found != "" {
			return filepath.SkipDir
		}
		if rel, rerr := filepath.Rel(appDir, path); rerr == nil && strings.Count(rel, string(filepath.Separator)) > 6 {
			return filepath.SkipDir
		}
		if !d.IsDir() && d.Name() == name && filepath.Base(filepath.Dir(path)) == "daemon" {
			found = path
		}
		return nil
	})
	return found
}

// rollbackJournal undoes the swaps, restarts and waits for the old daemon.
// startedPID is an app that this apply started. It must close first, because it
// holds the files. The updater asks it to close and does not force it.
func (o Options) rollbackJournal(ctx context.Context, a ApplyOptions, r Relaunch, j Journal, startedPID int) error {
	if startedPID > 0 && a.Sys.GOOS == "windows" {
		// An app that already exited needs no close request.
		if a.Sys.Alive(startedPID) {
			if err := a.Sys.Close(ctx, startedPID); err != nil {
				return errorf("cannot ask the new app (pid %d) to close: %w", startedPID, err)
			}
		}
		r.AppPID = startedPID
	}
	if err := a.waitForExit(o, r); err != nil {
		return err
	}
	if err := undoSwaps(a.Sys.Rename, j.Swaps); err != nil {
		return err
	}
	j.Status = "rolledBack"
	_ = writeJournal(o.Root, j)
	if _, err := a.restart(ctx, r); err != nil {
		return err
	}
	if _, err := o.waitReady(ctx, a, r); err != nil {
		return errorf("the old build does not become ready: %w", err)
	}
	return nil
}

var _ = errors.New
