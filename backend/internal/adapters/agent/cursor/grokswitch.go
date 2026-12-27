package cursor

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/hookutil"
)

// grokSwitchMarker is written into the Windows launchers Cursor points at Grok.
const grokSwitchMarker = "cursor-agent-host-switch"

var releaseDate = regexp.MustCompile(`^\d{4}\.\d{2}\.\d{2}$`)

// skipGrokHandoffEnv is what Cursor sets when it restarts itself; without it, a
// switched Cursor CLI started in a terminal opens Grok instead.
const skipGrokHandoffEnv = "CURSOR_AGENT_SELF_RELAUNCH"

// KeepCursorRunning stops the Cursor CLI started with env from handing the
// terminal to Grok. It leaves the user's switch in place.
func KeepCursorRunning(env map[string]string) {
	env[skipGrokHandoffEnv] = "1"
}

// RunsGrok reports whether path is a cursor-agent command that the Cursor CLI
// has switched to Grok's unified build.
func RunsGrok(path string) bool {
	if target, err := os.Readlink(path); err == nil && isGrokBuildName(target) {
		return true
	}
	if target, err := filepath.EvalSymlinks(path); err == nil && isGrokBuildName(target) {
		return true
	}
	if runtime.GOOS != "windows" {
		return false
	}
	// While an agent runs, Cursor stages the switched launcher here and applies it at the next start.
	pending := filepath.Join(filepath.Dir(path), "versions", "pending-launchers", filepath.Base(path)+".pending")
	return hasGrokMarker(path) || hasGrokMarker(pending)
}

func hasGrokMarker(path string) bool {
	file, err := os.Open(path) //nolint:gosec // a Cursor launcher, read only for its marker.
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	head, err := io.ReadAll(io.LimitReader(file, 4096))
	return err == nil && strings.Contains(string(head), grokSwitchMarker)
}

func isGrokBuildName(path string) bool {
	name := strings.ToLower(filepath.Base(path))
	return strings.HasPrefix(name, "agent-host") || strings.HasPrefix(name, "grok")
}

// newestInstalledCursor finds the newest release in Cursor's own install
// folder, which stays there while its commands are switched to Grok.
func newestInstalledCursor() (string, bool) {
	root, launcher := cursorInstallRoot()
	if root == "" {
		return "", false
	}
	versions := filepath.Join(root, "versions")
	entries, err := os.ReadDir(versions)
	if err != nil {
		return "", false
	}
	newest, newestDate := "", ""
	var newestModified time.Time
	for _, entry := range entries {
		date, _, ok := strings.Cut(entry.Name(), "-")
		if !ok || !releaseDate.MatchString(date) || strings.HasSuffix(entry.Name(), ".new") || strings.HasSuffix(entry.Name(), ".previous") {
			continue
		}
		path := filepath.Join(versions, entry.Name(), launcher)
		info, err := entry.Info()
		if err != nil || !hookutil.IsExecutableFile(path) {
			continue
		}
		if date > newestDate || date == newestDate && info.ModTime().After(newestModified) {
			newest, newestDate, newestModified = path, date, info.ModTime()
		}
	}
	return newest, newest != ""
}

func cursorInstallRoot() (root, launcher string) {
	home, _ := os.UserHomeDir()
	if runtime.GOOS == "windows" {
		local := os.Getenv("LOCALAPPDATA")
		if local == "" && home != "" {
			local = filepath.Join(home, "AppData", "Local")
		}
		if local == "" {
			return "", ""
		}
		return filepath.Join(local, "cursor-agent"), "cursor-agent.cmd"
	}
	if home == "" {
		return "", ""
	}
	return filepath.Join(home, ".local", "share", "cursor-agent"), "cursor-agent"
}
