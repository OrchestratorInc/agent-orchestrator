package sessionmanager

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func resumeMarked(t *testing.T, m *Manager, id domain.SessionID) bool {
	t.Helper()
	_, err := os.Stat(m.resumeAfterQuitPath(id))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return err == nil
}

// Only an agent stopped mid-turn is resumed after the next launch: one that
// had finished its turn or was waiting on a person stays as it was left, and
// loses a marker an earlier quit left behind. One session per manager: the
// quit stops sessions concurrently and the fakes are not synchronized.
func TestStopAgentsForQuitMarksOnlyMidTurnSessionsForResume(t *testing.T) {
	for state, want := range map[domain.ActivityState]bool{
		domain.ActivityActive: true, domain.ActivityIdle: false, domain.ActivityWaitingInput: false,
	} {
		t.Run(string(state), func(t *testing.T) {
			manager, store, runtime, _ := newManager()
			manager.dataDir = t.TempDir()
			store.sessions["mer-1"] = domain.SessionRecord{
				ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
				Activity: domain.Activity{State: state},
				Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-1", RuntimeHandleID: "pane-mer-1", RuntimeLaunchID: "launch-current"},
			}
			runtime.aliveByHandle = map[string]bool{"pane-mer-1": true}
			manager.SetShellTerminalCloser(&fakeShellTerminalCloser{})
			// An earlier quit's marker.
			if err := manager.noteResumeAfterQuit("mer-1"); err != nil {
				t.Fatal(err)
			}

			if err := manager.StopAgentsForQuit(context.Background()); err != nil {
				t.Fatal(err)
			}
			if got := resumeMarked(t, manager, "mer-1"); got != want {
				t.Fatalf("recorded for resume = %v, want %v", got, want)
			}
		})
	}
}

// The sweep starts the agent again first and only asks it to continue on a
// later pass, once it is back and idle, and asks once.
func TestResumeAfterQuitResumesThenAsksToContinueOnce(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	messenger := &fakeMessenger{}
	m, st, _ := newExitedResumeManagerWith(t, runtime, agent, messenger)
	if err := m.noteResumeAfterQuit("mer-1"); err != nil {
		t.Fatal(err)
	}

	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("after the first pass the agent is %q, want it resumed and idle", got)
	}
	if len(messenger.msgs) != 0 || !resumeMarked(t, m, "mer-1") {
		t.Fatalf("the first pass must only resume: msgs=%q", messenger.msgs)
	}

	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	if len(messenger.msgs) != 1 || !strings.Contains(messenger.msgs[0], "Pick up where you left off") {
		t.Fatalf("the second pass should ask the agent to continue once: %q", messenger.msgs)
	}
	if resumeMarked(t, m, "mer-1") {
		t.Fatal("the marker outlived the nudge")
	}

	if err := m.ResumeAfterQuit(ctx); err != nil || len(messenger.msgs) != 1 {
		t.Fatalf("a later pass nudged again: err=%v msgs=%q", err, messenger.msgs)
	}
}

func TestAnAutomaticStartGivesBackTheMessagesACutOffMoveTook(t *testing.T) {
	for kind, note := range map[domain.SessionKind]func(*Manager, domain.SessionID) error{
		domain.KindWorker: (*Manager).noteResumeAfterQuit, domain.KindOrchestrator: (*Manager).noteStartAfterRestart,
	} {
		messenger := &fakeMessenger{}
		m, st, _ := newExitedResumeManagerWith(t, &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}},
			supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}, messenger)
		rec := st.sessions["mer-1"]
		rec.Kind = kind
		st.sessions["mer-1"] = rec
		queue := movedQueue{Key: "cut", Messages: []domain.SessionTransferMessage{{Text: "first"}, {Text: "second"}}}
		if err := errors.Join(m.writeMovedQueue("mer-1", queue), note(m, "mer-1"), m.ResumeAfterQuit(ctx), m.WaitBackgroundWorkers(ctx)); err != nil {
			t.Fatal(err)
		}
		if len(messenger.msgs) != 2 || !strings.Contains(messenger.msgs[0], "first") || !strings.Contains(messenger.msgs[1], "second") {
			t.Fatalf("%s: the agent got %q, want both messages in order", kind, messenger.msgs)
		}
	}
}

