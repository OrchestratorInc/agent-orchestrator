package resourcestop

import "github.com/aoagents/agent-orchestrator/backend/internal/procmem"

func memoryCritical() bool {
	pressure, err := procmem.ReadPressure()
	return err == nil && pressure.Critical()
}
