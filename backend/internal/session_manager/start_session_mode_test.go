package sessionmanager

import (
	"context"
	"encoding/json"
	"os"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// The cloud control plane resolves a cloud session's interface with the same
// precedence, against the same cases (the control plane's internal/domain), so a change to
// either side fails the other's test until both agree.
func TestStartSessionModeMatchesTheSharedCases(t *testing.T) {
	raw, err := os.ReadFile("../../../contracts/session-start-interface.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Cases []struct {
			Kind      string `json:"kind"`
			Requested string `json:"requested"`
			Default   string `json:"default"`
			Want      string `json:"want"`
		} `json:"cases"`
		WithoutDefault struct {
			Local []struct {
				Kind      string `json:"kind"`
				Requested string `json:"requested"`
				Want      string `json:"want"`
			} `json:"local"`
		} `json:"withoutDefault"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	if len(fixture.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, tc := range fixture.Cases {
		got := startSessionMode(domain.SessionKind(tc.Kind), domain.SessionMode(tc.Requested), domain.SessionMode(tc.Default))
		if string(got) != tc.Want {
			t.Errorf("startSessionMode(%s, requested %q, default %q) = %q, want %q", tc.Kind, tc.Requested, tc.Default, got, tc.Want)
		}
	}
	// An unset default is the empty string here; orchestrators still start in
	// Chat (the cloud's rule for a create without one differs).
	if len(fixture.WithoutDefault.Local) == 0 {
		t.Fatal("no local cases without a default")
	}
	for _, tc := range fixture.WithoutDefault.Local {
		got := startSessionMode(domain.SessionKind(tc.Kind), domain.SessionMode(tc.Requested), "")
		if string(got) != tc.Want {
			t.Errorf("startSessionMode(%s, requested %q, no default) = %q, want %q", tc.Kind, tc.Requested, got, tc.Want)
		}
	}
}

func TestV2OrchestratorsAlwaysRunInChat(t *testing.T) {
	m := &Manager{}
	mode := domain.OrchestratorModeV2
	m.SetOrchestratorMode(func(context.Context) (domain.OrchestratorMode, error) { return mode, nil })
	ctx := context.Background()
	if got := m.resolveSessionMode(ctx, domain.KindOrchestrator, domain.SessionModeTUI); got != domain.SessionModeChat {
		t.Fatalf("V2 orchestrator asking for TUI = %q, want chat", got)
	}
	if got := m.resolveSessionMode(ctx, domain.KindWorker, domain.SessionModeTUI); got != domain.SessionModeTUI {
		t.Fatalf("V2 worker asking for TUI = %q, want its request kept", got)
	}
	mode = domain.OrchestratorModeV1
	if got := m.resolveSessionMode(ctx, domain.KindOrchestrator, domain.SessionModeTUI); got != domain.SessionModeTUI {
		t.Fatalf("V1 orchestrator asking for TUI = %q, want its request kept", got)
	}
}
