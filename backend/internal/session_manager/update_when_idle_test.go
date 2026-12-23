package sessionmanager

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestBusyHarnessSessionsNamesWhyEachMustWait(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{})
	now := time.Now()
	seedChatResumeSession(store, domain.ActivityIdle)
	idle := store.sessions["mer-1"]
	for id, change := range map[domain.SessionID]func(*domain.SessionRecord){
		"working":  func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityActive },
		"approval": func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityWaitingInput },
		"starting": func(r *domain.SessionRecord) { r.ProvisionState = domain.SessionProvisionProvisioning },
		// Sessions without a process never hold the update back.
		"asleep":     func(r *domain.SessionRecord) { r.HibernatedAt = &now },
		"exited":     func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityExited },
		"terminated": func(r *domain.SessionRecord) { r.IsTerminated = true },
		"other": func(r *domain.SessionRecord) {
			r.Harness = domain.HarnessClaudeCode
			r.Activity.State = domain.ActivityActive
		},
	} {
		rec := idle
		rec.ID = id
		change(&rec)
		store.sessions[id] = rec
	}
	busy, err := mgr.BusyHarnessSessions(context.Background(), domain.HarnessCodex)
	if err != nil {
		t.Fatal(err)
	}
	got := map[domain.SessionID]domain.SessionWaitReason{}
	for _, wait := range busy {
		got[wait.SessionID] = wait.Reason
	}
	want := map[domain.SessionID]domain.SessionWaitReason{
		"working": domain.SessionWaitWorking, "approval": domain.SessionWaitApproval, "starting": domain.SessionWaitStarting,
	}
	if len(got) != len(want) {
		t.Fatalf("busy = %v, want %v", got, want)
	}
	for id, reason := range want {
		if got[id] != reason {
			t.Fatalf("busy = %v, want %v", got, want)
		}
	}
}

// idleWorkloadRuntime reports that no terminal runs a command.
type idleWorkloadRuntime struct{ *fakeRuntime }

func (idleWorkloadRuntime) RunningWorkloadCommands(context.Context, ports.RuntimeHandle, ports.SupervisedProcessRef) (int, error) {
	return 0, nil
}

func TestBusyHarnessSessionsKeepsATerminalThatCannotResume(t *testing.T) {
	mgr, store, rt := newChatManager(t, &recordingLauncher{})
	mgr.runtime = idleWorkloadRuntime{rt}
	terminal := func(id domain.SessionID, agentSessionID string) domain.SessionRecord {
		return domain.SessionRecord{ID: id, ProjectID: chatTestProject, Kind: domain.KindWorker,
			Harness: domain.HarnessCodex, Mode: domain.SessionModeTUI,
			Activity: domain.Activity{State: domain.ActivityIdle},
			Metadata: domain.SessionMetadata{WorkspacePath: "/ws/" + string(id), Branch: "ao/" + string(id),
				RuntimeHandleID: "pane-" + string(id), AgentSessionID: agentSessionID}}
	}
	store.sessions["resumable"] = terminal("resumable", "native-1")
	// No native conversation id: stopping it would leave nothing to resume.
	store.sessions["fresh-only"] = terminal("fresh-only", "")

	busy, err := mgr.BusyHarnessSessions(context.Background(), domain.HarnessCodex)
	if err != nil {
		t.Fatal(err)
	}
	if len(busy) != 1 || busy[0].SessionID != "fresh-only" || busy[0].Reason != domain.SessionWaitResume {
		t.Fatalf("busy = %+v, want only fresh-only waiting to resume", busy)
	}
}

func TestResumeAfterUpdateDeliversWhatQueuedWhileStopped(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityIdle)
	rec := store.sessions["mer-1"]
	at := time.Now().UTC()
	rec.HibernatedAt = &at
	store.sessions[rec.ID] = rec

	if err := mgr.ResumeHarnessSessions(context.Background(), []domain.SessionID{rec.ID}); err != nil {
		t.Fatal(err)
	}
	if len(launcher.started) != 1 || len(launcher.drained) != 1 || launcher.drained[0] != rec.ID {
		t.Fatalf("started=%d drained=%v, want one start and its queue delivered", len(launcher.started), launcher.drained)
	}
}

