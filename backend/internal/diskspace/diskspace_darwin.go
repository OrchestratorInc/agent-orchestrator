package diskspace

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func readVolume(path string) (Volume, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return Volume{}, errors.Errorf("read free space of %s: %w", path, err)
	}
	size := uint64(st.Bsize)
	return Volume{
		ID:       fmt.Sprint(st.Fsid.Val, st.Blocks),
		Total:    st.Blocks * size,
		Free:     st.Bavail * size,
		NoInodes: st.Files > 0 && st.Ffree == 0,
	}, nil
}

const reclaimableScript = `function run(argv) {
ObjC.import('Foundation');
const v = Ref();
$.NSURL.fileURLWithPath(argv[0]).getResourceValueForKeyError(v, 'NSURLVolumeAvailableCapacityForImportantUsageKey', null);
return ObjC.unwrap(v[0]);
}`

// Reclaimable counts the space macOS frees by itself when a program needs it (purgeable space), which statfs leaves out.
// macOS answers it through Foundation only, so it starts a program: ask only when the plain reading is low.
func Reclaimable(path string, v Volume) Volume {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := aoprocess.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", reclaimableScript, path).Output()
	if err != nil {
		return v
	}
	if n, err := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64); err == nil && n <= v.Total {
		v.Free = max(v.Free, n)
	}
	return v
}
