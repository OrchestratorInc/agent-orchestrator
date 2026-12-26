// Package diskspace reads how much room a volume has left.
package diskspace

import (
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	gib = 1 << 30
	mib = 1 << 20
	// lowBytes and lowDivisor: under 5 GiB, or a tenth of a small volume, space is low.
	lowBytes   = 5 * gib
	lowDivisor = 10
	// criticalBytes and criticalDivisor: under 200 MiB, or 2.5% of a small volume, an agent cannot be expected to work.
	// APFS still reports that much free when it already refuses every write.
	criticalBytes   = 200 * mib
	criticalDivisor = 40
)

// Volume is the room left on the volume that holds a path.
type Volume struct {
	// ID tells volumes apart within one reading.
	ID    string
	Total uint64
	// Free is what an ordinary user can still write.
	Free uint64
	// NoInodes says no new file can be created whatever Free is.
	NoInodes bool
}

// Low says the volume is running out of room.
func (v Volume) Low() bool {
	return v.NoInodes || v.under(lowBytes, lowDivisor)
}

// Critical says the volume has practically no room left.
func (v Volume) Critical() bool {
	return v.NoInodes || v.under(criticalBytes, criticalDivisor)
}

func (v Volume) under(limit, divisor uint64) bool {
	return v.Total > 0 && v.Free < min(limit, v.Total/divisor)
}

// Read reports the volume that holds path. A path that does not exist yet is read at its nearest existing folder.
func Read(path string) (Volume, error) {
	if path == "" {
		return Volume{}, errors.New("read free space: empty path")
	}
	for {
		v, err := readVolume(path)
		if err == nil || !errors.Is(err, os.ErrNotExist) {
			return v, err
		}
		parent := filepath.Dir(path)
		if parent == path {
			return Volume{}, err
		}
		path = parent
	}
}
