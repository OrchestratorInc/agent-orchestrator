package local

import (
	"bytes"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// The two external tools device support is built on. expo-device-hub streams
// simulator and emulator screens; agent-device drives them for agents. They
// are pinned: the injected agent instructions describe these versions, so an
// upgrade is a deliberate change, never a registry drift.
var (
	hubTool         = tool{pkg: "expo-device-hub", version: "0.22.1", entry: []string{"dist", "server", "cli.mjs"}}
	agentDeviceTool = tool{pkg: "agent-device", version: "0.21.36", entry: []string{"bin", "agent-device.mjs"}}
)

// installedSentinel is written only after npm exits 0. npm extracts files
// before it finishes, so an entry file alone does not prove a usable tree.
const installedSentinel = ".ao-installed"

type tool struct {
	pkg     string
	version string
	entry   []string
}

// refreshTimeout bounds replacing a working install: npm retries for over a
// minute when offline, and a hub restart has two minutes in all.
const refreshTimeout = 30 * time.Second

// home holds every install of t, whatever its version or lockfile.
func (t tool) home(root string) string {
	return filepath.Join(root, t.pkg)
}

// dir is where an install from lock goes. Another lockfile gets another
// directory, so an install never replaces files a running command still loads.
func (t tool) dir(root string, lock []byte) string {
	sum := sha256.Sum256(lock)
	return filepath.Join(t.home(root), t.version+"-lock-"+hex.EncodeToString(sum[:6]))
}

func (t tool) entryPath(dir string) string {
	return filepath.Join(append([]string{dir, "node_modules", t.pkg}, t.entry...)...)
}

func (t tool) installed(dir string) (bool, error) {
	for _, path := range []string{filepath.Join(dir, installedSentinel), t.entryPath(dir)} {
		if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
			return false, nil
		} else if err != nil {
			return false, err
		}
	}
	return true, nil
}

// installs lists the complete installs of t's version, newest first. Older
// builds of AO named the directory after the version alone. A read error is
// returned only when no complete install was found.
func (t tool) installs(root string, lock []byte) ([]string, error) {
	names := []string{t.version, filepath.Base(t.dir(root, lock))}
	entries, readErr := os.ReadDir(t.home(root))
	if errors.Is(readErr, fs.ErrNotExist) {
		return nil, nil
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), t.version+"-lock-") && !slices.Contains(names, entry.Name()) {
			names = append(names, entry.Name())
		}
	}
	var dirs []string
	for _, name := range names {
		dir := filepath.Join(t.home(root), name)
		complete, err := t.installed(dir)
		if complete {
			dirs = append(dirs, dir)
		} else if err != nil {
			readErr = err
		}
	}
	if len(dirs) == 0 && readErr != nil {
		return nil, errors.Errorf("read %s installs: %w", t.pkg, readErr)
	}
	slices.SortStableFunc(dirs, func(a, b string) int { return installedAt(b).Compare(installedAt(a)) })
	return dirs, nil
}

func installedAt(dir string) time.Time {
	info, err := os.Stat(filepath.Join(dir, installedSentinel))
	if err != nil {
		return time.Time{}
	}
	return info.ModTime()
}

// ensureTool returns the directory of t's install made from the lockfile this
// build ships, installing it first if needed. When that fails and an install
// of the same version from another lockfile exists, it returns that one.
func ensureTool(ctx context.Context, log *slog.Logger, root, npm string, t tool) (string, error) {
	lock, err := toolLocks.ReadFile("locks/" + t.pkg + ".package-lock.json")
	if err != nil {
		return "", errors.Errorf("no lockfile for %s: %w", t.pkg, err)
	}
	installs, err := t.installs(root, lock)
	if err != nil {
		return "", err
	}
	dir := t.dir(root, lock)
	if slices.Contains(installs, dir) {
		return dir, nil
	}
	for _, install := range installs {
		if used, err := os.ReadFile(filepath.Join(install, "package-lock.json")); err == nil && bytes.Equal(used, lock) {
			return install, nil
		}
	}
	if len(installs) == 0 {
		return dir, installTool(ctx, dir, npm, t, lock)
	}
	refreshCtx, cancel := context.WithTimeout(ctx, refreshTimeout)
	defer cancel()
	if err := installTool(refreshCtx, dir, npm, t, lock, "--fetch-retries=0"); err != nil {
		if ctx.Err() != nil {
			return "", err
		}
		log.Warn("device tool dependencies not updated; using the installed ones", "tool", t.pkg, "version", t.version, "err", err)
		return installs[0], nil
	}
	log.Info("device tool dependencies updated", "tool", t.pkg, "version", t.version)
	return dir, nil
}

