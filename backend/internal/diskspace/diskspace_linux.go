package diskspace

import (
	"fmt"

	"golang.org/x/sys/unix"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func readVolume(path string) (Volume, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return Volume{}, errors.Errorf("read free space of %s: %w", path, err)
	}
	size := uint64(st.Bsize) //nolint:gosec // the kernel reports a positive block size.
	return Volume{
		ID:    fmt.Sprint(st.Fsid.Val, st.Blocks),
		Total: st.Blocks * size,
		Free:  st.Bavail * size,
		// A file system with no inode table (btrfs) reports zero files.
		NoInodes: st.Files > 0 && st.Ffree == 0,
	}, nil
}

// Reclaimable adds nothing: Linux has no space it frees by itself on demand.
func Reclaimable(_ string, v Volume) Volume { return v }
