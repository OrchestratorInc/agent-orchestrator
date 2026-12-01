package lifecycle

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestQoderElicitationResolutionOnlyContinuesWaitingTurn(t *testing.T) {
	for _, current := range []domain.ActivityState{domain.ActivityIdle, domain.ActivityWaitingInput, domain.ActivityBlocked} {
		t.Run(string(current), func(t *testing.T) {
			m, st, _ := newManager()
			seedSignaled(st, "mer-1", current)
			rec := st.sessions["mer-1"]
			rec.Harness = domain.HarnessQoderCLI
			st.sessions["mer-1"] = rec
			mustApply(t, m, "mer-1", sig(domain.ActivityActive, "elicitation-resolved", "", ""))
			want := current
			if current == domain.ActivityWaitingInput {
				want = domain.ActivityActive
			}
			if got := stateOf(st, "mer-1"); got != want {
				t.Fatalf("state after resolution = %s; want %s", got, want)
			}
		})
	}
}