func TestFailedResumeAfterUpdateIsRetriedWithoutTheUser(t *testing.T) {
	providerErr := errors.New("provider failed to start")
	launcher := &recordingLauncher{startErr: providerErr}
	launcher.afterReady = func() { launcher.live = true }
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityIdle)
	rec := store.sessions["mer-1"]
	at := time.Now().UTC()
	rec.HibernatedAt = &at
	store.sessions[rec.ID] = rec

	if err := mgr.ResumeHarnessSessions(context.Background(), []domain.SessionID{rec.ID}); !errors.Is(err, providerErr) {
		t.Fatalf("resume error = %v, want the provider failure", err)
	}
	if pending := mgr.versionRetries.pending(); len(pending) != 1 || pending[0] != rec.ID {
		t.Fatalf("retries = %v, want the session enrolled", pending)
	}
	// The provider recovers; the retry sweep starts it again.
	launcher.startErr = nil
	if err := mgr.RetryVersionMoves(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(launcher.started) != 2 || len(mgr.versionRetries.pending()) != 0 {
		t.Fatalf("starts=%d retries=%v, want a second start and nothing left to retry", len(launcher.started), mgr.versionRetries.pending())
	}
}

func TestRetryAfterUpdateNeverFallsBackToFreshTerminal(t *testing.T) {
	rt := &fakeRuntime{}
	agent := lostConversationAgent{recordingAgent: &recordingAgent{}}
	mgr, store, _ := newExitedResumeManager(t, rt, agent)
	rec := store.sessions["mer-1"]
	// An in-place update stopped this launch before marking live sessions stale.
	rec.StaleBinary = nil
	store.sessions[rec.ID] = rec
	ctx := context.Background()
	if err := mgr.ResumeHarnessSessions(ctx, []domain.SessionID{rec.ID}); !errors.Is(err, ErrNotResumable) {
		t.Fatalf("initial strict resume = %v, want ErrNotResumable", err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		if err := mgr.RetryVersionMoves(ctx); !errors.Is(err, ErrNotResumable) {
			t.Fatalf("retry %d = %v, want ErrNotResumable", attempt+1, err)
		}
		if rt.created != 0 {
			t.Fatalf("retry launched %d fresh terminals after losing native history", rt.created)
		}
		if pending := mgr.versionRetries.pending(); len(pending) != 1 || pending[0] != rec.ID {
			t.Fatalf("retry intent lost: %v", pending)
		}
	}
}

// The update-when-idle probe asks the adapter whether a stopped terminal could
// resume. An adapter that looks the conversation up through its CLI needs the
// session's environment: a credential set only in the project environment
// reaches the session, not the daemon (a remote Stakpak profile's
// STAKPAK_API_KEY after a daemon restart, for one). The probe issues no
// browser capability.
func TestTerminalResumeProbePassesTheSessionEnvironment(t *testing.T) {
	mgr, store, rt := newChatManager(t, &recordingLauncher{})
	mgr.runtime = idleWorkloadRuntime{rt}
	agent := &recordingAgent{}
	mgr.agents = singleAgent{agent}
	project := store.projects[string(chatTestProject)]
	project.Config.Env = map[string]string{"STAKPAK_API_KEY": "project-only"}
	store.projects[string(chatTestProject)] = project
	store.sessions["terminal"] = domain.SessionRecord{ID: "terminal", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/terminal", Branch: "ao/terminal",
			RuntimeHandleID: "pane-terminal", AgentSessionID: "native-1"}}

	if _, err := mgr.BusyHarnessSessions(context.Background(), domain.HarnessCodex); err != nil {
		t.Fatal(err)
	}
	if agent.restoreCalls == 0 {
		t.Fatal("the probe never asked the adapter for a restore command")
	}
	if got := agent.lastRestore.Env["STAKPAK_API_KEY"]; got != "project-only" {
		t.Fatalf("probe environment STAKPAK_API_KEY = %q, want the project's value", got)
	}
	if got := agent.lastRestore.Env[EnvBrowserCapability]; got != "" {
		t.Fatalf("probe environment carries a browser capability %q", got)
	}
}
