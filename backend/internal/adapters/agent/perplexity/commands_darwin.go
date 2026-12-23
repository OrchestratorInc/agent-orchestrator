//go:build darwin

package perplexity

import (
	"os"

	"golang.org/x/sys/unix"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

func localProcesses() ([]localProcess, error) {
	entries, err := unix.SysctlKinfoProcSlice("kern.proc.uid", os.Getuid())
	if err != nil {
		return nil, errors.Errorf("perplexity: list session commands: %w", err)
	}
	var processes []localProcess
	for i := range entries {
		pid := int(entries[i].Proc.P_pid)
		data, err := unix.SysctlRaw("kern.procargs2", pid)
		if err != nil {
			continue
		}
		if args, environ, ok := parseProcArgs(data); ok {
			processes = append(processes, localProcess{pid: pid, args: args, environ: environ})
		}
	}
	return processes, nil
}
