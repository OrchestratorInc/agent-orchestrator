package lifecycle

import (
	"sort"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Hooks post from their own processes and are stamped when they fire, so a
// turn's user-prompt-submit can reach AO after the Stop that ended it (#6686,
// fixed in 811fa4f4e4). Whatever order a run of turns' hooks arrives in, once
// every hook has arrived the session must read as the hook that fired last.
// Here only prompt hooks arrive late; each may be overtaken by up to three
// hooks that fired after it. The input under testdata/fuzz is the one the
// fuzzer found on the parent of 811fa4f4e4.
func FuzzActivityLatePromptCannotUndoLaterStop(f *testing.F) {
	// In-order seeds only: the fuzzer has to find the late arrival itself.
	f.Add([]byte{1, 10, 10, 10, 10, 0, 0, 0, 0}, false)
	f.Add([]byte{0, 5, 5, 0, 0}, true)
	f.Fuzz(func(t *testing.T, data []byte, lastRunning bool) {
		m, st, _ := newManager()
		rec := working("mer-1")
		rec.Metadata.RuntimeLaunchID = "launch-current"
		rec.Metadata.AgentSessionID = "native-current"
		rec.Metadata.AgentSessionIDLaunchID = "launch-current"
		base := time.Now().UTC().Truncate(time.Second)
		rec.Activity.LastActivityAt = base
		rec.FirstSignalAt = base
		st.sessions[rec.ID] = rec

		hooks := latePromptHooks(base, data, lastRunning)
		last := hooks[0]
		for _, h := range hooks {
			if h.fired > last.fired {
				last = h
			}
			if err := m.ApplyActivitySignal(ctx, rec.ID, h.signal); err != nil {
				t.Fatal(err)
			}
		}
		got, _, err := st.GetSession(ctx, rec.ID)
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

type orderedHook struct {
	signal ports.ActivitySignal
	fired  int // index in fire order
	arrive int // sort key for arrival order
}

// latePromptHooks turns fuzz bytes into 1..4 sequential turns (a prompt, then a
// Stop, at strictly increasing fire times; the last turn may still be running)
// delivered in an order where a prompt hook may land behind the next 1..3 hooks.
func latePromptHooks(base time.Time, data []byte, lastRunning bool) []orderedHook {
	next := func() int {
		if len(data) == 0 {
			return 0
		}
		b := data[0]
		data = data[1:]
		return int(b)
	}
	signal := func(state domain.ActivityState, event string, at time.Duration) ports.ActivitySignal {
		return ports.ActivitySignal{Valid: true, State: state, Event: event,
			LaunchID: "launch-current", AgentSessionID: "native-current", Timestamp: base.Add(at)}
	}
	turns := 1 + next()%4
	var hooks []orderedHook
	at := time.Duration(0)
	for i := 0; i < turns; i++ {
		at += time.Duration(1+next()%2000) * time.Millisecond
		hooks = append(hooks, orderedHook{signal: signal(domain.ActivityActive, "user-prompt-submit", at)})
		if i == turns-1 && lastRunning {
			break
		}
		at += time.Duration(1+next()%2000) * time.Millisecond
		hooks = append(hooks, orderedHook{signal: signal(domain.ActivityIdle, "stop", at)})
	}
	for i := range hooks {
		hooks[i].fired = i
		late := 0
		if hooks[i].signal.Event == "user-prompt-submit" {
			late = next() % 4
		}
		hooks[i].arrive = 4 * (i + late) // lands after the `late` hooks fired next
		if late > 0 {
			hooks[i].arrive += 2
		}
	}
	sort.SliceStable(hooks, func(a, b int) bool { return hooks[a].arrive < hooks[b].arrive })
	return hooks
}
