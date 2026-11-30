package sessionmanager

import (
	"errors"
	"fmt"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/agentlaunch"
)

// A redacted error used to hide the adapter's failure cause, so the start was
// reported as "other". The cause is a fixed label, so it is kept.
func TestAgentStartCauseSurvivesRedaction(t *testing.T) {
	env := map[string]string{"API_KEY": "sk-very-secret"}
	for _, cause := range []string{"agent_error", "host_failed"} {
		original := fmt.Errorf("start agent: %w", adapterFailure{cause: cause, err: errors.New("rejected sk-very-secret")})
		redacted := agentlaunch.RedactError(original, env)
		if redacted.Error() == original.Error() {
			t.Fatal("the test error was not redacted")
		}
		if got := agentStartCause(redacted); got != cause {
			t.Errorf("agentStartCause(redacted) = %q, want %q", got, cause)
		}
		if got := agentStartCause(original); got != cause {
			t.Errorf("agentStartCause(original) = %q, want %q", got, cause)
		}
	}
	// No cause on the original: redaction must not invent one.
	redacted := agentlaunch.RedactError(errors.New("rejected sk-very-secret"), env)
	if got := agentStartCause(redacted); got != "other" {
		t.Errorf("agentStartCause = %q for an error with no adapter cause, want other", got)
	}
	if got := workspaceCause(redacted); got != "other" {
		t.Errorf("workspaceCause = %q for an error with no git cause, want other", got)
	}
}