// A session someone already got going, or one that is gone, is left alone.
func TestResumeAfterQuitLeavesSessionsAPersonAlreadyHas(t *testing.T) {
	for name, edit := range map[string]func(*domain.SessionRecord){
		"working":    func(rec *domain.SessionRecord) { rec.Activity.State = domain.ActivityActive },
		"asking":     func(rec *domain.SessionRecord) { rec.Activity.State = domain.ActivityWaitingInput },
		"terminated": func(rec *domain.SessionRecord) { rec.IsTerminated = true },
	} {
		t.Run(name, func(t *testing.T) {
			runtime := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}}
			agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
			messenger := &fakeMessenger{}
			m, st, _ := newExitedResumeManagerWith(t, runtime, agent, messenger)
			rec := st.sessions["mer-1"]
			edit(&rec)
			st.sessions["mer-1"] = rec
			if err := m.noteResumeAfterQuit("mer-1"); err != nil {
				t.Fatal(err)
			}
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			if resumeMarked(t, m, "mer-1") || len(messenger.msgs) != 0 || runtime.created != 0 {
				t.Fatalf("left behind marker=%v msgs=%q created=%d", resumeMarked(t, m, "mer-1"), messenger.msgs, runtime.created)
			}
		})
	}
}

// A marker from long ago (an agent that never came back, or a crash) is
// dropped instead of resuming a session nobody expects to move.
func TestResumeAfterQuitDropsAStaleMarker(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	m, st, _ := newExitedResumeManager(t, runtime, agent)
	if err := m.noteResumeAfterQuit("mer-1"); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * resumeAfterQuitFor)
	if err := os.Chtimes(m.resumeAfterQuitPath("mer-1"), old, old); err != nil {
		t.Fatal(err)
	}
	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	if resumeMarked(t, m, "mer-1") || st.sessions["mer-1"].Activity.State != domain.ActivityExited {
		t.Fatalf("stale marker resumed the session: %+v", st.sessions["mer-1"].Activity)
	}
}

// The ask is owed to the launch the sweep started, and only until a person
// prompts the session: one who did since, or who started the agent
// themselves, has taken it over.
func TestResumeAfterQuitDoesNotAskOnceAPersonHasTheSession(t *testing.T) {
	for name, setup := range map[string]func(t *testing.T, m *Manager, st *fakeStore){
		"prompted since the sweep started it": func(t *testing.T, m *Manager, st *fakeStore) {
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			rec := st.sessions["mer-1"]
			rec.Metadata.LatestUserPromptAt = m.clock().Add(time.Second)
			st.sessions["mer-1"] = rec
		},
		"started by a person": func(t *testing.T, m *Manager, st *fakeStore) {
			rec := st.sessions["mer-1"]
			rec.Activity.State = domain.ActivityIdle
			st.sessions["mer-1"] = rec
		},
	} {
		t.Run(name, func(t *testing.T) {
			runtime := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}}
			agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
			messenger := &fakeMessenger{}
			m, st, _ := newExitedResumeManagerWith(t, runtime, agent, messenger)
			if err := m.noteResumeAfterQuit("mer-1"); err != nil {
				t.Fatal(err)
			}
			setup(t, m, st)
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			if len(messenger.msgs) != 0 || resumeMarked(t, m, "mer-1") {
				t.Fatalf("asked anyway: msgs=%q marker=%v", messenger.msgs, resumeMarked(t, m, "mer-1"))
			}
		})
	}
}

