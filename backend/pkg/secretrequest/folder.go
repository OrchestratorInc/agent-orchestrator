package secretrequest

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
)

const (
	maxValueBytes = 64 << 10
	fileLifetime  = 24 * time.Hour
	sweepInterval = time.Hour
)

// ValidValue reports whether value can be saved as a secret.
func ValidValue(value string) bool {
	return strings.TrimSpace(value) != "" && len(value) <= maxValueBytes
}

// Folder is the path of a private folder of secret files.
type Folder string

// Save writes value to a file only this user can read and returns its path.
func (f Folder) Save(name, value string) (string, error) {
	if err := os.MkdirAll(string(f), 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(string(f), 0o700); err != nil { //nolint:gosec // Directories need execute permission; access is owner-only.
		return "", err
	}
	path := filepath.Join(string(f), name)
	return path, harnessendpoint.WriteFileAtomic(path, []byte(value))
}

// Run deletes files older than 24 hours now and every hour until ctx ends.
func (f Folder) Run(ctx context.Context, log *slog.Logger) {
	ticker := time.NewTicker(sweepInterval)
	defer ticker.Stop()
	for {
		f.sweep(time.Now(), log)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (f Folder) sweep(now time.Time, log *slog.Logger) {
	entries, err := os.ReadDir(string(f))
	if err != nil {
		return
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() || now.Sub(info.ModTime()) <= fileLifetime {
			continue
		}
		if err := os.Remove(filepath.Join(string(f), entry.Name())); err != nil {
			log.Warn("expired secret file could not be deleted", "error", err)
		}
	}
}
