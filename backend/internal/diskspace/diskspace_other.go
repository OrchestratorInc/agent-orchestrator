//go:build !linux && !darwin && !windows

package diskspace

import "github.com/aoagents/agent-orchestrator/backend/internal/errors"

func readVolume(string) (Volume, error) {
	return Volume{}, errors.New("free space is not readable on this platform")
}

// Reclaimable adds nothing here.
func Reclaimable(_ string, v Volume) Volume { return v }