// Starting the agent keeps the marker's time, so the hour still counts from
// the quit and an agent that keeps exiting is not resumed for ever.
func TestResumeAfterQuitKeepsTheQuitTime(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	m, _, _ := newExitedResumeManagerWith(t, runtime, agent, &fakeMessenger{})
	if err := m.noteResumeAfterQuit("mer-1"); err != nil {
		t.Fatal(err)
	}
	quitAt := time.Now().Add(-50 * time.Minute).Truncate(time.Second)
	if err := os.Chtimes(m.resumeAfterQuitPath("mer-1"), quitAt, quitAt); err != nil {
		t.Fatal(err)
	}
	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(m.resumeAfterQuitPath("mer-1"))
	if err != nil {
		t.Fatal(err)
	}
	if !info.ModTime().Equal(quitAt) {
		t.Fatalf("marker time = %v, want the quit's %v", info.ModTime(), quitAt)
	}
}

// A desktop quit marks what it stopped, and the app may stay closed overnight:
// quit at 18:00, open at 09:00. The hour the sweep keeps trying counts from
// that launch, so the worker the quit cut off mid-turn and the orchestrator it
// stopped both come back. A marker over a day old is dropped, and so is one
// this launch has tried for over an hour.
func TestQuitIsResumedAtALaunchHoursLater(t *testing.T) {
	for _, tc := range []struct {
		name       string
		kind       domain.SessionKind
		quitAgo    time.Duration // before the launch
		sweepAfter time.Duration // after the launch
		resumed    bool
	}{
		{"worker overnight", domain.KindWorker, 15 * time.Hour, 0, true},
		{"orchestrator overnight", domain.KindOrchestrator, 15 * time.Hour, 0, true},
		{"worker after a day", domain.KindWorker, 25 * time.Hour, 0, false},
		{"orchestrator after a day", domain.KindOrchestrator, 25 * time.Hour, 0, false},
		{"worker an hour into the launch", domain.KindWorker, 15 * time.Hour, 61 * time.Minute, false},
		{"orchestrator an hour into the launch", domain.KindOrchestrator, 15 * time.Hour, 61 * time.Minute, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The quit left the agent exited, so NoteInterruptedWork adds no marker.
			m, st, _ := crashedResumeManager(t, func(rec *domain.SessionRecord) { rec.Kind = tc.kind })
			marker, note := m.resumeAfterQuitPath("mer-1"), m.noteResumeAfterQuit
			if tc.kind == domain.KindOrchestrator {
				marker, note = m.startAfterRestartPath("mer-1"), m.noteStartAfterRestart
			}
			if err := note("mer-1"); err != nil {
				t.Fatal(err)
			}
			launch := time.Now()
			quitAt := launch.Add(-tc.quitAgo)
			if err := os.Chtimes(marker, quitAt, quitAt); err != nil {
				t.Fatal(err)
			}
			m.clock = func() time.Time { return launch }
			if err := m.NoteInterruptedWork(ctx); err != nil {
				t.Fatal(err)
			}
			m.clock = func() time.Time { return launch.Add(tc.sweepAfter) }
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			state := st.sessions["mer-1"].Activity.State
			if resumed := state != domain.ActivityExited; resumed != tc.resumed {
				t.Fatalf("agent is %q after the sweep, want resumed = %v", state, tc.resumed)
			}
			if _, err := os.Stat(marker); !tc.resumed && !os.IsNotExist(err) {
				t.Fatalf("expired marker kept: %v", err)
			}
		})
	}
}

// A session whose move to AO Cloud is still pending is a person's to finish
// or roll back: the sweep does not start it, which would end the move.
func TestResumeAfterQuitLeavesAPendingMove(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	m, st, _ := newExitedResumeManagerWith(t, runtime, agent, &fakeMessenger{})
	rec := st.sessions["mer-1"]
	rec.MoveStarted = "m-1"
	st.sessions["mer-1"] = rec
	if err := m.noteResumeAfterQuit("mer-1"); err != nil {
		t.Fatal(err)
	}
	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	if runtime.created != 0 || st.sessions["mer-1"].MoveStarted != "m-1" || resumeMarked(t, m, "mer-1") {
		t.Fatalf("created=%d moveStarted=%q marker=%v", runtime.created, st.sessions["mer-1"].MoveStarted, resumeMarked(t, m, "mer-1"))
	}
}

