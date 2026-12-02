package lifecycle

import (
	"testing"
	"time"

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
			resolution := sig(domain.ActivityActive, "elicitation-resolved", "", "")
			resolution.Timestamp = rec.Activity.LastActivityAt.Add(time.Second)
			mustApply(t, m, "mer-1", resolution)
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

func TestQoderElicitationResolutionPreservesNewerDialog(t *testing.T) {
	m, st, _ := newManager()
	const id = domain.SessionID("mer-1")
	seedSignaled(st, id, domain.ActivityActive)
	rec := st.sessions[id]
	rec.Harness = domain.HarnessQoderCLI
	st.sessions[id] = rec

	dialog := sig(domain.ActivityWaitingInput, "notification", "", "")
	dialog.Timestamp = rec.Activity.LastActivityAt.Add(2 * time.Second)
	mustApply(t, m, id, dialog)
	if got := stateOf(st, id); got != domain.ActivityWaitingInput {
		t.Fatalf("dialog setup state = %s", got)
	}

	resolution := sig(domain.ActivityActive, "elicitation-resolved", "", "")
	for _, observed := range []time.Time{dialog.Timestamp.Add(-time.Second), dialog.Timestamp, {}} {
		resolution.Timestamp = observed
		mustApply(t, m, id, resolution)
		if got := st.sessions[id].Activity; got.State != domain.ActivityWaitingInput || !got.LastActivityAt.Equal(dialog.Timestamp) {
			t.Fatalf("resolution at %v changed newer dialog: %+v", observed, got)
		}
	}

	resolution.Timestamp = dialog.Timestamp.Add(time.Second)
	mustApply(t, m, id, resolution)
	if got := stateOf(st, id); got != domain.ActivityActive {
		t.Fatalf("current resolution state = %s, want active", got)
	}
}
