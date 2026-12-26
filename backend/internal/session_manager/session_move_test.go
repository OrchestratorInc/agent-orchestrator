package sessionmanager

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestMovedSessionCannotRunHereAgain(t *testing.T) {
	m, st, _, _ := newManager()
	seedTerminal(st, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1"})
	rec := st.sessions["mer-1"]
	rec.MovedTo = &domain.SessionMove{MoveID: "m-1", OrgID: "org-1", SessionID: "cloud-2"}
	st.sessions["mer-1"] = rec
	if _, err := m.RestoreWithMode(ctx, "mer-1"); !errors.Is(err, ErrSessionMoved) {
		t.Fatalf("restore err = %v, want ErrSessionMoved", err)
	}
	if _, err := m.ResumeAgentWithMode(ctx, "mer-1"); !errors.Is(err, ErrSessionMoved) {
		t.Fatalf("resume err = %v, want ErrSessionMoved", err)
	}
}

func (f *fakeStore) EndSessionMoveStarted(_ context.Context, id domain.SessionID, _ time.Time) (bool, error) {
	rec, ok := f.sessions[id]
	if !ok || rec.MovedTo != nil {
		return false, nil
	}
	rec.MoveStarted = ""
	f.sessions[id] = rec
	return true, nil
}

// A move/complete that lands between a resume's read and its write wins: the
// session is marked moved, so the resume refuses instead of running it here.
func TestResumeRefusesASessionMarkedMovedMeanwhile(t *testing.T) {
	m, st, _, _ := newManager()
	seedTerminal(st, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1"})
	rec := st.sessions["mer-1"]
	rec.MoveStarted = "m-1"
	st.sessions["mer-1"] = rec
	// The store's copy is marked moved after the caller read the record.
	stale := rec
	moved := rec
	moved.MovedTo = &domain.SessionMove{MoveID: "m-1", OrgID: "org-1", SessionID: "cloud-2"}
	st.sessions["mer-1"] = moved
	if err := m.endMoveHere(ctx, stale); !errors.Is(err, ErrSessionMoved) {
		t.Fatalf("endMoveHere err = %v, want ErrSessionMoved", err)
	}
}

// A session whose move to AO Cloud pushed its branch and did not finish may
// be running in AO Cloud: restoring at startup leaves it stopped, and an
// explicit restore (a failed move's rollback, or the user's choice) ends the
// move here.
func TestRestoreAllLeavesAMovingSessionStopped(t *testing.T) {
	m, st, rt, _ := newLifecycleManager()
	for _, id := range []domain.SessionID{"mer-1", "mer-2"} {
		st.sessions[id] = domain.SessionRecord{
			ID: id, ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, IsTerminated: true,
			Metadata: domain.SessionMetadata{WorkspacePath: "/ws/" + string(id), Branch: "ao/" + string(id), AgentSessionID: "agent-" + string(id)},
			Activity: domain.Activity{State: domain.ActivityExited},
		}
		st.worktrees[id] = []domain.SessionWorktreeRecord{{SessionID: id, RepoName: "__root__", State: "removed"}}
	}
	moving := st.sessions["mer-1"]
	moving.MoveStarted = "m-1"
	st.sessions["mer-1"] = moving

	if err := m.RestoreAll(ctx); err != nil {
		t.Fatalf("RestoreAll err = %v", err)
	}
	if rt.created != 1 || !st.sessions["mer-1"].IsTerminated || st.sessions["mer-2"].IsTerminated {
		t.Fatalf("RestoreAll relaunched %d; mer-1 terminated=%v mer-2 terminated=%v; want only mer-2 relaunched",
			rt.created, st.sessions["mer-1"].IsTerminated, st.sessions["mer-2"].IsTerminated)
	}

	_, _ = m.RestoreWithMode(ctx, "mer-1")
	if got := st.sessions["mer-1"].MoveStarted; got != "" {
		t.Fatalf("explicit restore left MoveStarted = %q", got)
	}
}

// AO's own sweeps never end a pending move to AO Cloud: the automatic resume
// reads the session at the resume and refuses, leaving the move in place for
// the app to finish or a person to roll back. A person's resume ends it.
func TestResumeAgentAutomaticallyLeavesAPendingMove(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	m, st, _ := newExitedResumeManager(t, runtime, agent)
	rec := st.sessions["mer-1"]
	rec.MoveStarted = "m-1"
	st.sessions["mer-1"] = rec

	if _, err := m.ResumeAgentAutomatically(ctx, "mer-1"); !errors.Is(err, ErrMovePending) {
		t.Fatalf("err = %v, want ErrMovePending", err)
	}
	if got := st.sessions["mer-1"].MoveStarted; got != "m-1" || runtime.created != 0 {
		t.Fatalf("MoveStarted = %q, created = %d; want the move left and nothing started", got, runtime.created)
	}
	if _, err := m.ResumeAgentWithMode(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].MoveStarted; got != "" {
		t.Fatalf("a person's resume left MoveStarted = %q", got)
	}
}

// A usage-limited prompt's scheduled resume wakes the agent the same way: it
// leaves a pending move, where a person's wake ends it.
func TestWakeChatAutomaticallyLeavesAPendingMove(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	m, st, _ := newExitedResumeManager(t, runtime, agent)
	rec := st.sessions["mer-1"]
	rec.MoveStarted = "m-1"
	st.sessions["mer-1"] = rec

	if err := m.WakeChatAutomatically(ctx, "mer-1"); !errors.Is(err, ErrMovePending) {
		t.Fatalf("err = %v, want ErrMovePending", err)
	}
	if got := st.sessions["mer-1"].MoveStarted; got != "m-1" || runtime.created != 0 {
		t.Fatalf("MoveStarted = %q, created = %d; want the move left and nothing started", got, runtime.created)
	}
	if err := m.WakeHibernatedChat(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].MoveStarted; got != "" {
		t.Fatalf("a person's wake left MoveStarted = %q", got)
	}
}

// AO's own sweeps resume only from the agent's own conversation: without one,
// the automatic resume fails instead of starting the task over.
func TestResumeAgentAutomaticallyNeverStartsAFreshConversation(t *testing.T) {
	a := &interactiveTestAgent{preflight: ports.ErrNativeHistoryUnavailable}
	m, st, rt, _ := interactiveManager(t, false, a)
	rec := st.sessions["mer-1"]
	rec.Metadata.AgentSessionID = ""
	rec.Metadata.AgentSessionIDLaunchID = ""
	st.sessions[rec.ID] = rec
	_, err := m.ResumeAgentAutomatically(ctx, "mer-1")
	if !errors.Is(err, ErrNotResumable) && !errors.Is(err, ports.ErrNativeHistoryUnavailable) {
		t.Fatalf("err = %v, want the resume refused for lack of a conversation", err)
	}
	if rt.created != 0 {
		t.Fatalf("created = %d, want nothing launched", rt.created)
	}
}

// A session whose status the daemon could not verify at startup is recovered
// by its next resume, on the restore path, which may start the task over. AO's
// own sweeps leave that to a person: the automatic resume refuses and starts
// nothing, and a person's resume still recovers it.
func TestResumeAgentAutomaticallyLeavesASessionWhoseStatusIsUnverified(t *testing.T) {
	a := &interactiveTestAgent{preflight: ports.ErrNativeHistoryUnavailable}
	m, st, rt, _ := interactiveManager(t, false, a)
	rec := st.sessions["mer-1"]
	rec.Metadata.AgentSessionID = ""
	rec.Metadata.AgentSessionIDLaunchID = ""
	st.sessions[rec.ID] = rec
	st.listAllErr = errors.New("storage unavailable")
	if err := m.ReconcileBackground(ctx); err == nil {
		t.Fatal("expected the startup check to fail")
	}
	st.listAllErr = nil
	if got := m.SessionStatusReadiness(rec); got != "unavailable" {
		t.Fatalf("readiness = %s, want unavailable", got)
	}
	if _, err := m.ResumeAgentAutomatically(ctx, "mer-1"); !errors.Is(err, ErrStatusUnverified) {
		t.Fatalf("err = %v, want ErrStatusUnverified", err)
	}
	if rt.created != 0 {
		t.Fatalf("created = %d, want nothing launched", rt.created)
	}
	if got := m.SessionStatusReadiness(st.sessions["mer-1"]); got != "unavailable" {
		t.Fatalf("readiness = %s, want the recovery left to a person's resume", got)
	}
}

// uncheckableConversationAgent cannot tell whether its conversation exists.
type uncheckableConversationAgent struct{ *recordingAgent }

func (uncheckableConversationAgent) NativeConversationExists(context.Context, ports.SessionRef, string, map[string]string) (bool, error) {
	return false, errors.New("transcript root unreadable")
}

// An automatic resume whose conversation check fails starts nothing, and says
// the check failed, so a sweep can try again; a conversation that is gone is
// only not resumable.
func TestResumeAgentAutomaticallyTellsAFailedConversationCheckFromALostConversation(t *testing.T) {
	rt := &fakeRuntime{}
	m, _, _ := newExitedResumeManager(t, rt, uncheckableConversationAgent{recordingAgent: &recordingAgent{}})
	_, err := m.ResumeAgentAutomatically(ctx, "mer-1")
	if !errors.Is(err, ErrNotResumable) || !errors.Is(err, ErrNativeHistoryUnchecked) {
		t.Fatalf("err = %v, want ErrNotResumable marked as an unchecked conversation", err)
	}
	if rt.created != 0 {
		t.Fatalf("created = %d, want nothing launched", rt.created)
	}
	rt = &fakeRuntime{}
	m, _, _ = newExitedResumeManager(t, rt, lostConversationAgent{recordingAgent: &recordingAgent{}})
	_, err = m.ResumeAgentAutomatically(ctx, "mer-1")
	if !errors.Is(err, ErrNotResumable) || errors.Is(err, ErrNativeHistoryUnchecked) {
		t.Fatalf("err = %v, want ErrNotResumable alone for a lost conversation", err)
	}
}

// A start that failed is a person's to retry: the retry may begin the task
// over from its opening brief, so an automatic resume refuses it.
func TestResumeAgentAutomaticallyLeavesAFailedStart(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	m, st, _ := newExitedResumeManager(t, runtime, agent)
	rec := st.sessions["mer-1"]
	rec.ProvisionState = domain.SessionProvisionFailed
	st.sessions["mer-1"] = rec

	if _, err := m.ResumeAgentAutomatically(ctx, "mer-1"); !errors.Is(err, ErrNotResumable) {
		t.Fatalf("err = %v, want ErrNotResumable", err)
	}
	if runtime.created != 0 || st.sessions["mer-1"].ProvisionState != domain.SessionProvisionFailed {
		t.Fatalf("created = %d, provision = %q; want the failed start left alone", runtime.created, st.sessions["mer-1"].ProvisionState)
	}
}

// A move export holds the session from its stopped check through the push:
// an automatic resume meanwhile starts nothing, and once the export is done
// the next one sees the move.
func TestMoveExportHoldsOffAnAutomaticResume(t *testing.T) {
	runtime := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-1": true}}
	agent := supervisedLaunchAgent{launchArgvAgent{argv: []string{"codex", "resume", "agent-x"}}}
	m, st, _ := newExitedResumeManager(t, runtime, agent)
	release, err := m.BeginMoveExport(ctx, "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.ResumeAgentAutomatically(ctx, "mer-1"); !errors.Is(err, ErrResumeInProgress) {
		t.Fatalf("err = %v, want ErrResumeInProgress during the export", err)
	}
	rec := st.sessions["mer-1"]
	rec.MoveStarted = "m-1"
	st.sessions["mer-1"] = rec
	release()
	if _, err := m.ResumeAgentAutomatically(ctx, "mer-1"); !errors.Is(err, ErrMovePending) {
		t.Fatalf("err = %v, want ErrMovePending after the export", err)
	}
	if runtime.created != 0 {
		t.Fatalf("created = %d, want nothing started", runtime.created)
	}
}