// Without its own conversation the agent would start over from its first
// prompt; the sweep leaves such a session to a person instead.
func TestResumeAfterQuitDoesNotStartAFreshConversation(t *testing.T) {
	a := &interactiveTestAgent{preflight: ports.ErrNativeHistoryUnavailable}
	m, st, rt, _ := interactiveManager(t, false, a)
	m.dataDir = t.TempDir()
	rec := st.sessions["mer-1"]
	rec.Metadata.AgentSessionID = ""
	rec.Metadata.AgentSessionIDLaunchID = ""
	st.sessions[rec.ID] = rec
	if err := m.noteResumeAfterQuit("mer-1"); err != nil {
		t.Fatal(err)
	}
	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	if rt.created != 0 || resumeMarked(t, m, "mer-1") {
		t.Fatalf("created=%d marker=%v; want no fresh launch and the session left to a person", rt.created, resumeMarked(t, m, "mer-1"))
	}
}

func startMarked(t *testing.T, m *Manager, id domain.SessionID) bool {
	t.Helper()
	_, err := os.Stat(m.startAfterRestartPath(id))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return err == nil
}

// crashedResumeManager is the 2026-12-09 23:33 restart: macOS rebooted with
// no desktop quit, so no marker was written, and the session's record still
// says what it was doing (edit) when the daemon died.
func crashedResumeManager(t *testing.T, edit func(*domain.SessionRecord)) (*Manager, *fakeStore, *fakeMessenger) {
	t.Helper()
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	messenger := &fakeMessenger{}
	m, st, _ := newExitedResumeManagerWith(t, runtime, agent, messenger)
	rec := st.sessions["mer-1"]
	edit(&rec)
	st.sessions["mer-1"] = rec
	return m, st, messenger
}

// The startup reconcile finds every agent gone and marks it exited.
func agentsFoundGone(st *fakeStore) {
	rec := st.sessions["mer-1"]
	rec.Activity.State = domain.ActivityExited
	st.sessions["mer-1"] = rec
}

// A worker mid-turn when the machine crashed is resumed at the next start and
// asked to carry on, as one a quit stopped would be.
func TestCrashedMidTurnWorkerIsResumedAndAskedToContinue(t *testing.T) {
	m, st, messenger := crashedResumeManager(t, func(rec *domain.SessionRecord) {
		rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: time.Now().Add(-6 * time.Hour)}
	})
	if err := m.NoteInterruptedWork(ctx); err != nil {
		t.Fatal(err)
	}
	if !resumeMarked(t, m, "mer-1") {
		t.Fatal("the turn the crash cut off was not recorded for resume")
	}
	agentsFoundGone(st)
	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("agent is %q, want it resumed", got)
	}
	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	if len(messenger.msgs) != 1 || !strings.Contains(messenger.msgs[0], "Pick up where you left off") {
		t.Fatalf("msgs = %q, want one ask to continue", messenger.msgs)
	}
}

