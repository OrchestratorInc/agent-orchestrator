//go:build darwin

package perplexity

import (
	"os"

	"golang.org/x/sys/unix"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func localProcesses() ([]localProcess, error) {
	entries, err := unix.SysctlKinfoProcSlice("kern.proc.uid", os.Getuid())
	if err != nil {
		return nil, errors.Errorf("perplexity: list session commands: %w", err)
	}
	var processes []localProcess
	for i := range entries {
		pid := int(entries[i].Proc.P_pid)
		if args, environ, ok := process.Inspect(pid); ok {
			processes = append(processes, localProcess{pid: pid, args: args, environ: environ})
		}
	}
	return processes, nil
}
