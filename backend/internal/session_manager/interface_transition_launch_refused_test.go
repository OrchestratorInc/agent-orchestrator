package sessionmanager

import (
	"errors"
	"fmt"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A switch refused by the adapter shows its fixed message, not the launcher
// path and version banner the full error carries for the log.
func TestCauseDetailShowsLaunchRefusedMessage(t *testing.T) {
	const message = "This Hermes release is newer than the Hermes versions Orchestrator's terminal view has been checked against (v0.21, v0.22, v0.23). Use Chat for this session, or install a v0.23 release to use the terminal."
	refused := fmt.Errorf("prepare tui: hermes: /home/u/.local/bin/hermes: version banner %q: %w", "Hermes Agent v0.24.0", &ports.LaunchRefusedError{Message: message})
	if got := causeDetail(refused); got != message {
		t.Fatalf("causeDetail = %q, want the fixed message", got)
	}
	other := errors.New("tmux: no server running")
	if got := causeDetail(other); got != other.Error() {
		t.Fatalf("causeDetail(other) = %q, want the error text", got)
	}
}
