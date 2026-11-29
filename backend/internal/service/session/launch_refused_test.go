package session

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// Break caught live: resuming a Hermes terminal session after Hermes moved to
// a release line newer than the terminal was checked against answered "check
// the daemon log", hiding the adapter's fix (use Chat, or install a qualified
// release). A LaunchRefusedError's fixed message reaches the user instead, on
// resume and on spawn, without the path or banner the log keeps.
func TestLaunchRefusedReachesUserOnResumeAndSpawn(t *testing.T) {
	const message = "This Hermes release is newer than the Hermes versions Orchestrator's terminal view has been checked against (v0.21, v0.22, v0.23). Use Chat for this session, or install a v0.23 release to use the terminal."
	refused := fmt.Errorf("hermes: /home/u/.local/bin/hermes: version banner %q: %w", "Hermes Agent v0.24.0", &ports.LaunchRefusedError{Message: message})

	resume := fmt.Errorf("resume agent mer-1: %w", &sessionmanager.RelaunchError{Step: "launch command", Err: fmt.Errorf("restore command: %w", refused)})
	spawn := fmt.Errorf("spawn mer-1: launch command: %w", fmt.Errorf("%w: %w", sessionmanager.ErrSpawnLaunchCommand, refused))
	for name, got := range map[string]error{"resume": mapSessionError(resume), "spawn": toSpawnAPIError(spawn)} {
		var apiErr *apierr.Error
		if !errors.As(got, &apiErr) || apiErr.Kind != apierr.KindConflict || apiErr.Code != "AGENT_LAUNCH_REFUSED" {
			t.Fatalf("%s: err = %#v, want conflict AGENT_LAUNCH_REFUSED", name, got)
		}
		if apiErr.Message != message || strings.Contains(apiErr.Message, "/home/u") {
			t.Fatalf("%s: message = %q, want the adapter's fixed text", name, apiErr.Message)
		}
	}

}
