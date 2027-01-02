package devices

import "github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

// Devices do not run on Windows yet.
func volumeSpace(string) (free, total int64, err error) {
	return 0, 0, errors.New("disk space is not read on Windows")
}
