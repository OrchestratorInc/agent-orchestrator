package lifecycle

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakeAgentEvents struct {
	ends  []string
	at    []time.Time
	stops []domain.SessionID
}

func (f *fakeAgentEvents) TurnEnded(rec domain.SessionRecord, failed bool) {
	f.ends = append(f.ends, fmt.Sprintf("%s:%v", rec.ID, failed))
	f.at = append(f.at, rec.Activity.LastActivityAt)
}

func (f *fakeAgentEvents) SessionStopped(rec domain.SessionRecord) {
	f.stops = append(f.stops, rec.ID)
}

func TestTurnEndsReachTheWebhookOncePerIdleTransition(t *testing.T) {
	for _, tc := range []struct {
		event, generation, child, want string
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
		{event: "subagent-stop", child: "child-1", want: ""},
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
				if err := m.ApplyActivitySignal(ctx, "s-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle, Event: tc.event, ControllerGeneration: tc.generation, SubagentID: tc.child}); err != nil {
					t.Fatal(err)
				}
			}
			if got := strings.Join(events.ends, ","); got != tc.want {
				t.Fatalf("turn ends = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestACompletionOnAnIdleRowIsReportedOnce(t *testing.T) {
	st := newFakeStore()
	events := &fakeAgentEvents{}
	m := New(st, nil, WithAgentEvents(events))
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["s-1"] = domain.SessionRecord{ID: "s-1", ProjectID: "p", Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}, FirstSignalAt: now.Add(-time.Hour),
		Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch", AgentSessionID: "native-1", AgentSessionIDLaunchID: "launch"}}
	signal := ports.ActivitySignal{Valid: true, State: domain.ActivityIdle, Event: "post-agent", LaunchID: "launch", AgentSessionID: "native-1", Timestamp: now}
	for range 2 {
		if err := m.ApplyActivitySignal(ctx, "s-1", signal); err != nil {
			t.Fatal(err)
		}
	}
	if got := strings.Join(events.ends, ","); got != "s-1:false" {
		t.Fatalf("turn ends = %q, want one finished turn", got)
	}
}

func TestOnlyTheTerminationAUserStopAppliesIsReported(t *testing.T) {
	st := newFakeStore()
	events := &fakeAgentEvents{}
	m := New(st, nil, WithAgentEvents(events))
	for _, id := range []domain.SessionID{"asked", "died"} {
		st.sessions[id] = domain.SessionRecord{ID: id, ProjectID: "p", Activity: domain.Activity{State: domain.ActivityActive}}
	}
	for range 2 {
		if err := m.MarkTerminated(ports.WithStopReport(ctx), "asked"); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.MarkTerminated(ctx, "died"); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(events.stops) != "[asked]" {
		t.Fatalf("stops = %v, want one for the asked stop", events.stops)
	}
}

func TestAParentTurnEndWaitsForItsChildren(t *testing.T) {
	type step struct {
		event, child string
		state        domain.ActivityState
		after        time.Duration
	}
	for _, tc := range []struct {
		name    string
		harness domain.AgentHarness
		steps   []step
		want    string
	}{
		{name: "a failed parent is failed once its child stops", harness: domain.HarnessClaudeCode, want: "s-1:true", steps: []step{
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "subagent-start", child: "child-1"},
			{event: "stop-failure", state: domain.ActivityIdle},
			{event: "subagent-stop", child: "child-1"},
		}},
		{name: "the next prompt flushes the failed parent", harness: domain.HarnessClaudeCode, want: "s-1:true,s-1:false", steps: []step{
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "subagent-start", child: "child-1"},
			{event: "stop-failure", state: domain.ActivityIdle},
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "stop", state: domain.ActivityIdle},
			{event: "subagent-stop", child: "child-1"},
		}},
		{name: "an expired child releases the failed parent", harness: domain.HarnessCodex, want: "s-1:true", steps: []step{
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "subagent-start", child: "child-1"},
			{event: "stop-failure", state: domain.ActivityIdle},
			{event: "terminal-idle", state: domain.ActivityIdle, after: subagentFactTTL},
		}},
		{name: "an expired resumed child is not a parent turn", harness: domain.HarnessCodex, want: "s-1:false", steps: []step{
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "subagent-start", child: "child-1"},
			{event: "subagent-stop", child: "child-1"},
			{event: "stop", state: domain.ActivityIdle},
			{event: "user-prompt-submit", child: "child-1", state: domain.ActivityActive},
			{event: "terminal-idle", state: domain.ActivityIdle, after: subagentFactTTL},
		}},
		{name: "a child-only turn is not a parent turn", harness: domain.HarnessCodex, want: "s-1:false", steps: []step{
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "subagent-start", child: "child-1"},
			{event: "subagent-start", child: "child-2"},
			{event: "stop", state: domain.ActivityIdle},
			{event: "terminal-idle", state: domain.ActivityIdle},
			{event: "subagent-stop", child: "child-1"},
			{event: "subagent-stop", child: "child-2"},
			{event: "user-prompt-submit", child: "child-2", state: domain.ActivityActive},
			{event: "subagent-stop", child: "child-2"},
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			start := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
			st.sessions["s-1"] = domain.SessionRecord{ID: "s-1", ProjectID: "p", Harness: tc.harness, Mode: domain.SessionModeTUI,
				Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: start}, Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch"}}
			events := &fakeAgentEvents{}
			m := New(st, nil, WithAgentEvents(events))
			for i, step := range tc.steps {
				if err := m.ApplyActivitySignal(ctx, "s-1", ports.ActivitySignal{Valid: step.state != "", State: step.state, Event: step.event, SubagentID: step.child,
					LaunchID: "launch", AgentSessionID: "native-root", Timestamp: start.Add(time.Duration(i+1)*time.Second + step.after)}); err != nil {
					t.Fatal(err)
				}
			}
			if got := strings.Join(events.ends, ","); got != tc.want {
				t.Fatalf("turn ends = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestAKimiFailureSurvivesARevisionMiss(t *testing.T) {
	st := &activityRevisionConflictStore{fakeStore: newFakeStore()}
	now := time.Unix(1_000, 0).UTC()
	st.sessions["s-1"] = domain.SessionRecord{ID: "s-1", Harness: domain.HarnessKimi, Mode: domain.SessionModeTUI,
		Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch", AgentSessionID: "kimi-1", AgentSessionIDLaunchID: "launch"}}
	events := &fakeAgentEvents{}
	m := New(st, nil, WithAgentEvents(events))
	m.clock = func() time.Time { return now }
	apply := func(signal ports.ActivitySignal) {
		t.Helper()
		now = now.Add(time.Second)
		signal.Valid, signal.LaunchID, signal.AgentSessionID, signal.Timestamp = signal.State != "", "launch", "kimi-1", now
		if err := m.ApplyActivitySignal(ctx, "s-1", signal); err != nil {
			t.Fatal(err)
		}
	}
	apply(ports.ActivitySignal{Event: "user-prompt-submit", State: domain.ActivityActive})
	apply(ports.ActivitySignal{Event: "subagent-start"})
	apply(ports.ActivitySignal{Event: "stop-failure", State: domain.ActivityIdle})
	st.conflictNext = true
	observed := st.sessions["s-1"].Revision
	apply(ports.ActivitySignal{Event: "terminal-idle", State: domain.ActivityIdle, ExpectedRevision: &observed})
	if got := st.sessions["s-1"].Activity.State; got != domain.ActivityActive {
		t.Fatalf("activity after the lost write = %q, want active", got)
	}
	apply(ports.ActivitySignal{Event: "terminal-idle", State: domain.ActivityIdle})
	if got := strings.Join(events.ends, ","); got != "s-1:true" {
		t.Fatalf("turn ends = %q, want the failed turn", got)
	}
}

func TestHeldParentOutcomesKeepTheirOwnTime(t *testing.T) {
	st := newFakeStore()
	start := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	st.sessions["s-1"] = domain.SessionRecord{ID: "s-1", ProjectID: "p", Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: start}, Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch"}}
	events := &fakeAgentEvents{}
	m := New(st, nil, WithAgentEvents(events))
	for i, step := range []struct {
		event, child string
		state        domain.ActivityState
	}{
		{event: "user-prompt-submit", state: domain.ActivityActive},
		{event: "subagent-start", child: "child-1"},
		{event: "stop-failure", state: domain.ActivityIdle},
		{event: "user-prompt-submit", state: domain.ActivityActive},
		{event: "stop-failure", state: domain.ActivityIdle},
		{event: "user-prompt-submit", state: domain.ActivityActive},
		{event: "stop", state: domain.ActivityIdle},
		{event: "subagent-stop", child: "child-1"},
	} {
		if err := m.ApplyActivitySignal(ctx, "s-1", ports.ActivitySignal{Valid: step.state != "", State: step.state, Event: step.event, SubagentID: step.child,
			LaunchID: "launch", AgentSessionID: "native-root", Timestamp: start.Add(time.Duration(i+1) * time.Second)}); err != nil {
			t.Fatal(err)
		}
	}
	if got := strings.Join(events.ends, ","); got != "s-1:true,s-1:true,s-1:false" {
		t.Fatalf("turn ends = %q, want two failed turns then the finished one", got)
	}
	for i, second := range []int{3, 5, 7} {
		if want := start.Add(time.Duration(second) * time.Second); !events.at[i].Equal(want) {
			t.Errorf("turn end %d at %v, want its own end at %v", i, events.at[i], want)
		}
	}
}