// A turn interrupted longer ago than interruptedFor, and a session a person
// had stopped (its agent already exited), are left as they were: worker or
// orchestrator.
func TestCrashLeavesStaleTurnsAndStoppedSessionsAlone(t *testing.T) {
	for name, edit := range map[string]func(*domain.SessionRecord){
		"stale turn": func(rec *domain.SessionRecord) {
			rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: time.Now().Add(-interruptedFor - time.Hour)}
		},
		"stopped worker": func(rec *domain.SessionRecord) {
			rec.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: time.Now().Add(-time.Hour)}
		},
		"stopped orchestrator": func(rec *domain.SessionRecord) {
			rec.Kind = domain.KindOrchestrator
			rec.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: time.Now().Add(-time.Hour)}
		},
	} {
		t.Run(name, func(t *testing.T) {
			m, st, _ := crashedResumeManager(t, edit)
			if err := m.NoteInterruptedWork(ctx); err != nil {
				t.Fatal(err)
			}
			if resumeMarked(t, m, "mer-1") || startMarked(t, m, "mer-1") {
				t.Fatal("recorded a session that must be left as it was")
			}
			agentsFoundGone(st)
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityExited {
				t.Fatalf("agent is %q, want it left stopped", got)
			}
		})
	}
}

// An orchestrator that was idle when the daemon stopped is started again,
// without a message: coordination resumes before any report wakes it.
func TestIdleOrchestratorIsStartedAfterARestart(t *testing.T) {
	m, st, messenger := crashedResumeManager(t, func(rec *domain.SessionRecord) {
		rec.Kind = domain.KindOrchestrator
		rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now().Add(-6 * time.Hour)}
	})
	if err := m.NoteInterruptedWork(ctx); err != nil {
		t.Fatal(err)
	}
	if resumeMarked(t, m, "mer-1") || !startMarked(t, m, "mer-1") {
		t.Fatal("an idle orchestrator must be marked to start, not to resume a turn")
	}
	agentsFoundGone(st)
	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("orchestrator is %q, want it started", got)
	}
	if startMarked(t, m, "mer-1") || len(messenger.msgs) != 0 {
		t.Fatalf("marker kept or messages sent: %q", messenger.msgs)
	}
	if err := m.ResumeAfterQuit(ctx); err != nil || len(messenger.msgs) != 0 {
		t.Fatalf("a later pass acted again: err=%v msgs=%q", err, messenger.msgs)
	}
}

// A clean quit records the orchestrators it stops the same way, and not one a
// person had stopped.
func TestStopAgentsForQuitMarksRunningOrchestratorsToStart(t *testing.T) {
	for state, want := range map[domain.ActivityState]bool{domain.ActivityIdle: true, domain.ActivityExited: false} {
		t.Run(string(state), func(t *testing.T) {
			manager, store, runtime, _ := newManager()
			manager.dataDir = t.TempDir()
			store.sessions["mer-orch"] = domain.SessionRecord{
				ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex,
				Activity: domain.Activity{State: state},
				Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-orch", RuntimeHandleID: "pane-mer-orch", RuntimeLaunchID: "launch-current"},
			}
			runtime.aliveByHandle = map[string]bool{"pane-mer-orch": true}
			manager.SetShellTerminalCloser(&fakeShellTerminalCloser{})
			if err := manager.StopAgentsForQuit(context.Background()); err != nil {
				t.Fatal(err)
			}
			if got := startMarked(t, manager, "mer-orch"); got != want {
				t.Fatalf("recorded to start = %v, want %v", got, want)
			}
		})
	}
}

