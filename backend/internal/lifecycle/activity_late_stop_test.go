package lifecycle

import (
	"context"
	"errors"
	"sort"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// lateStopFixture is a working session whose hooks carry its current launch and
// native identity, stamped relative to base.
func lateStopFixture() (*Manager, *fakeStore, domain.SessionID, time.Time) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	base := time.Now().UTC().Truncate(time.Second)
	rec.Activity.LastActivityAt = base
	rec.FirstSignalAt = base
	st.sessions[rec.ID] = rec
	return m, st, rec.ID, base
}

func hookAt(base time.Time, state domain.ActivityState, event string, at time.Duration) ports.ActivitySignal {
	return ports.ActivitySignal{Valid: true, State: state, Event: event,
		LaunchID: "launch-current", AgentSessionID: "native-current", Timestamp: base.Add(at)}
}

func TestActivity_LateStopFromAnEarlierTurnDoesNotIdleARunningTurn(t *testing.T) {
	active, idle := domain.ActivityActive, domain.ActivityIdle
	for _, tc := range []struct {
		name  string
		hooks func(base time.Time) []ports.ActivitySignal
		want  domain.ActivityState
	}{{
		name: "turn 1's Stop arrives after turn 2's prompt",
		hooks: func(b time.Time) []ports.ActivitySignal {
			return []ports.ActivitySignal{hookAt(b, active, "user-prompt-submit", 49*time.Millisecond),
				hookAt(b, active, "user-prompt-submit", 147*time.Millisecond), hookAt(b, idle, "stop", 98*time.Millisecond)}
		},
		want: active,
	}, {
		name: "turn 2's own Stop still ends it",
		hooks: func(b time.Time) []ports.ActivitySignal {
			return []ports.ActivitySignal{hookAt(b, active, "user-prompt-submit", 49*time.Millisecond),
				hookAt(b, active, "user-prompt-submit", 147*time.Millisecond), hookAt(b, idle, "stop", 98*time.Millisecond),
				hookAt(b, idle, "stop", 200*time.Millisecond)}
		},
		want: idle,
	}, {
		name: "a StopFailure from the earlier turn is late too",
		hooks: func(b time.Time) []ports.ActivitySignal {
			return []ports.ActivitySignal{hookAt(b, active, "user-prompt-submit", 49*time.Millisecond),
				hookAt(b, active, "user-prompt-submit", 147*time.Millisecond), hookAt(b, idle, "stop-failure", 98*time.Millisecond)}
		},
		want: active,
	}, {
		name: "a Stop on time ends the turn",
		hooks: func(b time.Time) []ports.ActivitySignal {
			return []ports.ActivitySignal{hookAt(b, active, "user-prompt-submit", 49*time.Millisecond), hookAt(b, idle, "stop", 98*time.Millisecond)}
		},
		want: idle,
	}, {
		name: "an observer's later activity does not hold back a real Stop",
		hooks: func(b time.Time) []ports.ActivitySignal {
			return []ports.ActivitySignal{hookAt(b, active, "user-prompt-submit", 49*time.Millisecond),
				hookAt(b, active, "terminal-active", 120*time.Millisecond), hookAt(b, idle, "stop", 98*time.Millisecond)}
		},
		want: idle,
	}} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, id, base := lateStopFixture()
			for _, s := range tc.hooks(base) {
				if err := m.ApplyActivitySignal(ctx, id, s); err != nil {
					t.Fatal(err)
				}
			}
			got, _, err := st.GetSession(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if got.Activity.State != tc.want {
				t.Fatalf("activity = %s, want %s", got.Activity.State, tc.want)
			}
		})
	}
}

type failTerminationStore struct{ *fakeStore }

func (f failTerminationStore) UpdateSession(ctx context.Context, rec domain.SessionRecord) error {
	if rec.IsTerminated {
		return errors.New("disk full")
	}
	return f.fakeStore.UpdateSession(ctx, rec)
}

