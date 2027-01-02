package activity

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/droid"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/goose"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// quietRuntime has a rendered viewport and counts the commands under the agent.
type quietRuntime struct {
	fakeRuntime
	rendered    string
	renderedErr error
	commands    int
	commandsErr error
}

func (r *quietRuntime) GetStyledOutput(context.Context, ports.RuntimeHandle, int) (string, error) {
	return r.rendered, r.renderedErr
}

func (r *quietRuntime) RunningWorkloadCommands(context.Context, ports.RuntimeHandle, ports.SupervisedProcessRef) (int, error) {
	return r.commands, r.commandsErr
}

// frozenScreen is a prompt left on screen after a turn ended without its Stop
// hook. Droid has no activity detector, so nothing here is parsed.
const frozenScreen = ">\n  ? for help · ctrl+c to exit"

func newQuietObserver(session domain.SessionRecord, sink *fakeSink, runtime outputReader, agent ports.Agent, clock *time.Time) *Observer {
	return New(fakeSessions{rows: []domain.SessionRecord{session}}, sink, runtime, fakeAgents{session.Harness: agent},
		Config{Clock: func() time.Time { return *clock }, Logger: testLogger()})
}

// pollEvery polls once per observer tick from start through end, running each
// first so a test can change the screen between ticks.
func pollEvery(t *testing.T, observer *Observer, clock *time.Time, start, end time.Time, each func(time.Time)) {
	t.Helper()
	for at := start; !at.After(end); at = at.Add(DefaultTickInterval) {
		*clock = at
		if each != nil {
			each(at)
		}
		if err := observer.Poll(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPollMovesFrozenTerminalWithoutDetectorToWaitingInput(t *testing.T) {
	start := time.Unix(500, 0).UTC()
	clock := start
	session := activeSession(start, domain.HarnessDroid)
	session.Revision = 7
	sink := &fakeSink{}
	observer := newQuietObserver(session, sink, &quietRuntime{rendered: frozenScreen}, droid.New(), &clock)

	pollEvery(t, observer, &clock, start, start.Add(quietAfter-DefaultTickInterval), nil)
	if len(sink.signals) != 0 {
		t.Fatalf("moved before the screen was quiet for %s: %+v", quietAfter, sink.signals)
	}
	pollEvery(t, observer, &clock, start.Add(quietAfter), start.Add(quietAfter), nil)
	if len(sink.signals) != 1 {
		t.Fatalf("signals = %+v, want one", sink.signals)
	}
	got := sink.signals[0]
	if !got.Valid || got.State != domain.ActivityWaitingInput || got.Event != "terminal-quiet" || !got.Timestamp.Equal(start.Add(quietAfter)) ||
		got.ExpectedRevision == nil || *got.ExpectedRevision != 7 || got.LaunchID != "launch-1" {
		t.Fatalf("signal = %+v", got)
	}
}

func TestPollKeepsAnimatedTerminalWithoutDetectorActive(t *testing.T) {
	start := time.Unix(500, 0).UTC()
	clock := start
	runtime := &quietRuntime{}
	sink := &fakeSink{}
	observer := newQuietObserver(activeSession(start, domain.HarnessDroid), sink, runtime, droid.New(), &clock)

	// A long turn with no hooks: only its timer moves.
	pollEvery(t, observer, &clock, start, start.Add(3*quietAfter), func(at time.Time) {
		runtime.rendered = fmt.Sprintf("⠋ Thinking… (%ds · esc to interrupt)\n>", int(at.Sub(start).Seconds())+180)
	})
	if len(sink.signals) != 0 {
		t.Fatalf("an animating turn left Working: %+v", sink.signals)
	}
}

func TestPollKeepsStillTerminalActiveWithoutTurnAnimation(t *testing.T) {
	start := time.Unix(500, 0).UTC()
	clock := start
	runtime := &quietRuntime{rendered: "( O)> explain the failing migration\n"}
	sink := &fakeSink{}
	observer := newQuietObserver(activeSession(start, domain.HarnessGoose), sink, runtime, goose.New(), &clock)

	// Goose is not a TurnAnimatingTerminal, so its screen may sit still through
	// a slow model reply and a quiet screen cannot tell that wait from a turn
	// that ended without its hook.
	pollEvery(t, observer, &clock, start, start.Add(3*quietAfter), nil)
	if len(sink.signals) != 0 {
		t.Fatalf("a still screen without turn animation left Working: %+v", sink.signals)
	}
}

func TestPollRestartsQuietWindowWhileACommandRuns(t *testing.T) {
	start := time.Unix(500, 0).UTC()
	clock := start
	runtime := &quietRuntime{rendered: frozenScreen, commands: 1}
	sink := &fakeSink{}
	observer := newQuietObserver(activeSession(start, domain.HarnessDroid), sink, runtime, droid.New(), &clock)

	// A silent test run under a TUI that draws nothing while it waits.
	lastBusy := start.Add(2 * quietAfter)
	pollEvery(t, observer, &clock, start, lastBusy, nil)
	runtime.commands = 0
	pollEvery(t, observer, &clock, lastBusy.Add(DefaultTickInterval), lastBusy.Add(quietAfter-DefaultTickInterval), nil)
	if len(sink.signals) != 0 {
		t.Fatalf("moved during or right after a running command: %+v", sink.signals)
	}
	pollEvery(t, observer, &clock, lastBusy.Add(quietAfter), lastBusy.Add(quietAfter), nil)
	if len(sink.signals) != 1 || sink.signals[0].State != domain.ActivityWaitingInput {
		t.Fatalf("signals = %+v, want waiting_input a full window after the command", sink.signals)
	}
}

func TestPollRestartsQuietWindowOnRelaunch(t *testing.T) {
	start := time.Unix(500, 0).UTC()
	clock := start
	session := activeSession(start, domain.HarnessDroid)
	sink := &fakeSink{}
	observer := newQuietObserver(session, sink, &quietRuntime{rendered: frozenScreen}, droid.New(), &clock)

	relaunch := start.Add(quietAfter - DefaultTickInterval)
	pollEvery(t, observer, &clock, start, relaunch.Add(-DefaultTickInterval), nil)
	session.Metadata.RuntimeLaunchID = "launch-2"
	observer.sessions = fakeSessions{rows: []domain.SessionRecord{session}}
	pollEvery(t, observer, &clock, relaunch, relaunch.Add(quietAfter-DefaultTickInterval), nil)
	if len(sink.signals) != 0 {
		t.Fatalf("a relaunched agent inherited the old screen's quiet time: %+v", sink.signals)
	}
	pollEvery(t, observer, &clock, relaunch.Add(quietAfter), relaunch.Add(quietAfter), nil)
	if len(sink.signals) != 1 || sink.signals[0].LaunchID != "launch-2" {
		t.Fatalf("signals = %+v, want one for launch-2", sink.signals)
	}
}

func TestPollNeverMovesTerminalWithoutDetectorOnMissingEvidence(t *testing.T) {
	for _, tc := range []struct {
		name    string
		session func(*domain.SessionRecord)
		runtime outputReader
	}{
		{"running commands unknown", nil, &quietRuntime{rendered: frozenScreen, commandsErr: errors.New("exact supervisor is not running")}},
		{"runtime cannot count commands", nil, &renderedRuntime{rendered: frozenScreen}},
		{"blank screen", nil, &quietRuntime{rendered: " \n\n"}},
		{"styled blank screen", nil, &quietRuntime{rendered: "\x1b[0m   \n\x1b[2K\x1b]0;droid\x07"}},
		{"rendered capture failed", nil, &quietRuntime{fakeRuntime: fakeRuntime{output: frozenScreen}, renderedErr: errors.New("capture failed")}},
		// Its raw tail leaves out the unterminated line a spinner redraws on.
		{"detached host without rendered capture", nil, &quietRuntime{fakeRuntime: fakeRuntime{output: frozenScreen}, renderedErr: ports.ErrStyledTerminalOutputUnavailable}},
		{"chat session", func(s *domain.SessionRecord) { s.Mode = domain.SessionModeChat }, &quietRuntime{rendered: frozenScreen}},
		{"already waiting on the user", func(s *domain.SessionRecord) { s.Activity.State = domain.ActivityWaitingInput }, &quietRuntime{rendered: frozenScreen}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Unix(500, 0).UTC()
			clock := start
			session := activeSession(start, domain.HarnessDroid)
			if tc.session != nil {
				tc.session(&session)
			}
			sink := &fakeSink{}
			observer := newQuietObserver(session, sink, tc.runtime, droid.New(), &clock)
			pollEvery(t, observer, &clock, start, start.Add(2*quietAfter), nil)
			if len(sink.signals) != 0 {
				t.Fatalf("moved without evidence: %+v", sink.signals)
			}
		})
	}
}

// agyFrames returns Antigravity CLI 1.3.4 frames, as in agy's inspector tests.
func agyFrames() (idle, working, approval, draft string) {
	rule := strings.Repeat("─", 60)
	model := "                     Gemini 3.8 Flash · medium"
	idle = strings.Join([]string{rule, ">", rule, "? for shortcuts" + model}, "\n")
	working = strings.Join([]string{"⡿  Generating...", rule, ">", rule, "esc to cancel" + model}, "\n")
	approval = strings.Join([]string{rule, "Run this command?", "> 1. Yes, run command", "  4. No, cancel", "  ↑/↓ Navigate · tab Amend", "esc to cancel" + model}, "\n")
	draft = strings.Join([]string{rule, "> retry the migration", rule, model}, "\n")
	return idle, working, approval, draft
}

func TestPollReadsRenderedSurfaceOfInspectorAdapters(t *testing.T) {
	idle, working, approval, draft := agyFrames()
	for _, tc := range []struct {
		name    string
		runtime outputReader
		state   domain.ActivityState
		event   string
		after   time.Duration
	}{
		{"idle composer after Esc", &quietRuntime{rendered: idle}, domain.ActivityIdle, "terminal-idle", DefaultTickInterval},
		{"approval dialog", &quietRuntime{rendered: approval}, domain.ActivityWaitingInput, "terminal-waiting-input", 0},
		{"working frame never goes quiet", &quietRuntime{rendered: working}, "", "", 0},
		// agy is not a TurnAnimatingTerminal, so a frame its inspector cannot
		// read is no evidence, however long it stays.
		{"unrecognized frame never goes quiet", &quietRuntime{rendered: draft}, "", "", 0},
		// Antigravity's raw stream never forms a composer, so it is not evidence,
		// even unchanged with no command running.
		{"raw output never moves the session", &quietRuntime{fakeRuntime: fakeRuntime{output: idle}, renderedErr: ports.ErrStyledTerminalOutputUnavailable}, "", "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Unix(500, 0).UTC()
			clock := start
			sink := &fakeSink{}
			observer := newQuietObserver(activeSession(start, domain.HarnessAgy), sink, tc.runtime, agy.New(), &clock)
			pollEvery(t, observer, &clock, start, start.Add(quietAfter), nil)
			if tc.state == "" {
				if len(sink.signals) != 0 {
					t.Fatalf("signals = %+v, want none", sink.signals)
				}
				return
			}
			if len(sink.signals) == 0 {
				t.Fatal("no signal")
			}
			got := sink.signals[0]
			if got.State != tc.state || got.Event != tc.event || !got.Timestamp.Equal(start.Add(tc.after)) {
				t.Fatalf("first signal = %+v, want %s/%s at +%s", got, tc.state, tc.event, tc.after)
			}
		})
	}
}

// An idle frame moves the session only when the next poll reads idle again and
// no command runs, so one misread frame mid-turn cannot let auto-review or
// update-when-idle act.
func TestPollConfirmsInspectorIdleFrame(t *testing.T) {
	idle, working, _, _ := agyFrames()
	for _, tc := range []struct {
		name    string
		runtime *quietRuntime
		frames  []string
		want    int
	}{
		{"two idle polls in a row", &quietRuntime{}, []string{idle, idle}, 1},
		{"one idle poll", &quietRuntime{}, []string{idle}, 0},
		{"a working frame between idle polls", &quietRuntime{}, []string{idle, working, idle}, 0},
		{"a command running", &quietRuntime{commands: 1}, []string{idle, idle, idle}, 0},
		{"running commands unknown", &quietRuntime{commandsErr: errors.New("exact supervisor is not running")}, []string{idle, idle, idle}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Unix(500, 0).UTC()
			clock := start
			sink := &fakeSink{}
			observer := newQuietObserver(activeSession(start, domain.HarnessAgy), sink, tc.runtime, agy.New(), &clock)
			end := start.Add(time.Duration(len(tc.frames)-1) * DefaultTickInterval)
			pollEvery(t, observer, &clock, start, end, func(at time.Time) {
				tc.runtime.rendered = tc.frames[at.Sub(start)/DefaultTickInterval]
			})
			if len(sink.signals) != tc.want {
				t.Fatalf("signals = %+v, want %d", sink.signals, tc.want)
			}
			if tc.want == 1 && (sink.signals[0].State != domain.ActivityIdle || !sink.signals[0].Timestamp.Equal(end)) {
				t.Fatalf("signal = %+v, want idle at the second idle poll", sink.signals[0])
			}
		})
	}
}