// An orchestrator mid-turn at the crash has both markers. The turn is
// resumed and the orchestrator asked to carry on, as any session would be;
// starting it as an idle orchestrator first must not swallow that ask.
func TestCrashedMidTurnOrchestratorIsAskedToContinue(t *testing.T) {
	m, st, messenger := crashedResumeManager(t, func(rec *domain.SessionRecord) {
		rec.Kind = domain.KindOrchestrator
		rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: time.Now().Add(-6 * time.Hour)}
	})
	if err := m.NoteInterruptedWork(ctx); err != nil {
		t.Fatal(err)
	}
	agentsFoundGone(st)
	for range 2 {
		if err := m.ResumeAfterQuit(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if len(messenger.msgs) != 1 || !strings.Contains(messenger.msgs[0], "Pick up where you left off") {
		t.Fatalf("msgs = %q, want the interrupted orchestrator asked to continue once", messenger.msgs)
	}
	if resumeMarked(t, m, "mer-1") || startMarked(t, m, "mer-1") {
		t.Fatal("a marker outlived the resume")
	}
}

// A person who starts a marked session by hand and stops it again before the
// sweep runs has decided: the sweep neither starts it nor asks it anything.
func TestAPersonsStopAfterARestartIsNotUndone(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityIdle, domain.ActivityActive} {
		t.Run(string(state), func(t *testing.T) {
			m, st, messenger := crashedResumeManager(t, func(rec *domain.SessionRecord) {
				rec.Kind = domain.KindOrchestrator
				rec.Activity = domain.Activity{State: state, LastActivityAt: time.Now().Add(-6 * time.Hour)}
			})
			if err := m.NoteInterruptedWork(ctx); err != nil {
				t.Fatal(err)
			}
			agentsFoundGone(st)
			if _, err := m.ResumeAgentWithMode(ctx, "mer-1"); err != nil {
				t.Fatal(err)
			}
			if _, err := m.ExitAgent(ctx, "mer-1"); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := m.ResumeAfterQuit(ctx); err != nil {
					t.Fatal(err)
				}
			}
			if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityExited || len(messenger.msgs) != 0 {
				t.Fatalf("agent is %q, msgs = %q; want it left stopped", got, messenger.msgs)
			}
			if resumeMarked(t, m, "mer-1") || startMarked(t, m, "mer-1") {
				t.Fatal("a person's stop left a marker behind")
			}
		})
	}
}

// An ask to continue that was written but not acknowledged reached the agent:
// a later pass must not send it again.
func TestResumeAfterQuitDoesNotResendAnUnconfirmedAsk(t *testing.T) {
	m, st, messenger := crashedResumeManager(t, func(rec *domain.SessionRecord) {
		rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: time.Now().Add(-6 * time.Hour)}
	})
	if err := m.NoteInterruptedWork(ctx); err != nil {
		t.Fatal(err)
	}
	agentsFoundGone(st)
	if err := m.ResumeAfterQuit(ctx); err != nil {
		t.Fatal(err)
	}
	messenger.err = ports.ErrDeliveryUnconfirmed
	for range 2 {
		if err := m.ResumeAfterQuit(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if len(messenger.msgs) != 1 || resumeMarked(t, m, "mer-1") {
		t.Fatalf("msgs = %q, marker = %v; want one ask and the marker gone", messenger.msgs, resumeMarked(t, m, "mer-1"))
	}
}

// A stop that could not drop the restart marker is not reported as done: the
// marker would still start the session again.
func TestExitAgentFailsWhenItCannotCancelTheRestart(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can remove from a read-only directory")
	}
	m, st, _ := crashedResumeManager(t, func(rec *domain.SessionRecord) {
		rec.Kind = domain.KindOrchestrator
		rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now().Add(-6 * time.Hour)}
	})
	if err := m.NoteInterruptedWork(ctx); err != nil {
		t.Fatal(err)
	}
	agentsFoundGone(st)
	if _, err := m.ResumeAgentWithMode(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if err := m.noteStartAfterRestart("mer-1"); err != nil {
		t.Fatal(err)
	}
	dir := m.startAfterRestartDir()
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	if _, err := m.ExitAgent(ctx, "mer-1"); err == nil {
		t.Fatal("ExitAgent reported success while the restart marker remains")
	}
}

