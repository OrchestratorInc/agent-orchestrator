//go:build !windows && !darwin

package perplexity

import (
	"os"
	"strconv"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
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
		args, argsErr := os.ReadFile("/proc/" + entry.Name() + "/cmdline")
		environ, environErr := os.ReadFile("/proc/" + entry.Name() + "/environ")
		if argsErr != nil || environErr != nil {
			continue
		}
		processes = append(processes, localProcess{pid: pid, args: nulFields(args), environ: nulFields(environ)})
	}
	return processes, nil
}
