package daemon

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"golang.org/x/mod/semver"

	"github.com/aoagents/agent-orchestrator/backend/internal/hostinstall"
)

// adoptHostInstall makes a released desktop app's ao the owner of the ao
// command and retires the headless host install.
func adoptHostInstall(ctx context.Context, version, dataDir string) error {
	home, err := os.UserHomeDir()
	if err != nil || runtime.GOOS == "windows" || os.Getenv("AO_OWNER") == "" || os.Getenv("AO_APPIMAGE") != "" ||
		!semver.IsValid("v"+version) || strings.HasSuffix(version, "-dev") || dataDir != filepath.Join(home, ".ao", "data") {
		return nil
	}
	exe, err := os.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		return err
	}
	if strings.Contains(exe, "/AppTranslocation/") || strings.HasPrefix(exe, "/Volumes/") {
		return nil
	}
	_, err = hostinstall.Adopt(ctx, home, exe, version, hostinstall.Mapped)
	return err
}