// installTool stages an install into a temporary sibling of dir and renames it
// into place, so a crash or a failed install never leaves a half-written one
// that looks installed.
func installTool(ctx context.Context, dir, npm string, t tool, lock []byte, npmArgs ...string) error {
	if err := os.MkdirAll(filepath.Dir(dir), 0o750); err != nil {
		return errors.Errorf("create %s tool dir: %w", t.pkg, err)
	}
	staging, err := os.MkdirTemp(filepath.Dir(dir), ".install-*")
	if err != nil {
		return errors.Errorf("stage %s install: %w", t.pkg, err)
	}
	defer func() { _ = os.RemoveAll(staging) }()
	// Installed from a lockfile shipped with AO (npm ci), so every machine gets
	// the same dependency tree, and without install scripts: none of the
	// locked packages has one.
	if err := writeToolManifest(staging, t, lock); err != nil {
		return err
	}
	// Run inside the staging dir: npm ci with --prefix reports the manifest
	// and lockfile out of sync.
	cmd := process.CommandContext(ctx, npm, append([]string{"ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"}, npmArgs...)...)
	process.ConfigureTreeCancellation(cmd)
	cmd.Dir = staging
	cmd.Env = append(os.Environ(), "npm_config_update_notifier=false")
	if out, runErr := cmd.CombinedOutput(); runErr != nil {
		return errors.Errorf("npm ci %s@%s: %w: %s", t.pkg, t.version, runErr, lastLines(string(out), 6))
	}
	if _, err := os.Stat(t.entryPath(staging)); err != nil {
		return errors.Errorf("npm ci %s@%s installed no entry script: %w", t.pkg, t.version, err)
	}
	if err := os.WriteFile(filepath.Join(staging, installedSentinel), []byte(t.version+"\n"), 0o600); err != nil {
		return errors.Errorf("mark %s installed: %w", t.pkg, err)
	}
	if err := os.RemoveAll(dir); err != nil {
		return errors.Errorf("replace %s install: %w", t.pkg, err)
	}
	if err := os.Rename(staging, dir); err != nil {
		return errors.Errorf("publish %s install: %w", t.pkg, err)
	}
	return nil
}

// toolLocks holds the lockfile each pinned tool installs from.
//
//go:embed locks/*.package-lock.json
var toolLocks embed.FS

// toolManifestName is the package name the lockfiles were made under.
const toolManifestName = "ao-device-tool"

// writeToolManifest writes the package.json and lockfile npm ci installs one
// tool from.
func writeToolManifest(dir string, t tool, lock []byte) error {
	manifest, err := json.MarshalIndent(map[string]any{
		"name":         toolManifestName,
		"private":      true,
		"dependencies": map[string]string{t.pkg: t.version},
	}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "package.json"), append(manifest, '\n'), 0o600); err != nil {
		return errors.Errorf("write %s manifest: %w", t.pkg, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "package-lock.json"), lock, 0o600); err != nil {
		return errors.Errorf("write %s lockfile: %w", t.pkg, err)
	}
	return nil
}

// writeAgentDeviceShim writes the launcher agents call as `agent-device`. It
// pins the installed version and AO's state directory, so the agent gets the
// version its instructions describe whatever is installed globally.
func writeAgentDeviceShim(path, nodePath, entryPath, stateDir string) error {
	if strings.ContainsAny(nodePath+entryPath+stateDir, "'\n") {
		return errors.New("agent-device shim paths must not contain quotes or newlines")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return errors.Errorf("create agent-device shim dir: %w", err)
	}
	script := "#!/bin/sh\n" +
		"# Written by AO: runs the pinned agent-device with AO's device state.\n" +
		"AGENT_DEVICE_STATE_DIR='" + stateDir + "'\n" +
		"AGENT_DEVICE_NO_UPDATE_NOTIFIER=1\n" +
		"export AGENT_DEVICE_STATE_DIR AGENT_DEVICE_NO_UPDATE_NOTIFIER\n" +
		"exec '" + nodePath + "' '" + entryPath + "' \"$@\"\n"
	return writeExecutable(path, script)
}

func lastLines(s string, n int) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// writeRevokedWrapper turns a lease's command into one that only says the
// session holds no device any more.
func writeRevokedWrapper(path string) error {
	script := "#!/bin/sh\n" +
		"# Written by AO: this session's device lease has ended.\n" +
		"echo 'This session has no device lease; run `ao device open` for a new one.' >&2\n" +
		"exit 1\n"
	return writeExecutable(path, script)
}

