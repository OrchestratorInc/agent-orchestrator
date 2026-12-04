package sessionmanager

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
// had finished its turn or was waiting on a person stays as it was left.
func TestStopAgentsForQuitMarksOnlyMidTurnSessionsForResume(t *testing.T) {
	manager, store, runtime, _ := newManager()
	manager.dataDir = t.TempDir()
	for id, state := range map[domain.SessionID]domain.ActivityState{
		"mer-active": domain.ActivityActive, "mer-idle": domain.ActivityIdle, "mer-asking": domain.ActivityWaitingInput,
	} {
		handle := "tmux-" + string(id)
		store.sessions[id] = domain.SessionRecord{
			ID: id, ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
			Activity: domain.Activity{State: state},
			Metadata: domain.SessionMetadata{WorkspacePath: "/ws/" + string(id), RuntimeHandleID: handle, RuntimeLaunchID: "launch-current"},
		}
		if runtime.aliveByHandle == nil {
			runtime.aliveByHandle = map[string]bool{}
		}
		runtime.aliveByHandle[handle] = true
	}
	manager.SetShellTerminalCloser(&fakeShellTerminalCloser{})

	if err := manager.StopAgentsForQuit(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !resumeMarked(t, manager, "mer-active") {
		t.Fatal("the session stopped mid-turn was not recorded for resume")
	}
	if resumeMarked(t, manager, "mer-idle") || resumeMarked(t, manager, "mer-asking") {
		t.Fatal("a session that was not mid-turn was recorded for resume")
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
