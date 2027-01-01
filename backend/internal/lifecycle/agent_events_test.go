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
	died  []domain.SessionID
}

func (f *fakeAgentEvents) SessionDied(rec domain.SessionRecord) { f.died = append(f.died, rec.ID) }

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
		{name: "an exit drops the held parent outcome", harness: domain.HarnessClaudeCode, want: "", steps: []step{
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "subagent-start", child: "child-1"},
			{event: "stop", state: domain.ActivityIdle},
			{event: "process-failed", state: domain.ActivityExited},
		}},
		{name: "a newer parent turn whose prompt was lost keeps both outcomes", harness: domain.HarnessCodex, want: "s-1:true,s-1:false", steps: []step{
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "subagent-start", child: "child-1"},
			{event: "stop-failure", state: domain.ActivityIdle},
			{event: "stop", state: domain.ActivityIdle},
			{event: "subagent-stop", child: "child-1"},
		}},
		{name: "a late newer parent completion after its child stopped is kept", harness: domain.HarnessCodex, want: "s-1:true,s-1:false", steps: []step{
			{event: "user-prompt-submit", state: domain.ActivityActive},
			{event: "subagent-start", child: "child-1"},
			{event: "stop-failure", state: domain.ActivityIdle},
			{event: "subagent-stop", child: "child-1"},
			{event: "stop", state: domain.ActivityIdle, after: -1500 * time.Millisecond},
			{event: "stop", state: domain.ActivityIdle, after: -2500 * time.Millisecond},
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
			// The phone's unread mark follows the same turn ends, held ones included.
			if len(st.replies) != len(events.ends) {
				t.Fatalf("replies = %v, want one per turn end %q", st.replies, tc.want)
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

func TestARuntimeThatDiesOnItsOwnIsReportedOnce(t *testing.T) {
	st := newFakeStore()
	events := &fakeAgentEvents{}
	m := New(st, nil, WithAgentEvents(events))
	st.sessions["s-1"] = domain.SessionRecord{ID: "s-1", ProjectID: "p", Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: time.Now().Add(-2 * time.Minute)}}
	for range 2 {
		if err := m.ApplyRuntimeObservation(ctx, "s-1", ports.RuntimeFacts{Runtime: ports.ProbeDead, Workload: ports.ProbeFailed}); err != nil {
			t.Fatal(err)
		}
	}
	if fmt.Sprint(events.died) != "[s-1]" || len(events.ends) != 0 || len(events.stops) != 0 {
		t.Fatalf("died = %v, ends = %v, stops = %v; want one death only", events.died, events.ends, events.stops)
	}
}

func TestAnAgentThatExitsOnItsOwnIsReportedOnceAsDied(t *testing.T) {
	for _, tc := range []struct {
		name, event string
		operation   bool
		want        string
	}{
		{name: "killed or crashed", event: "process-failed", want: "[s-1]"},
		{name: "exited cleanly", event: "process-exited", want: "[]"},
		{name: "stopped by an Orchestrator operation", event: "process-failed", operation: true, want: "[]"},
		{name: "chat provider died", event: "chat.controller.failed", want: "[s-1]"},
		{name: "chat controller closed", event: "chat.controller.stopped", want: "[]"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			events := &fakeAgentEvents{}
			m := New(st, nil, WithAgentEvents(events))
			m.SetSessionOperationGate(fixedSessionOperationGate(tc.operation))
			rec := domain.SessionRecord{ID: "s-1", ProjectID: "p", Mode: domain.SessionModeTUI,
				Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now().Add(-4 * time.Minute)}, Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch"}}
			signal := ports.ActivitySignal{Valid: true, State: domain.ActivityExited, Event: tc.event, LaunchID: "launch"}
			if strings.HasPrefix(tc.event, "chat.") {
				rec.Mode, rec.Metadata = domain.SessionModeChat, domain.SessionMetadata{ControllerGeneration: "gen"}
				signal.LaunchID, signal.ControllerGeneration = "", "gen"
			}
			st.sessions["s-1"] = rec
			for range 2 {
				signal.Timestamp = time.Now().Add(-3 * time.Minute)
				if err := m.ApplyActivitySignal(ctx, "s-1", signal); err != nil {
					t.Fatal(err)
				}
			}
			if err := m.ApplyRuntimeObservation(ctx, "s-1", ports.RuntimeFacts{Runtime: ports.ProbeDead, Workload: ports.ProbeDead, LaunchID: signal.LaunchID}); err != nil {
				t.Fatal(err)
			}
			if !st.sessions["s-1"].IsTerminated && !tc.operation {
				t.Fatal("the reaper did not end the session whose runtime died")
			}
			if got := fmt.Sprint(events.died); got != tc.want || len(events.ends) != 0 {
				t.Fatalf("died = %v, ends = %v; want died %s and no turn end", got, events.ends, tc.want)
			}
		})
	}
}

type fakeTurnRecorder struct {
	events   []string
	m        *Manager
	unlocked int
}

func (f *fakeTurnRecorder) TurnStarted(rec domain.SessionRecord, _ time.Time) {
	f.checkLocked()
	f.events = append(f.events, "start:"+string(rec.ID))
}

func (f *fakeTurnRecorder) TurnEnded(rec domain.SessionRecord, _ time.Time) {
	f.checkLocked()
	f.events = append(f.events, "end:"+string(rec.ID))
}

func (f *fakeTurnRecorder) checkLocked() {
	if f.m != nil && f.m.mu.TryLock() {
		f.unlocked++
		f.m.mu.Unlock()
	}
}

func TestTurnRecorderHearsTurnsButNotAPermissionPause(t *testing.T) {
	st := newFakeStore()
	turns := &fakeTurnRecorder{}
	m := New(st, nil, WithTurnRecorder(turns))
	turns.m = m
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["s-1"] = domain.SessionRecord{ID: "s-1", ProjectID: "p", Kind: domain.KindWorker,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)}, FirstSignalAt: now.Add(-time.Hour)}
	var states []string
	for _, s := range []ports.ActivitySignal{
		{Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit"},
		{Valid: true, State: domain.ActivityWaitingInput, Event: "permission-request"},
		{Valid: true, State: domain.ActivityActive, Event: "permission-resolved"},
		{Valid: true, State: domain.ActivityIdle, Event: "stop"},
	} {
		now = now.Add(time.Second)
		if err := m.ApplyActivitySignal(ctx, "s-1", s); err != nil {
			t.Fatal(err)
		}
		states = append(states, string(st.sessions["s-1"].Activity.State))
	}
	if got := strings.Join(states, ","); got != "active,waiting_input,active,idle" {
		t.Fatalf("states = %q", got)
	}
	if got := strings.Join(turns.events, ","); got != "start:s-1,end:s-1" {
		t.Fatalf("turn events = %q, want one start and one end", got)
	}
	if turns.unlocked != 0 {
		t.Fatalf("%d turn events were recorded outside the activity commit lock", turns.unlocked)
	}
}

func TestOnlyCrashesEndAnExitedWorkerTurn(t *testing.T) {
	for _, event := range []string{"process-failed", "process-exited", "chat.controller.failed", "chat.controller.stopped"} {
		st := newFakeStore()
		turns := &fakeTurnRecorder{}
		m := New(st, nil, WithTurnRecorder(turns))
		turns.m = m
		st.sessions["s-1"] = domain.SessionRecord{ID: "s-1", Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityActive}}
		if err := m.ApplyActivitySignal(ctx, "s-1", ports.ActivitySignal{Valid: true, State: domain.ActivityExited, Event: event}); err != nil {
			t.Fatal(err)
		}
		if (len(turns.events) == 1) != strings.HasSuffix(event, "failed") {
			t.Errorf("%s: %v", event, turns.events)
		}
	}
}
