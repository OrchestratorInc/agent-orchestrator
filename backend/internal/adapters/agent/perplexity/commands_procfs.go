//go:build !windows && !darwin

package perplexity

import (
	"os"
	"strconv"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func localProcesses() ([]localProcess, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, errors.Errorf("perplexity: list session commands: %w", err)
	}
	var processes []localProcess
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		if args, environ, ok := process.Inspect(pid); ok {
			processes = append(processes, localProcess{pid: pid, args: args, environ: environ})
		}
	}
	return processes, nil
}
