package sessionimport

import (
	"os"
	"path/filepath"
	"strings"
)

// devinRoot resolves only session storage, leaving the native credential home
// unchanged. DEVIN_SESSIONS_DIR contains cli/sessions.db in this verified build.
func devinRoot(home string) string {
	if root := strings.TrimSpace(os.Getenv("DEVIN_SESSIONS_DIR")); root != "" {
		return root
	}
	if root := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); root != "" {
		return filepath.Join(root, "devin")
	}
	return filepath.Join(home, ".local", "share", "devin")
}
