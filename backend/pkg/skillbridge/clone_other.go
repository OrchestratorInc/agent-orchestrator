//go:build !darwin && !linux

package skillbridge

import "github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

// defaultTotalBytes bounds one session's copies, which are full copies here.
const defaultTotalBytes = 64 << 20

func cloneFile(string, string) error { return errors.ErrUnsupported }
