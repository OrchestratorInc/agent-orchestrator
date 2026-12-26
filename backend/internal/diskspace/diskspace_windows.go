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
	return Volume{ID: volumeID(dir, path), Total: total, Free: available}, nil
}

// volumeID names the volume path is on, wherever it is mounted: under a letter, or in a folder of another volume.
func volumeID(dir *uint16, path string) string {
	root, name := make([]uint16, windows.MAX_LONG_PATH), make([]uint16, windows.MAX_PATH)
	if err := windows.GetVolumePathName(dir, &root[0], uint32(len(root))); err != nil {
		return strings.ToLower(filepath.VolumeName(path))
	}
	if err := windows.GetVolumeNameForVolumeMountPoint(&root[0], &name[0], uint32(len(name))); err != nil {
		// A network share has no volume name.
		return strings.ToLower(windows.UTF16ToString(root))
	}
	return strings.ToLower(windows.UTF16ToString(name))
}

// Reclaimable adds nothing: Windows counts all it can free already.
func Reclaimable(_ string, v Volume) Volume { return v }
