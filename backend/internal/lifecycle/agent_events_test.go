package lifecycle

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakeAgentEvents struct{ ends []string }

func (f *fakeAgentEvents) TurnEnded(rec domain.SessionRecord, failed bool) {
	f.ends = append(f.ends, fmt.Sprintf("%s:%v", rec.ID, failed))
}

func (f *fakeAgentEvents) SessionStopped(domain.SessionRecord) {}

func TestTurnEndsReachTheWebhookOncePerIdleTransition(t *testing.T) {
	for _, tc := range []struct {
		event, generation, want string
	}{
		{event: "stop", want: "s-1:false"},
		{event: "post-agent", want: "s-1:false"},
		{event: "terminal-idle", want: "s-1:false"},
		{event: "stop-failure", want: "s-1:true"},
		{event: "chat.turn.completed", generation: "g1", want: "s-1:false"},
		{event: "chat.turn.failed", generation: "g1", want: "s-1:true"},
		{event: "chat.turn.interrupted", generation: "g1", want: ""},
		{event: "interrupt", want: ""},
		{event: "session-start", want: ""},
	} {
		t.Run(tc.event, func(t *testing.T) {
			st := newFakeStore()
			events := &fakeAgentEvents{}
			m := New(st, nil, WithAgentEvents(events))
			now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
			m.clock = func() time.Time { return now }
			rec := domain.SessionRecord{ID: "s-1", ProjectID: "p", Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now.Add(-time.Minute)}, FirstSignalAt: now.Add(-time.Hour)}
			if tc.generation != "" {
				rec.Mode = domain.SessionModeChat
				rec.Metadata.ControllerGeneration = tc.generation
			}
			st.sessions["s-1"] = rec
			for range 2 {
				if err := m.ApplyActivitySignal(ctx, "s-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle, Event: tc.event, ControllerGeneration: tc.generation}); err != nil {
					t.Fatal(err)
				}
			}
			if got := strings.Join(events.ends, ","); got != tc.want {
				t.Fatalf("turn ends = %q, want %q", got, tc.want)
			}
		})
	}
}
