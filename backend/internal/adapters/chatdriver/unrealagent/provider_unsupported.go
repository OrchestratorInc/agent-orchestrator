//go:build !darwin && !linux

package unrealagent

import (
	"context"
	"io"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// RunProvider keeps the internal command linkable on platforms not supported
// by Unreal Agent's process primitives.
func RunProvider(context.Context, string, io.Reader, io.Writer) error {
	return errors.Errorf("%w: Unreal Agent supports macOS and Linux", ports.ErrChatDriverUnavailable)
}
