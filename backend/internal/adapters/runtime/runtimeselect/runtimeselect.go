// Package runtimeselect builds the terminal runtime for this platform: a
// detached PTY host per session on macOS, Linux and Windows.
package runtimeselect

import (
	"context"
	"runtime"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/runtime/conpty"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// handlePrefix is saved in front of macOS and Linux handles. An older version
// that opens the same data after a downgrade needs it to find the host.
const handlePrefix = "ptyhost-v1:"

// Runtime is the interface the daemon wires. It extends ports.Runtime
// (Create/Destroy/IsAlive) with the additional methods the daemon calls
// directly, including ports.Attacher (Attach) so the terminal layer can open a
// Stream against the runtime.
type Runtime interface {
	ports.Runtime // Create, Destroy, IsAlive
	ports.RuntimeChildInspector
	ports.RuntimeProcessRootInspector
	ports.FencedRuntimeProber
	ports.ExactSupervisedProcessInspector
	ports.SupervisedProcessRecordInspector
	ports.Attacher
	Interrupt(ctx context.Context, handle ports.RuntimeHandle) error
	SendInput(ctx context.Context, handle ports.RuntimeHandle, input string) error
	SendMessage(ctx context.Context, handle ports.RuntimeHandle, message string) error
	GetOutput(ctx context.Context, handle ports.RuntimeHandle, lines int) (string, error)
}

var _ Runtime = (*conpty.Runtime)(nil)

// New returns the platform runtime. runFilePath is this daemon instance's
// running.json path and scopes detached-host recovery to that AO instance.
func New(runFilePath string) Runtime {
	opts := conpty.Options{RunFilePath: runFilePath}
	if runtime.GOOS != "windows" {
		opts.HandlePrefix = handlePrefix
	}
	return conpty.New(opts)
}