// The quit records its markers before it stops the agent: a crash during the
// stop must not leave a session stopped with nothing to bring it back.
func TestStopAgentsForQuitRecordsMarkersBeforeStopping(t *testing.T) {
	manager, store, runtime, _ := newManager()
	manager.dataDir = t.TempDir()
	store.sessions["mer-orch"] = domain.SessionRecord{
		ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-orch", RuntimeHandleID: "pane-mer-orch", RuntimeLaunchID: "launch-current"},
	}
	runtime.aliveByHandle = map[string]bool{"pane-mer-orch": true}
	manager.SetShellTerminalCloser(&fakeShellTerminalCloser{})
	stopped := false
	runtime.onDestroy = func(int, ports.RuntimeHandle) {
		stopped = true
		if !resumeMarked(t, manager, "mer-orch") || !startMarked(t, manager, "mer-orch") {
			t.Error("the agent was stopped before the quit recorded its markers")
		}
	}
	if err := manager.StopAgentsForQuit(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !stopped || !resumeMarked(t, manager, "mer-orch") || !startMarked(t, manager, "mer-orch") {
		t.Fatalf("stopped=%v; want the agent stopped and both markers kept", stopped)
	}
}

// An agent the sweep started this launch that stops again, because it did not
// stay up or a person quit it from its terminal, is left stopped instead of
// being relaunched on every sweep. One a crash stopped after an earlier
// launch resumed it is still resumed.
func TestResumedAgentThatStopsAgainIsNotRelaunched(t *testing.T) {
	for name, nextLaunch := range map[string]bool{"same launch": false, "next launch": true} {
		t.Run(name, func(t *testing.T) {
			runtime := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-1": true}}
			agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
			m, st, _ := newExitedResumeManagerWith(t, runtime, agent, &fakeMessenger{})
			if err := m.NoteInterruptedWork(ctx); err != nil {
				t.Fatal(err)
			}
			if err := m.noteResumeAfterQuit("mer-1"); err != nil {
				t.Fatal(err)
			}
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityIdle {
				t.Fatalf("agent is %q, want it resumed", got)
			}
			agentsFoundGone(st)
			runtime.aliveByHandle[st.sessions["mer-1"].Metadata.RuntimeHandleID] = false
			if nextLaunch {
				m.clock = func() time.Time { return time.Now().Add(time.Minute) }
				if err := m.NoteInterruptedWork(ctx); err != nil {
					t.Fatal(err)
				}
			}
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			if resumed := st.sessions["mer-1"].Activity.State == domain.ActivityIdle; resumed != nextLaunch {
				t.Fatalf("resumed again = %v, want %v", resumed, nextLaunch)
			}
			if !nextLaunch && resumeMarked(t, m, "mer-1") {
				t.Fatal("the marker outlived the agent stopping again")
			}
		})
	}
}

// A chat whose startup reattach is still retrying reads as it was before the
// launch. Its marker waits for the check: if the host turns out gone, the
// agent is resumed (or the orchestrator started) on the next sweep.
func TestRestartMarkersWaitForAPendingChatReattach(t *testing.T) {
	// A worker mid-turn has a resume marker; an idle orchestrator, a start one.
	for kind, state := range map[domain.SessionKind]domain.ActivityState{
		domain.KindWorker: domain.ActivityActive, domain.KindOrchestrator: domain.ActivityIdle,
	} {
		t.Run(string(kind), func(t *testing.T) {
			m, st, _ := crashedResumeManager(t, func(rec *domain.SessionRecord) {
				rec.Kind = kind
				rec.Activity = domain.Activity{State: state, LastActivityAt: time.Now().Add(-time.Minute)}
			})
			if err := m.NoteInterruptedWork(ctx); err != nil {
				t.Fatal(err)
			}
			marked := func() bool { return resumeMarked(t, m, "mer-1") || startMarked(t, m, "mer-1") }
			m.beginStatusRecovery("mer-1")
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			if !marked() {
				t.Fatal("the marker was dropped while the chat was still reattaching")
			}
			agentsFoundGone(st)
			m.finishStatusRecovery(ctx, st.sessions["mer-1"], nil)
			if err := m.ResumeAfterQuit(ctx); err != nil {
				t.Fatal(err)
			}
			if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityIdle {
				t.Fatalf("agent is %q, want it resumed once the reattach found it gone", got)
			}
		})
	}
}