func TestPollClearsWaitingInputFromInspectorIdleFrame(t *testing.T) {
	idle, working, approval, draft := agyFrames()
	for _, tc := range []struct {
		name   string
		screen string
		want   domain.ActivityState
	}{
		// An approval dialog closed without a hook leaves the idle composer.
		{"idle composer", idle, domain.ActivityIdle},
		{"dialog still open", approval, ""},
		{"working frame", working, ""},
		{"unrecognized frame is not quiet-checked", draft, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Unix(500, 0).UTC()
			clock := start
			session := activeSession(start, domain.HarnessAgy)
			session.Activity.State = domain.ActivityWaitingInput
			sink := &fakeSink{}
			observer := newQuietObserver(session, sink, &quietRuntime{rendered: tc.screen}, agy.New(), &clock)
			pollEvery(t, observer, &clock, start, start.Add(2*quietAfter), nil)
			if tc.want == "" {
				if len(sink.signals) != 0 {
					t.Fatalf("signals = %+v, want none", sink.signals)
				}
				return
			}
			if len(sink.signals) == 0 || sink.signals[0].State != tc.want || sink.signals[0].Event != "terminal-idle" {
				t.Fatalf("signals = %+v, want %s from terminal-idle", sink.signals, tc.want)
			}
		})
	}
}
