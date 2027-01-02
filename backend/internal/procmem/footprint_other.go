//go:build !darwin

package procmem

import "github.com/aoagents/agent-orchestrator/backend/internal/errors"

// Footprint is read only on macOS; other platforms measure resident size.
func Footprint(int) (uint64, error) {
	return 0, errors.ErrUnsupported
}
