package diskspace

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func readVolume(path string) (Volume, error) {
	// GetDiskFreeSpaceEx answers for a folder, not a file.
	if info, err := os.Stat(path); err != nil {
		return Volume{}, errors.Errorf("read free space of %s: %w", path, err)
	} else if !info.IsDir() {
		path = filepath.Dir(path)
	}
	dir, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return Volume{}, errors.Errorf("read free space of %s: %w", path, err)
	}
	var available, total, free uint64
	if err := windows.GetDiskFreeSpaceEx(dir, &available, &total, &free); err != nil {
		return Volume{}, errors.Errorf("read free space of %s: %w", path, err)
	}
	return Volume{ID: strings.ToLower(filepath.VolumeName(path)), Total: total, Free: available}, nil
}

// Reclaimable adds nothing: Windows counts all it can free already.
func Reclaimable(_ string, v Volume) Volume { return v }