// writeSessionWrapper writes a session's session-wide command over its
// per-platform ones (see Provider.BindSessionCommand).
func writeSessionWrapper(path string, commands map[ports.DevicePlatform]string) error {
	for _, c := range commands {
		if strings.ContainsRune(c, '\n') {
			return errors.New("lease wrapper arguments must not contain newlines")
		}
	}
	if len(commands) == 1 {
		for _, c := range commands {
			return writeExecutable(path, "#!/bin/sh\n# Written by AO: this session's only device's command.\nexec "+shellQuote(c)+" \"$@\"\n")
		}
	}
	platforms := make([]string, 0, len(commands))
	for platform := range commands {
		platforms = append(platforms, string(platform))
	}
	sort.Strings(platforms)
	script := "#!/bin/sh\n# Written by AO: this session holds a device per platform.\n" +
		"echo 'This session has an iOS and an Android device. Run the command of the one you mean:' >&2\n"
	for _, platform := range platforms {
		script += "echo " + shellQuote("  "+platform+": "+commands[ports.DevicePlatform(platform)]) + " >&2\n"
	}
	return writeExecutable(path, script+"exit 2\n")
}

// Files next to a lease's command: the command touches leaseUsedFile on every
// run, and leaseAsleepFile marks a device shut down for going unused.
const (
	leaseUsedFile   = "used"
	leaseAsleepFile = "asleep"
)

// writeLeaseWrapper writes the command one lease's agent runs: the pinned
// agent-device with the lease's platform, device and session flags appended
// after the agent's own arguments (agent-device takes flags in any position).
// Each run records itself in leaseUsedFile, so a device the agent drives is
// never taken for unused. While leaseAsleepFile is there, the device was shut
// down for going unused: the command starts it again with `ao device open`
// and then runs itself afresh, since a restarted emulator comes back under a
// new serial and the open rewrites this command for it.
func writeLeaseWrapper(path, shim string, flags []string, aoCommand, sessionID string, platform ports.DevicePlatform) error {
	dir := filepath.Dir(path)
	for _, part := range append([]string{shim, path, aoCommand, sessionID, string(platform)}, flags...) {
		if strings.ContainsRune(part, '\n') {
			return errors.New("lease wrapper arguments must not contain newlines")
		}
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return errors.Errorf("create lease dir: %w", err)
	}
	quoted := make([]string, len(flags))
	for i, f := range flags {
		quoted[i] = shellQuote(f)
	}
	used, asleep := filepath.Join(dir, leaseUsedFile), filepath.Join(dir, leaseAsleepFile)
	// help and version take no device flags (agent-device rejects them there),
	// so they pass through unbound.
	script := "#!/bin/sh\n" +
		"# Written by AO: agent-device bound to one session's device.\n" +
		"case \"$1\" in help|--help|-h|version|--version) exec " + shellQuote(shim) + " \"$@\" ;; esac\n" +
		": > " + shellQuote(used) + " 2>/dev/null\n" +
		"if [ -e " + shellQuote(asleep) + " ]; then\n" +
		"  if [ -n \"$AO_DEVICE_WOKEN\" ]; then\n" +
		"    echo \"This session's device did not start again. Run \\`ao device open --platform " + string(platform) + "\\` to start it.\" >&2\n" +
		"    exit 1\n" +
		"  fi\n" +
		"  echo \"Starting this session's device again: it was shut down while unused.\" >&2\n" +
		"  AO_SESSION_ID=" + shellQuote(sessionID) + " " + shellQuote(aoCommand) + " device open --platform " + shellQuote(string(platform)) + " >/dev/null || exit 1\n" +
		"  AO_DEVICE_WOKEN=1 exec " + shellQuote(path) + " \"$@\"\n" +
		"fi\n" +
		"exec " + shellQuote(shim) + " \"$@\" " + strings.Join(quoted, " ") + "\n"
	return writeExecutable(path, script)
}

// shellQuote makes s one word for sh, whatever it holds (an apostrophe in
// /opt/Pat's build/ao included).
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// writeExecutable replaces a command in one step: the agent may be running the
// old one (a shell reads its script as it goes), and an edit in place would
// change it under that run.
func writeExecutable(path, script string) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(script), 0o755); err != nil { //nolint:gosec // The command must be executable by the agent.
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return errors.Join(err, os.Remove(tmp))
	}
	return nil
}