func TestActivity_FailedTerminationKeepsTheLateStopFence(t *testing.T) {
	_, st, id, base := lateStopFixture()
	m := New(failTerminationStore{st}, &fakeMessenger{})
	for _, s := range []ports.ActivitySignal{
		hookAt(base, domain.ActivityActive, "user-prompt-submit", 49*time.Millisecond),
		hookAt(base, domain.ActivityActive, "user-prompt-submit", 147*time.Millisecond),
	} {
		if err := m.ApplyActivitySignal(ctx, id, s); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.MarkTerminated(ctx, id); err == nil {
		t.Fatal("termination was stored; want the injected write failure")
	}
	if err := m.ApplyActivitySignal(ctx, id, hookAt(base, domain.ActivityIdle, "stop", 98*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	got, _, err := st.GetSession(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if got.IsTerminated || got.Activity.State != domain.ActivityActive {
		t.Fatalf("terminated=%v activity=%s, want a running session still active", got.IsTerminated, got.Activity.State)
	}
}

// Prompt and Stop hooks arrive in any order, each overtaken by up to three that
// fired after it.
func FuzzActivityFinalStateFollowsLatestHook(f *testing.F) {
	// In-order seeds only: the fuzzer has to find the late arrivals itself.
	f.Add([]byte{1, 10, 10, 10, 10, 0, 0, 0, 0}, false)
	f.Add([]byte{0, 5, 5, 0, 0}, true)
	f.Fuzz(func(t *testing.T, data []byte, lastRunning bool) {
		m, st, id, base := lateStopFixture()
		hooks := reorderedTurnHooks(base, data, lastRunning)
		last := hooks[0]
		for _, h := range hooks {
			if h.fired > last.fired {
				last = h
			}
			if err := m.ApplyActivitySignal(ctx, id, h.signal); err != nil {
				t.Fatal(err)
			}
		}
		got, _, err := st.GetSession(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if got.Activity.State != last.signal.State {
			arrival := make([]string, 0, len(hooks))
			for _, h := range hooks {
				arrival = append(arrival, h.signal.Event+"@"+h.signal.Timestamp.Sub(base).String())
			}
			t.Fatalf("arrival order %v: activity = %s, want %s (the last hook fired was %s@%s)",
				arrival, got.Activity.State, last.signal.State, last.signal.Event, last.signal.Timestamp.Sub(base))
		}
	})
}

type firedHook struct {
	signal ports.ActivitySignal
	fired  int // index in fire order
	arrive int // sort key for arrival order
}

// reorderedTurnHooks turns fuzz bytes into 1..4 sequential turns (a prompt, then
// a Stop, at strictly increasing fire times; the last turn may still be running)
// delivered in an order where any hook may land behind the next 1..3 hooks.
func reorderedTurnHooks(base time.Time, data []byte, lastRunning bool) []firedHook {
	next := func() int {
		if len(data) == 0 {
			return 0
		}
		b := data[0]
		data = data[1:]
		return int(b)
	}
	turns := 1 + next()%4
	var hooks []firedHook
	at := time.Duration(0)
	for i := 0; i < turns; i++ {
		at += time.Duration(1+next()%2000) * time.Millisecond
		hooks = append(hooks, firedHook{signal: hookAt(base, domain.ActivityActive, "user-prompt-submit", at)})
		if i == turns-1 && lastRunning {
			break
		}
		at += time.Duration(1+next()%2000) * time.Millisecond
		hooks = append(hooks, firedHook{signal: hookAt(base, domain.ActivityIdle, "stop", at)})
	}
	for i := range hooks {
		hooks[i].fired = i
		late := next() % 4
		hooks[i].arrive = 4 * (i + late) // lands after the `late` hooks fired next
		if late > 0 {
			hooks[i].arrive += 2
		}
	}
	sort.SliceStable(hooks, func(a, b int) bool { return hooks[a].arrive < hooks[b].arrive })
	return hooks
}

// claudeLateStopFixture is lateStopFixture as a Claude Code terminal session,
// whose turn ends pass through the subagent reducer, with its webhook events.
func claudeLateStopFixture(claude bool) (*Manager, *fakeStore, *fakeAgentEvents, domain.SessionID, time.Time) {
	st := newFakeStore()
	events := &fakeAgentEvents{}
	m := New(st, nil, WithAgentEvents(events))
	rec := working("mer-1")
	if claude {
		rec.Harness, rec.Mode = domain.HarnessClaudeCode, domain.SessionModeTUI
	}
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	base := time.Now().UTC().Truncate(time.Second)
	rec.Activity.LastActivityAt = base
	rec.FirstSignalAt = base
	st.sessions[rec.ID] = rec
	return m, st, events, rec.ID, base
}

// Turn 1's Stop reaches AO after turn 2's prompt and after turn 2 started a
// child. The subagent reducer must not hold it while the child runs and then
// release it when the child stops: turn 2 is still running.
func TestActivity_LateStopIsNotReleasedWhenALaterTurnsChildStops(t *testing.T) {
	m, st, _, id, base := claudeLateStopFixture(true)
	none := []string{}
	child := func(event string, at time.Duration) ports.ActivitySignal {
		s := hookAt(base, "", event, at)
		s.Valid, s.SubagentID = false, "child-1"
		return s
	}
	stop := hookAt(base, domain.ActivityIdle, "stop", 98*time.Millisecond)
	stop.RunningSubagentIDs = &none
	for _, step := range []struct {
		s    ports.ActivitySignal
		want domain.ActivityState
	}{
		{hookAt(base, domain.ActivityActive, "user-prompt-submit", 49*time.Millisecond), domain.ActivityActive},
		{hookAt(base, domain.ActivityActive, "user-prompt-submit", 147*time.Millisecond), domain.ActivityActive},
		{child("subagent-start", 160*time.Millisecond), domain.ActivityActive},
		{stop, domain.ActivityActive},
		{child("subagent-stop", 170*time.Millisecond), domain.ActivityActive},
	} {
		if err := m.ApplyActivitySignal(ctx, id, step.s); err != nil {
			t.Fatal(err)
		}
		if got := st.sessions[id].Activity.State; got != step.want {
			t.Fatalf("after %s@%v: state = %q, want %q", step.s.Event, step.s.Timestamp.Sub(base), got, step.want)
		}
	}
}

// A late Stop cannot change the state, but its turn did end: the webhook still
// hears of it once, at the Stop's own time, and turn 2's Stop is reported too.
func TestActivity_LateStopStillReportsItsTurnEnd(t *testing.T) {
	for _, claude := range []bool{false, true} {
		t.Run(map[bool]string{false: "plain", true: "claude with a subagent snapshot"}[claude], func(t *testing.T) {
			m, st, events, id, base := claudeLateStopFixture(claude)
			none := []string{}
			late := hookAt(base, domain.ActivityIdle, "stop", 98*time.Millisecond)
			own := hookAt(base, domain.ActivityIdle, "stop", 200*time.Millisecond)
			if claude {
				late.RunningSubagentIDs, own.RunningSubagentIDs = &none, &none
			}
			for _, s := range []ports.ActivitySignal{
				hookAt(base, domain.ActivityActive, "user-prompt-submit", 49*time.Millisecond),
				hookAt(base, domain.ActivityActive, "user-prompt-submit", 147*time.Millisecond),
				late,
			} {
				if err := m.ApplyActivitySignal(ctx, id, s); err != nil {
					t.Fatal(err)
				}
			}
			if got := st.sessions[id].Activity.State; got != domain.ActivityActive {
				t.Fatalf("after the late Stop: state = %q, want active", got)
			}
			if len(events.at) != 1 || !events.at[0].Equal(late.Timestamp) {
				t.Fatalf("turn ends after the late Stop = %v at %v, want one at %v", events.ends, events.at, late.Timestamp)
			}
			if err := m.ApplyActivitySignal(ctx, id, own); err != nil {
				t.Fatal(err)
			}
			if got := st.sessions[id].Activity.State; got != domain.ActivityIdle {
				t.Fatalf("after turn 2's Stop: state = %q, want idle", got)
			}
			if len(events.at) != 2 || !events.at[1].Equal(own.Timestamp) {
				t.Fatalf("turn ends = %v at %v, want the late Stop's and then turn 2's at %v", events.ends, events.at, own.Timestamp)
			}
		})
	}
}
