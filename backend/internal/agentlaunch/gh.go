package agentlaunch

import (
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const ghWrapperMarker = ".ao-gh-wrapper"

// PinGH adds only gh, never modifying the ao pin shared with Chat, reviewers
// and other shells. Do not advertise gh to an agent that doesn't have it.
func PinGH(env map[string]string, exe, dataDir string) error {
	path := env["PATH"]
	// A relative component (including an empty one) can resolve differently
	// in each command's working directory. Leave lookup to the shell.
	for _, dir := range filepath.SplitList(path) {
		if !filepath.IsAbs(dir) {
			return nil
		}
	}
	if _, err := RealGH(path); err != nil {
		return nil
	}
	if !filepath.IsAbs(dataDir) || !filepath.IsAbs(exe) || pinnedDirForExecutable(exe) == "" {
		return errors.New("gh fallback requires absolute data and ao paths")
	}
	sum := sha256.Sum256([]byte(exe))
	dir := filepath.Join(dataDir, "runtime", "gh-path", fmt.Sprintf("%x", sum[:16]))
	pinMu.Lock()
	defer pinMu.Unlock()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, ghWrapperMarker), nil, 0o600); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		if err := ensureExecutableAlias(dir, "gh.exe", exe, os.Link); err != nil {
			return err
		}
	} else {
		link := filepath.Join(dir, "gh")
		if target, err := os.Readlink(link); err != nil || target != exe {
			if err := swapSymlink(link, exe); err != nil {
				return err
			}
		}
	}
	prefix := dir + string(os.PathListSeparator)
	env["PATH"] = prefix + GHPath(path)
	if pin := env[EnvPathPin]; pin != "" {
		env[EnvPathPin] = prefix + GHPath(pin)
	}
	return nil
}

// RealGH resolves the next executable on the agent's effective PATH, skipping
// AO-owned wrapper directories (including those inherited from older launches).
func RealGH(path string) (string, error) {
	name := "gh"
	if runtime.GOOS == "windows" {
		name = "gh.exe"
	}
	for _, dir := range filepath.SplitList(path) {
		// Startup files can prepend relative entries after PinGH. Resolve
		// them in the command's working directory, in shell search order.
		if !filepath.IsAbs(dir) {
			absolute, err := filepath.Abs(dir)
			if err != nil {
				continue
			}
			dir = absolute
		}
		if _, err := os.Stat(filepath.Join(dir, ghWrapperMarker)); err == nil {
			continue
		}
		candidate := filepath.Join(dir, name)
		if resolved, err := exec.LookPath(candidate); err == nil {
			return resolved, nil
		}
	}
	return "", errors.New("ao gh: real gh executable not found on PATH")
}

// GHPath strips all managed aliases, including inherited ones. Keep the ao
// pin so a third-party gh wrapper can safely run other commands.
func GHPath(path string) string {
	parts := slices.DeleteFunc(filepath.SplitList(path), func(dir string) bool {
		_, err := os.Stat(filepath.Join(dir, ghWrapperMarker))
		return err == nil
	})
	return strings.Join(parts, string(os.PathListSeparator))
}
