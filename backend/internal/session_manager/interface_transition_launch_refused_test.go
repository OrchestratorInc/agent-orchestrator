package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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

// terminalRefusingAgent is installed, but its release is one the terminal
// refuses, like a Hermes line newer than the qualified ones.
type terminalRefusingAgent struct{ recordingAgent }

const terminalRefusedMessage = "This Hermes release is newer than the Hermes versions Orchestrator's terminal view has been checked against (v0.21, v0.22, v0.23). Use Chat for this session, or install a v0.23 release to use the terminal."

func (*terminalRefusingAgent) CheckTerminalLaunch(context.Context) error {
	return fmt.Errorf("hermes: /home/u/.local/bin/hermes: version banner %q: %w", "Hermes Agent v0.24.0", &ports.LaunchRefusedError{Message: terminalRefusedMessage})
}

// Break caught in review: a terminal switch to Hermes passed the preflight
// when the only install was on a newer line, stopped the source agent, had
// the Hermes launch refused and restored the source, showing the launcher
// path and banner. The preflight now refuses first, with the fixed message.
func TestTUISwitchToATerminalRefusedReleaseLeavesTheSourceRunning(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
	rec := mkLive("mer-1")
	rec.Harness, rec.Mode, rec.Kind = domain.HarnessClaudeCode, domain.SessionModeTUI, domain.KindWorker
	rec.Metadata.Branch, rec.Metadata.AgentSessionID = "branch", "source-native"
	rec.Activity.State = domain.ActivityIdle
	st.sessions[rec.ID] = rec
	runtime := &childProbeRuntime{fakeRuntime: &fakeRuntime{}, childAlive: true}
	m := New(Deps{Runtime: runtime, Agents: singleAgent{agent: &terminalRefusingAgent{}},
		Workspace: &fakeWorkspace{}, Store: &launchOptionsFakeStore{fakeStore: st}, Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st},
		LookPath: func(string) (string, error) { return "/bin/true", nil }})

	var refusal *domain.ProviderSwitchError
	err := m.SwitchTUIProvider(ctx, rec.ID, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessHermes})
	if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalUnavailable {
		t.Fatalf("switch = %v, want an unavailable refusal", err)
	}
	if refusal.Detail != terminalRefusedMessage {
		t.Fatalf("detail = %q, want the fixed message", refusal.Detail)
	}
	if runtime.destroyed != 0 || len(runtime.interrupts) != 0 || runtime.created != 0 {
		t.Fatalf("runtime destroyed=%d interrupts=%v created=%d; the source must not be touched", runtime.destroyed, runtime.interrupts, runtime.created)
	}
	if got := st.sessions[rec.ID].Harness; got != domain.HarnessClaudeCode {
		t.Fatalf("harness = %q, want the source agent kept", got)
	}
}

// terminalCheckAgent answers the terminal launch check with err.
type terminalCheckAgent struct {
	recordingAgent
	err error
}

func (a *terminalCheckAgent) CheckTerminalLaunch(context.Context) error { return a.err }

// The preflight refuses only a launch the adapter refused. A check that
// cannot answer (a slow first probe, a failed resolve) leaves the decision to
// the launch, like the binary check does.
func TestPreflightTUISwitchTargetTerminalLaunchCheck(t *testing.T) {
	refused := fmt.Errorf("hermes: /home/u/.local/bin/hermes: %w", &ports.LaunchRefusedError{Message: terminalRefusedMessage})
	for _, tc := range []struct {
		name    string
		err     error
		refuses bool
	}{
		{name: "refused", err: refused, refuses: true},
		{name: "cannot answer", err: fmt.Errorf("hermes: native identity check timed out: %w", context.DeadlineExceeded)},
		{name: "allowed", err: nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := preflightTUISwitchTarget(t.Context(), domain.HarnessHermes, &terminalCheckAgent{err: tc.err}, "")
			if !tc.refuses {
				if err != nil {
					t.Fatalf("preflight = %v, want nil", err)
				}
				return
			}
			var refusal *domain.ProviderSwitchError
			if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalUnavailable || refusal.Detail != terminalRefusedMessage {
				t.Fatalf("preflight = %v, want an unavailable refusal with the fixed message", err)
			}
			if !errors.Is(err, refused) {
				t.Fatalf("preflight cause = %v, want the adapter's error kept for the log", err)
			}
		})
	}
}
