package sessionmanager

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
				Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-1", RuntimeHandleID: "tmux-mer-1", RuntimeLaunchID: "launch-current"},
			}
			runtime.aliveByHandle = map[string]bool{"tmux-mer-1": true}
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
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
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

// A session someone already got going, or one that is gone, is left alone.
func TestResumeAfterQuitLeavesSessionsAPersonAlreadyHas(t *testing.T) {
	for name, edit := range map[string]func(*domain.SessionRecord){
		"working":    func(rec *domain.SessionRecord) { rec.Activity.State = domain.ActivityActive },
		"asking":     func(rec *domain.SessionRecord) { rec.Activity.State = domain.ActivityWaitingInput },
		"terminated": func(rec *domain.SessionRecord) { rec.IsTerminated = true },
	} {
		t.Run(name, func(t *testing.T) {
			runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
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
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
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
			runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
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
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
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

// A session whose move to AO Cloud is still pending is a person's to finish
// or roll back: the sweep does not start it, which would end the move.
func TestResumeAfterQuitLeavesAPendingMove(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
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
