package session

import (
	"cmp"
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

type ensureChatCommander struct {
	*fakeCommander
	status     sessionmanager.InterfaceTransitionStatus
	startErr   error
	started    []domain.SessionID
	policy     domain.SessionInterfaceTransitionPolicy
	history    domain.SessionInterfaceTransitionHistoryPolicy
	chatAgents map[domain.AgentHarness]bool
	// noDriver lists agents with no Chat driver at all; the rest have one,
	// though only chatAgents can run in Chat here.
	noDriver map[domain.AgentHarness]bool
	// cannotStart lists ready agents that cannot chat in the mode a new orchestrator starts in.
	cannotStart   map[domain.AgentHarness]bool
	startCheckErr error
	// startChecks is each new-orchestrator check's agent and role permissions.
	startChecks  []domain.RoleOverride
	onStartCheck func()
	// readinessErr makes every readiness check fail, as a probe that went wrong.
	readinessErr error
	busy         bool
	draft        string
	work         sessionmanager.TerminalWork
	noteKind     domain.OrchestratorMoveNoteKind
	note         string
	cancelled    int
	store        *fakeStore
}

func (c *ensureChatCommander) TerminalDraft(context.Context, domain.SessionID) (string, bool, error) {
	return c.draft, c.draft != "", nil
}

func (c *ensureChatCommander) TerminalWork(context.Context, domain.SessionID) (sessionmanager.TerminalWork, error) {
	return cmp.Or(c.work, sessionmanager.TerminalIdle), nil
}

func (c *ensureChatCommander) MoveWorkToChat(ctx context.Context, id domain.SessionID, kind domain.OrchestratorMoveNoteKind, note string) (domain.SessionInterfaceTransition, error) {
	c.noteKind, c.note = kind, note
	return c.StartInterfaceTransition(ctx, id, domain.SessionModeChat, domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
}

func (c *ensureChatCommander) InterfaceTransitionStatus(context.Context, domain.SessionID) (sessionmanager.InterfaceTransitionStatus, error) {
	return c.status, nil
}

func (c *ensureChatCommander) StartInterfaceTransition(_ context.Context, id domain.SessionID, _ domain.SessionMode,
	policy domain.SessionInterfaceTransitionPolicy, history domain.SessionInterfaceTransitionHistoryPolicy,
) (domain.SessionInterfaceTransition, error) {
	c.started = append(c.started, id)
	c.policy, c.history = policy, history
	return domain.SessionInterfaceTransition{SessionID: id, TargetMode: domain.SessionModeChat}, c.startErr
}

func (c *ensureChatCommander) CancelInterfaceTransition(context.Context, domain.SessionID) error {
	c.cancelled++
	return nil
}

func (c *ensureChatCommander) AcknowledgeInterfaceTransitionNotice(context.Context, domain.SessionID, string) (domain.SessionInterfaceTransition, error) {
	return domain.SessionInterfaceTransition{}, nil
}

func (c *ensureChatCommander) SupportsChat(h domain.AgentHarness) bool {
	return !c.noDriver[h]
}

func (c *ensureChatCommander) CanRunInChat(_ context.Context, h domain.AgentHarness) (bool, error) {
	if c.readinessErr != nil {
		return false, c.readinessErr
	}
	return c.chatAgents[h], nil
}

func (c *ensureChatCommander) CanStartOrchestratorInChat(ctx context.Context, h domain.AgentHarness, config domain.ProjectConfig) (bool, error) {
	c.startChecks = append(c.startChecks, domain.RoleOverride{Harness: h, AgentConfig: config.Orchestrator.AgentConfig})
	if c.onStartCheck != nil {
		c.onStartCheck()
	}
	if c.cannotStart[h] {
		return false, c.startCheckErr
	}
	return c.CanRunInChat(ctx, h)
}

func (c *ensureChatCommander) RetireIdleForReplacement(ctx context.Context, id domain.SessionID) error {
	if c.busy {
		return sessionmanager.ErrSessionTurnActive
	}
	if c.store != nil {
		rec := c.store.sessions[id]
		rec.IsTerminated = true
		c.store.sessions[id] = rec
	}
	return c.RetireForReplacement(ctx, id)
}

type settingsSavingStore struct {
	*fakeStore
	saved   domain.ProjectConfig
	saveErr error
}

func (s *settingsSavingStore) SetProjectOrchestratorAgent(_ context.Context, id string, from, to domain.AgentHarness) (bool, error) {
	if s.saveErr != nil {
		return false, s.saveErr
	}
	p := s.projects[id]
	if p.Config.Orchestrator.Harness != from {
		return false, nil
	}
	p.Config.Orchestrator = domain.RoleOverride{Harness: to, AgentConfig: p.Config.Orchestrator.AgentConfig.ForAnotherAgent()}
	s.projects[id] = p
	s.saved = p.Config
	return true, nil
}

func TestEnsureChatOrchestrator(t *testing.T) {
	ctx := context.Background()
	terminal := func(st *fakeStore) {
		st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "aider"}
	}
	exited := func(prompt string) func(*fakeStore) {
		return func(st *fakeStore) {
			terminal(st)
			rec := st.sessions["mer-1"]
			rec.Activity.State, rec.Metadata.LatestUserPrompt = domain.ActivityExited, prompt
			st.sessions["mer-1"] = rec
		}
	}
	for _, tc := range []struct {
		name      string
		seed      func(*fakeStore)
		status    sessionmanager.InterfaceTransitionStatus
		startErr  error
		draft     string
		kept      string
		work      sessionmanager.TerminalWork
		cancels   bool
		want      EnsureChatState
		wantStart bool
		wantSpawn bool
		replaced  bool
	}{
		{name: "no orchestrator starts one in chat", seed: func(*fakeStore) {}, want: EnsureChatReady, wantSpawn: true},
		{name: "chat orchestrator is ready", seed: func(st *fakeStore) {
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
		}, want: EnsureChatReady},
		{name: "a chat whose terminal history is still coming over is not ready", seed: func(st *fakeStore) {
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
		}, status: sessionmanager.InterfaceTransitionStatus{Transition: &domain.SessionInterfaceTransition{SourceMode: domain.SessionModeTUI,
			TargetMode: domain.SessionModeChat, Phase: domain.SessionInterfaceTransitionActivating}}, want: EnsureChatSwitching},
		{name: "terminal orchestrator is switched", seed: terminal, status: sessionmanager.InterfaceTransitionStatus{Supported: true}, want: EnsureChatSwitching, wantStart: true},
		{name: "a second caller joins the running switch", seed: terminal,
			status: sessionmanager.InterfaceTransitionStatus{Supported: true, Transition: &domain.SessionInterfaceTransition{Phase: domain.SessionInterfaceTransitionDraining}},
			want:   EnsureChatSwitching},
		{name: "a switch that just failed is reported, not started again", seed: terminal,
			status: sessionmanager.InterfaceTransitionStatus{Supported: true, Transition: &domain.SessionInterfaceTransition{TargetMode: domain.SessionModeChat, Phase: domain.SessionInterfaceTransitionFailed, UpdatedAt: time.Now()}},
			want:   EnsureChatFailed},
		{name: "asking again after a failed switch starts another", seed: terminal,
			status: sessionmanager.InterfaceTransitionStatus{Supported: true, Transition: &domain.SessionInterfaceTransition{TargetMode: domain.SessionModeChat, Phase: domain.SessionInterfaceTransitionFailed, UpdatedAt: time.Now().Add(-time.Minute)}},
			want:   EnsureChatSwitching, wantStart: true},
		{name: "a busy orchestrator waits", seed: terminal, status: sessionmanager.InterfaceTransitionStatus{Supported: true},
			startErr: apierr.Conflict("SESSION_AWAITING_DECISION", "waiting on a decision", nil), want: EnsureChatWaiting, wantStart: true},
		{name: "an agent that cannot hand over is replaced", seed: terminal, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"},
			want: EnsureChatReady, wantSpawn: true, replaced: true},
		{name: "unsent text in the terminal is not dropped by a switch", seed: terminal, draft: "ship it", kept: "ship",
			status: sessionmanager.InterfaceTransitionStatus{Supported: true}, want: EnsureChatWaiting},
		{name: "unsent text in the terminal is not dropped by a replacement", seed: terminal, draft: "ship it",
			status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"}, want: EnsureChatWaiting},
		{name: "kept unsent text no longer holds the switch", seed: terminal, draft: "ship it", kept: "ship it",
			status: sessionmanager.InterfaceTransitionStatus{Supported: true}, want: EnsureChatSwitching, wantStart: true},
		{name: "a waiting question moves to chat", seed: terminal, work: sessionmanager.TerminalAsking,
			status: sessionmanager.InterfaceTransitionStatus{Supported: true, Transition: &domain.SessionInterfaceTransition{TargetMode: domain.SessionModeChat,
				Phase: domain.SessionInterfaceTransitionFailed, ErrorCode: "DRAIN_DECISION_PENDING", UpdatedAt: time.Now()}}, want: EnsureChatSwitching, wantStart: true},
		{name: "a running turn is stopped and goes on in chat", seed: terminal, work: sessionmanager.TerminalWorking,
			status: sessionmanager.InterfaceTransitionStatus{Supported: true}, want: EnsureChatSwitching, wantStart: true},
		{name: "a move that waits for the turn gives way to the user", seed: terminal, work: sessionmanager.TerminalWorking, cancels: true,
			status: sessionmanager.InterfaceTransitionStatus{Supported: true, Transition: &domain.SessionInterfaceTransition{SourceMode: domain.SessionModeTUI,
				Policy: domain.SessionInterfaceTransitionDrain, Phase: domain.SessionInterfaceTransitionDraining}}, want: EnsureChatSwitching},
		{name: "a running turn whose agent has no chat is left alone", seed: terminal, work: sessionmanager.TerminalWorking,
			status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "CHAT_UNSUPPORTED"}, want: EnsureChatFailed},
		{name: "a terminal on its startup question is replaced", seed: terminal, work: sessionmanager.TerminalAsking,
			status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "NATIVE_SESSION_MISSING"}, want: EnsureChatReady, wantSpawn: true, replaced: true},
		{name: "a terminal on its startup question that reported no conversation is replaced", seed: terminal, work: sessionmanager.TerminalAsking,
			status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "NATIVE_SESSION_UNVERIFIED"}, want: EnsureChatReady, wantSpawn: true, replaced: true},
		{name: "a terminal still starting up waits", seed: terminal,
			status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "NATIVE_SESSION_MISSING"}, want: EnsureChatWaiting},
		{name: "a stopped terminal that was never used is replaced", seed: exited(""), status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "NATIVE_SESSION_MISSING"},
			want: EnsureChatReady, wantSpawn: true, replaced: true},
		{name: "a stopped terminal with a conversation is kept", seed: exited("ship it"), status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "NATIVE_SESSION_MISSING"},
			want: EnsureChatWaiting},
		{name: "an agent with no chat is left as it is", seed: terminal, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "CHAT_UNSUPPORTED"},
			want: EnsureChatFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
			tc.seed(st)
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: tc.status, startErr: tc.startErr, draft: tc.draft, work: tc.work, chatAgents: map[domain.AgentHarness]bool{domain.HarnessClaudeCode: true}}
			fc.store = st
			store := &settingsSavingStore{fakeStore: st}
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: store.projects["mer"].Config.Orchestrator.Harness, Mode: cfg.RequestedMode}
			}
			svc := &Service{manager: fc, store: store}

			got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{KeptDraft: tc.kept})
			if err != nil {
				t.Fatalf("EnsureChatOrchestrator: %v", err)
			}
			if tc.want == EnsureChatWaiting && got.Draft != tc.draft {
				t.Fatalf("draft = %q, want %q for the caller to keep", got.Draft, tc.draft)
			}
			if got.State != tc.want || got.Replaced != tc.replaced {
				t.Fatalf("result = %+v, want state %q replaced %v", got, tc.want, tc.replaced)
			}
			if (len(fc.started) > 0) != tc.wantStart {
				t.Fatalf("switch started = %v, want %v", fc.started, tc.wantStart)
			}
			wantPolicy := domain.SessionInterfaceTransitionDrain
			if tc.work != "" {
				wantPolicy = domain.SessionInterfaceTransitionInterrupt
			}
			if wantKind := map[sessionmanager.TerminalWork]domain.OrchestratorMoveNoteKind{sessionmanager.TerminalAsking: domain.OrchestratorMoveAsksAgain,
				sessionmanager.TerminalWorking: domain.OrchestratorMoveContinues}[tc.work]; tc.wantStart && fc.noteKind != wantKind {
				t.Fatalf("note kind = %q, want %q", fc.noteKind, wantKind)
			}
			if tc.cancels != (fc.cancelled == 1) {
				t.Fatalf("cancelled %d moves, want %v", fc.cancelled, tc.cancels)
			}
			if tc.cancels && got.Transition != nil {
				t.Fatalf("answered with the move it cancelled: %+v", got.Transition)
			}
			if tc.wantStart && (fc.policy != wantPolicy || fc.history != domain.SessionInterfaceTransitionHistoryStrict) {
				t.Fatalf("switch policy %q history %q; only work in progress is interrupted, and a first switch uses strict history", fc.policy, fc.history)
			}
			if fc.spawned != tc.wantSpawn {
				t.Fatalf("spawned = %v, want %v", fc.spawned, tc.wantSpawn)
			}
			if tc.wantSpawn && fc.spawnedCfg.RequestedMode != domain.SessionModeChat {
				t.Fatalf("spawned mode = %q, want chat", fc.spawnedCfg.RequestedMode)
			}
			if tc.replaced && (store.saved.Orchestrator.Harness != domain.HarnessClaudeCode || len(fc.retired) != 1) {
				t.Fatalf("replacement saved agent %q and retired %v; want claude-code and the old orchestrator", store.saved.Orchestrator.Harness, fc.retired)
			}
		})
	}
}

// An agent that is ready but cannot chat in the project's permission mode is
// swapped before the old orchestrator ends, or named as unavailable.
func TestEnsureChatSkipsAnAgentThatCannotStart(t *testing.T) {
	for _, tc := range []struct {
		name  string
		other domain.AgentHarness
		check error
		pick  domain.AgentHarness
		want  EnsureChatState
	}{
		{name: "the user's own pick meanwhile is kept", other: domain.HarnessCursor, pick: domain.HarnessCodex, want: EnsureChatReady},
		{name: "a broken driver keeps its own error", other: domain.HarnessCursor, check: ports.ErrChatDriverUnavailable},
		{name: "another agent takes over", other: domain.HarnessCursor, want: EnsureChatReady},
		{name: "no other agent", want: EnsureChatFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{
				Worker: domain.RoleOverride{Harness: domain.HarnessContinue}, Orchestrator: domain.RoleOverride{Harness: domain.HarnessContinue,
					AgentConfig: domain.AgentConfig{Model: "its-own", Permissions: domain.PermissionModeDefault}}}}
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: domain.HarnessContinue}
			store := &settingsSavingStore{fakeStore: st}
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, store: st, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"},
				chatAgents:  map[domain.AgentHarness]bool{domain.HarnessContinue: true, tc.other: true},
				cannotStart: map[domain.AgentHarness]bool{domain.HarnessContinue: true}, startCheckErr: tc.check}
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: store.projects["mer"].Config.Orchestrator.Harness, Mode: cfg.RequestedMode}
			}
			if tc.pick != "" {
				fc.onStartCheck = func() {
					project := st.projects["mer"]
					project.Config.Orchestrator.Harness = tc.pick
					st.projects["mer"] = project
				}
			}
			svc := &Service{manager: fc, store: store}
			got, err := svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{})
			if tc.pick != "" {
				if err != nil || got.State != EnsureChatWaiting || fc.spawned || len(fc.retired) != 0 {
					t.Fatalf("result = %+v, %v, spawned %v, retired %v; want the pick checked before anything ends", got, err, fc.spawned, fc.retired)
				}
				fc.chatAgents[tc.pick] = true
				fc.startChecks = nil
				got, err = svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{})
			}
			for i, check := range fc.startChecks {
				if i > 0 && (check.Harness == domain.HarnessContinue || check.AgentConfig != (domain.AgentConfig{Permissions: domain.PermissionModeDefault})) {
					t.Fatalf("check %d = %+v; want another agent, in the role's permission mode and without its model", i, check)
				}
			}
			if tc.check != nil {
				var apiErr *apierr.Error
				if !errors.As(err, &apiErr) || apiErr.Code != "CHAT_DRIVER_UNAVAILABLE" || fc.spawned || len(fc.retired) != 0 {
					t.Fatalf("error = %v, spawned %v, retired %v; want the driver's error and nothing started or ended", err, fc.spawned, fc.retired)
				}
				return
			}
			if err != nil || got.State != tc.want {
				t.Fatalf("result = %+v, %v; want %s", got, err, tc.want)
			}
			if tc.want == EnsureChatFailed {
				if got.ReasonCode != "CHAT_AGENT_UNAVAILABLE" || fc.spawned || len(fc.retired) != 0 {
					t.Fatalf("result = %+v, spawned %v, retired %v; want nothing started or ended", got, fc.spawned, fc.retired)
				}
			} else if tc.pick != "" {
				if saved := st.projects["mer"].Config.Orchestrator.Harness; saved != tc.pick || got.Session.Harness != tc.pick {
					t.Fatalf("saved %q and started %q; want the user's %q", saved, got.Session.Harness, tc.pick)
				}
			} else if want := (domain.RoleOverride{Harness: tc.other, AgentConfig: domain.AgentConfig{Permissions: domain.PermissionModeDefault}}); store.saved.Orchestrator != want {
				t.Fatalf("saved %+v, want %+v", store.saved.Orchestrator, want)
			}
		})
	}
}

// An orchestrator keeps its conversation: with none running, the most recently
// ended one comes back instead of a new one, unless it cannot.
func TestEnsureChatRestoresTheEndedOrchestrator(t *testing.T) {
	ctx := context.Background()
	older, newer := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC), time.Date(2026, 12, 9, 14, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name        string
		harness     domain.AgentHarness
		restoreErr  error
		wantRestore bool
		wantSpawn   bool
	}{
		{name: "the ended chat orchestrator comes back", harness: domain.HarnessClaudeCode, wantRestore: true},
		{name: "one that cannot come back is replaced", harness: domain.HarnessClaudeCode, restoreErr: sessionmanager.ErrNotRestorable, wantRestore: true, wantSpawn: true},
		{name: "one whose agent has no chat is not restored", harness: "aider", wantSpawn: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat, Harness: tc.harness, IsTerminated: true, CreatedAt: newer, UpdatedAt: newer}
			st.sessions["mer-0"] = domain.SessionRecord{ID: "mer-0", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat, Harness: tc.harness, IsTerminated: true, CreatedAt: older, UpdatedAt: older}
			back := st.sessions["mer-1"]
			back.IsTerminated = false
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{restoreErr: tc.restoreErr, restoreResult: sessionmanager.RestoreResult{Session: back}}, chatAgents: map[domain.AgentHarness]bool{domain.HarnessClaudeCode: true}, store: st}
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: domain.HarnessClaudeCode, Mode: cfg.RequestedMode}
			}
			svc := &Service{manager: fc, store: &settingsSavingStore{fakeStore: st}}

			got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{})
			if err != nil {
				t.Fatalf("EnsureChatOrchestrator: %v", err)
			}
			if tc.wantRestore != (len(fc.restoredIDs) == 1 && fc.restoredIDs[0] == "mer-1") {
				t.Fatalf("restored %v, want the newest ended orchestrator restored: %v", fc.restoredIDs, tc.wantRestore)
			}
			if fc.spawned != tc.wantSpawn {
				t.Fatalf("spawned = %v, want %v", fc.spawned, tc.wantSpawn)
			}
			wantID := domain.SessionID("mer-1")
			if tc.wantSpawn {
				wantID = "mer-9"
			}
			if got.State != EnsureChatReady || got.Session == nil || got.Session.ID != wantID {
				t.Fatalf("result = %+v, want %s ready", got, wantID)
			}
		})
	}
}

// Replacing an orchestrator saves the project's orchestrator agent, so an
// operate token is refused it while a manage token may; switching a terminal
// orchestrator to Chat stays at operate.
func TestEnsureChatReplacementNeedsManage(t *testing.T) {
	for _, tc := range []struct {
		level    string
		replaced bool
	}{{access.LevelOperate, false}, {access.LevelManage, true}} {
		t.Run(tc.level, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "aider"}
			store := &settingsSavingStore{fakeStore: st}
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"}, chatAgents: map[domain.AgentHarness]bool{domain.HarnessClaudeCode: true}}
			fc.store = st
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: store.projects["mer"].Config.Orchestrator.Harness, Mode: cfg.RequestedMode}
			}
			svc := &Service{manager: fc, store: store}
			grant, err := access.NewGrant(tc.level, []string{"mer"}, time.Time{})
			if err != nil {
				t.Fatal(err)
			}
			ctx := access.WithCaller(context.Background(), access.Caller{Kind: access.CallerToken, Grant: &grant})
			got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{})
			if err != nil {
				t.Fatalf("EnsureChatOrchestrator: %v", err)
			}
			if got.Replaced != tc.replaced {
				t.Fatalf("result = %+v, want replaced %v", got, tc.replaced)
			}
			if !tc.replaced && (got.ReasonCode != "ORCHESTRATOR_REPLACE_NEEDS_MANAGE" || store.saved.Orchestrator.Harness != "" || len(fc.retired) != 0 || fc.spawned) {
				t.Fatalf("operate token changed the project: result %+v, saved %q, retired %v, spawned %v", got, store.saved.Orchestrator.Harness, fc.retired, fc.spawned)
			}
		})
	}
}

// Replacing waits for a running turn, and a first start or a replacement
// picks the first Chat agent that can run here, saving only what changes.
func TestEnsureChatPicksARunnableAgentAndWaitsForTheTurn(t *testing.T) {
	ctx := context.Background()
	newService := func(seed func(*fakeStore), cfg domain.ProjectConfig, agents map[domain.AgentHarness]bool, busy bool) (*Service, *ensureChatCommander, *settingsSavingStore) {
		st := newFakeStore()
		st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: cfg}
		seed(st)
		store := &settingsSavingStore{fakeStore: st}
		fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"}, chatAgents: agents, busy: busy}
		fc.store = st
		fc.spawnFunc = func(c ports.SpawnConfig) domain.SessionRecord {
			return domain.SessionRecord{ID: "mer-9", ProjectID: c.ProjectID, Kind: c.Kind, Harness: store.projects["mer"].Config.Orchestrator.Harness, Mode: c.RequestedMode}
		}
		return &Service{manager: fc, store: store}, fc, store
	}
	tui := func(st *fakeStore) {
		st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "aider"}
	}
	aider := domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: "aider"}}
	codexOnly := map[domain.AgentHarness]bool{domain.HarnessCodex: true}

	svc, fc, store := newService(tui, aider, codexOnly, true)
	got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{})
	if err != nil || got.State != EnsureChatWaiting || fc.spawned || store.saved.Orchestrator.Harness != "" {
		t.Fatalf("busy orchestrator: %+v, %v, spawned %v, saved %q; want waiting and nothing changed", got, err, fc.spawned, store.saved.Orchestrator.Harness)
	}

	svc, fc, store = newService(tui, aider, codexOnly, false)
	got, err = svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{})
	if err != nil || got.State != EnsureChatReady || !got.Replaced || store.saved.Orchestrator.Harness != domain.HarnessCodex || len(fc.retired) != 1 {
		t.Fatalf("idle replacement: %+v, %v, saved %q, retired %v; want codex", got, err, store.saved.Orchestrator.Harness, fc.retired)
	}

	svc, fc, store = newService(func(*fakeStore) {}, aider, codexOnly, false)
	got, err = svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{})
	if err != nil || got.State != EnsureChatReady || store.saved.Orchestrator.Harness != domain.HarnessCodex || fc.spawnedCfg.RequestedMode != domain.SessionModeChat {
		t.Fatalf("first start: %+v, %v, saved %q; want a Chat orchestrator on codex", got, err, store.saved.Orchestrator.Harness)
	}
}

// Each return to V2 keeps the Chat orchestrator that replaced a terminal one, and leaves alone the terminal the user
// reopened in V1, so its conversation can be reopened after any number of round trips.
func TestEnsureChatKeepsAReopenedTerminalOverRoundTrips(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: "opencode"}}}
	started := time.Now().Add(-time.Hour)
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "opencode", CreatedAt: started}
	fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"},
		chatAgents: map[domain.AgentHarness]bool{"opencode": true}, store: st}
	fc.spawnFunc = func(c ports.SpawnConfig) domain.SessionRecord {
		return domain.SessionRecord{ID: "mer-2", ProjectID: c.ProjectID, Kind: c.Kind, Harness: "opencode", Mode: c.RequestedMode, CreatedAt: started.Add(time.Minute)}
	}
	svc := &Service{manager: fc, store: &settingsSavingStore{fakeStore: st}}
	first, err := svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{})
	if err != nil || !first.Replaced || len(fc.retired) != 1 {
		t.Fatalf("first open: %+v, %v, retired %v; want the terminal replaced", first, err, fc.retired)
	}
	st.sessions["mer-2"] = first.Session.SessionRecord
	for trip := 2; trip <= 3; trip++ {
		reopened := st.sessions["mer-1"]
		reopened.IsTerminated = false
		st.sessions["mer-1"] = reopened
		got, err := svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{})
		if err != nil || got.State != EnsureChatReady || got.Session.ID != "mer-2" || got.Replaced {
			t.Fatalf("open %d: %+v, %v; want the same chat", trip, got, err)
		}
		if len(fc.retired) != 1 || len(fc.started) != 0 || st.sessions["mer-1"].IsTerminated {
			t.Fatalf("open %d: retired %v, switched %v; want the reopened terminal left running", trip, fc.retired, fc.started)
		}
	}
}

// A readiness check that fails says nothing about the agent, so ensure-chat
// waits and asks again: it never retires the orchestrator or changes the
// project's agent over one failed probe.
func TestEnsureChatWaitsWhenReadinessCannotBeChecked(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: "aider"}}}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "aider"}
	store := &settingsSavingStore{fakeStore: st}
	fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"},
		chatAgents: map[domain.AgentHarness]bool{domain.HarnessCodex: true}, readinessErr: errors.New("probe timed out")}
	fc.store = st
	fc.spawnFunc = func(c ports.SpawnConfig) domain.SessionRecord {
		return domain.SessionRecord{ID: "mer-9", ProjectID: c.ProjectID, Kind: c.Kind, Harness: store.projects["mer"].Config.Orchestrator.Harness, Mode: c.RequestedMode}
	}
	svc := &Service{manager: fc, store: store}
	got, err := svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{})
	if err != nil || got.State != EnsureChatWaiting || got.ReasonCode != "AGENT_READINESS_UNKNOWN" {
		t.Fatalf("result %+v, err %v; want waiting on an unknown readiness", got, err)
	}
	if len(fc.retired) != 0 || fc.spawned || store.saved.Orchestrator.Harness != "" {
		t.Fatalf("retired %v, spawned %v, saved %q; want nothing changed", fc.retired, fc.spawned, store.saved.Orchestrator.Harness)
	}

	// Once the check answers, the same ask replaces it as before.
	fc.readinessErr = nil
	got, err = svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{})
	if err != nil || got.State != EnsureChatReady || !got.Replaced || store.saved.Orchestrator.Harness != domain.HarnessCodex {
		t.Fatalf("after the check answers: %+v, %v, saved %q; want a replacement on codex", got, err, store.saved.Orchestrator.Harness)
	}
}

// A saved agent that runs Chat but cannot hand a live session over (Pi) is
// kept: the orchestrator is replaced on the same agent, nothing is saved, and
// an operate token may do it.
func TestEnsureChatKeepsARunnableSavedAgent(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{
		Orchestrator: domain.RoleOverride{Harness: "pi"}, Worker: domain.RoleOverride{Harness: "aider"}}}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "pi"}
	store := &settingsSavingStore{fakeStore: st}
	fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"},
		chatAgents: map[domain.AgentHarness]bool{"pi": true}}
	fc.store = st
	fc.spawnFunc = func(c ports.SpawnConfig) domain.SessionRecord {
		return domain.SessionRecord{ID: "mer-9", ProjectID: c.ProjectID, Kind: c.Kind, Harness: "pi", Mode: c.RequestedMode}
	}
	svc := &Service{manager: fc, store: store}
	grant, err := access.NewGrant(access.LevelOperate, []string{"mer"}, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := access.WithCaller(context.Background(), access.Caller{Kind: access.CallerToken, Grant: &grant})
	got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{})
	if err != nil || got.State != EnsureChatReady || !got.Replaced || len(fc.retired) != 1 || store.saved.Orchestrator.Harness != "" {
		t.Fatalf("result %+v, err %v, retired %v, saved %q; want a replacement on pi with nothing saved", got, err, fc.retired, store.saved.Orchestrator.Harness)
	}
}

// An orchestrator whose agent has no Chat driver at all is left as it is: no
// replacement, no new orchestrator and no change to the project's agent.
func TestEnsureChatLeavesAnAgentWithNoChatAlone(t *testing.T) {
	for _, tc := range []struct {
		name string
		seed func(*fakeStore)
	}{
		{name: "a running terminal orchestrator", seed: func(st *fakeStore) {
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "aider"}
		}},
		{name: "a first start", seed: func(*fakeStore) {}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: "aider"}}}
			tc.seed(st)
			store := &settingsSavingStore{fakeStore: st}
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "CHAT_UNSUPPORTED"},
				chatAgents: map[domain.AgentHarness]bool{domain.HarnessCodex: true}, noDriver: map[domain.AgentHarness]bool{"aider": true}, store: st}
			svc := &Service{manager: fc, store: store}
			got, err := svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{})
			if err != nil || got.State != EnsureChatFailed || got.ReasonCode != "CHAT_UNSUPPORTED" {
				t.Fatalf("result %+v, err %v; want CHAT_UNSUPPORTED", got, err)
			}
			if fc.spawned || len(fc.retired) != 0 || store.saved.Orchestrator.Harness != "" {
				t.Fatalf("spawned %v, retired %v, saved %q; want nothing changed", fc.spawned, fc.retired, store.saved.Orchestrator.Harness)
			}
		})
	}
}

// Once the old orchestrator is gone, a failed save of the new agent still
// starts the replacement on that agent, so the project never ends up with no
// orchestrator.
func TestEnsureChatStartsTheReplacementWhenTheSaveFails(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: "aider"}}}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "aider"}
	store := &settingsSavingStore{fakeStore: st, saveErr: context.DeadlineExceeded}
	fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"},
		chatAgents: map[domain.AgentHarness]bool{domain.HarnessCodex: true}}
	fc.store = st
	fc.spawnFunc = func(c ports.SpawnConfig) domain.SessionRecord {
		return domain.SessionRecord{ID: "mer-9", ProjectID: c.ProjectID, Kind: c.Kind, Harness: c.Harness, Mode: c.RequestedMode}
	}
	svc := &Service{manager: fc, store: store}
	got, err := svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{})
	if err != nil || got.State != EnsureChatReady || len(fc.retired) != 1 || !fc.spawned {
		t.Fatalf("result %+v, err %v, retired %v, spawned %v; want the replacement started", got, err, fc.retired, fc.spawned)
	}
	if fc.spawnedCfg.Harness != domain.HarnessCodex {
		t.Fatalf("replacement harness = %q, want codex", fc.spawnedCfg.Harness)
	}

	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{
		Worker: domain.RoleOverride{Harness: domain.HarnessOpenCode}, Orchestrator: domain.RoleOverride{Harness: "aider"}}}
	delete(st.sessions, "mer-9")
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "aider"}
	fc.chatAgents = map[domain.AgentHarness]bool{domain.HarnessOpenCode: true}
	bothVersions := map[string]domain.AgentReadinessSnapshot{}
	for _, id := range []string{"opencode", "opencode-v2"} {
		bothVersions[id] = domain.AgentReadinessSnapshot{ID: id, Installation: domain.AgentInstallationObservation{State: domain.AgentInstallationInstalled}}
	}
	svc = &Service{manager: fc, store: store, agentReadiness: &perAgentReadiness{snapshots: bothVersions}}
	if _, err := svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{}); err != nil {
		t.Fatal(err)
	}
	if fc.spawnedCfg.Harness != domain.HarnessOpenCodeV2 {
		t.Fatalf("replacement harness = %q, want the checked OpenCode 2", fc.spawnedCfg.Harness)
	}
}

type orchestratorIDStore struct {
	*fakeStore
	ensured []string
}

func (s *orchestratorIDStore) EnsureProjectOrchestratorID(_ context.Context, id string) (string, error) {
	s.ensured = append(s.ensured, id)
	return "6f1c2a7e-0d7b-4c51-9b7e-2f1f3c4d5e6f", nil
}

// Opening a project's orchestrator in V2 is its first use there, so it gets
// its permanent id.
func TestEnsureChatGivesTheOrchestratorItsID(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	store := &orchestratorIDStore{fakeStore: st}
	fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, chatAgents: map[domain.AgentHarness]bool{domain.HarnessClaudeCode: true}, store: st}
	svc := &Service{manager: fc, store: store}
	if got, err := svc.EnsureChatOrchestrator(context.Background(), "mer", EnsureChatInput{}); err != nil || got.State != EnsureChatReady {
		t.Fatalf("EnsureChatOrchestrator = %+v, %v", got, err)
	}
	if len(store.ensured) != 1 || store.ensured[0] != "mer" {
		t.Fatalf("ensured ids for %v, want mer", store.ensured)
	}
}

type orchestratorV2MarkerStore struct {
	*fakeStore
	conversation *domain.ConversationRecord
	written      []domain.ConversationActivity
	marked       []string
	unmarkFails  int
}

func (s *orchestratorV2MarkerStore) ConversationActivities(context.Context, string) ([]domain.ConversationActivity, error) {
	return s.written, nil
}

func (s *orchestratorV2MarkerStore) ConversationForSession(context.Context, domain.SessionID) (domain.ConversationRecord, error) {
	if s.conversation == nil {
		return domain.ConversationRecord{}, errors.New("no conversation yet")
	}
	return *s.conversation, nil
}

func (s *orchestratorV2MarkerStore) UpsertActivity(_ context.Context, _, _ string, activity domain.ConversationActivity, _ time.Time) error {
	s.written = append(s.written, activity)
	return nil
}

func (s *orchestratorV2MarkerStore) MarkProjectOrchestratorV2(_ context.Context, id string) (bool, error) {
	s.marked = append(s.marked, id)
	p := s.projects[id]
	identity := domain.OrchestratorIdentity{}
	if p.Config.Identity != nil {
		identity = *p.Config.Identity
	}
	identity.V2Marked = true
	p.Config.Identity = &identity
	s.projects[id] = p
	return true, nil
}

func (s *orchestratorV2MarkerStore) UnmarkProjectOrchestratorV2(_ context.Context, id string) (bool, error) {
	if s.unmarkFails > 0 {
		s.unmarkFails--
		return false, errors.New("database is locked")
	}
	p := s.projects[id]
	if p.Config.Identity != nil {
		identity := *p.Config.Identity
		identity.V2Marked = false
		p.Config.Identity = &identity
		s.projects[id] = p
	}
	return true, nil
}

func (s *orchestratorV2MarkerStore) ListProjects(context.Context) ([]domain.ProjectRecord, error) {
	out := make([]domain.ProjectRecord, 0, len(s.projects))
	for _, p := range s.projects {
		out = append(out, p)
	}
	return out, nil
}

// Turning Orchestrator V2 off marks where each bot's conversation went back
// to V1, once, and only for projects that were in V2; the next move to V2 is
// then marked again, with a marker of its own.
func TestMarkOrchestratorsV1MarksEachStayInV2Once(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Ops", V2Marked: true}}}
	st.projects["old"] = domain.ProjectRecord{ID: "old", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Old"}}}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	st.sessions["old-1"] = domain.SessionRecord{ID: "old-1", ProjectID: "old", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	store := &orchestratorV2MarkerStore{fakeStore: st, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 20}}
	svc := &Service{manager: &ensureChatCommander{fakeCommander: &fakeCommander{}}, store: store}

	for range 2 {
		svc.MarkOrchestratorsV1(ctx)
	}
	if len(store.written) != 1 {
		t.Fatalf("written = %+v, want one V2 → V1 marker", store.written)
	}
	back := store.written[0]
	if back.Kind != domain.ActivityKindSystem || back.ProviderItemID != domain.OrchestratorV1ProviderItemID+"@20" ||
		!strings.Contains(string(back.Detail), domain.OrchestratorV1Event) {
		t.Fatalf("marker = %+v", back)
	}
	if st.projects["mer"].Config.Identity.V2Marked {
		t.Fatal("the project is still marked as in V2")
	}

	// An orchestrator that has ended keeps its conversation, so it is marked too.
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat, IsTerminated: true}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Ops", V2Marked: true}}}
	store.written = append(store.written, domain.ConversationActivity{ProviderItemID: domain.OrchestratorV2ProviderItemID + "@22"})
	store.conversation.LatestSequence = 25
	svc.MarkOrchestratorsV1(ctx)
	if len(store.written) != 3 || store.written[2].ProviderItemID != domain.OrchestratorV1ProviderItemID+"@25" || st.projects["mer"].Config.Identity.V2Marked {
		t.Fatalf("written = %+v, want a V2 → V1 marker in the ended orchestrator's conversation", store.written)
	}
	store.conversation.LatestSequence = 26
	svc.markOrchestratorV1(ctx, store, "mer")
	if len(store.written) != 3 {
		t.Fatalf("written = %+v, want no second V2 → V1 marker from a save that read the project before the first one cleared it", store.written)
	}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Ops", V2Marked: true}}}
	store.written = append(store.written, domain.ConversationActivity{ProviderItemID: domain.OrchestratorV2ProviderItemID + "@27"})
	store.unmarkFails = 1
	svc.MarkOrchestratorsV1(ctx)
	store.conversation.LatestSequence = 29
	svc.MarkOrchestratorsV1(ctx)
	if len(store.written) != 5 || store.written[4].ProviderItemID != domain.OrchestratorV1ProviderItemID+"@26" || st.projects["mer"].Config.Identity.V2Marked {
		t.Fatalf("written = %+v, want one V2 → V1 marker when clearing the project's mark failed once", store.written)
	}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	store.written = store.written[:1]

	store.conversation.LatestSequence = 31
	if got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{}); err != nil || got.State != EnsureChatReady {
		t.Fatalf("EnsureChatOrchestrator = %+v, %v; want ready", got, err)
	}
	if len(store.written) != 2 || store.written[1].ProviderItemID != domain.OrchestratorV2ProviderItemID+"@31" {
		t.Fatalf("written = %+v, want a second V1 → V2 marker of its own", store.written)
	}
}

// The first time a project's orchestrator is ready in V2, its V1 history gets
// one "V1 → V2" line; a conversation with no history, or one already marked,
// gets none.
func TestEnsureChatMarksTheMoveToV2Once(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name         string
		marked       bool
		conversation *domain.ConversationRecord
		wantWritten  bool
		wantMarked   bool
	}{
		{name: "V1 history gets the marker", conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}, wantWritten: true, wantMarked: true},
		{name: "a marked project gets none", marked: true, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}},
		{name: "no history needs none", conversation: &domain.ConversationRecord{ID: "c1"}, wantMarked: true},
		{name: "a conversation not written yet waits", conversation: nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Ops", V2Marked: tc.marked}}}
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
			store := &orchestratorV2MarkerStore{fakeStore: st, conversation: tc.conversation}
			svc := &Service{manager: &ensureChatCommander{fakeCommander: &fakeCommander{}}, store: store}

			for range 2 {
				got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{})
				if err != nil || got.State != EnsureChatReady {
					t.Fatalf("EnsureChatOrchestrator = %+v, %v; want ready", got, err)
				}
			}
			if tc.wantWritten != (len(store.written) == 1) || len(store.written) > 1 {
				t.Fatalf("written = %+v, want one marker: %v", store.written, tc.wantWritten)
			}
			if tc.wantWritten {
				marker := store.written[0]
				if marker.Kind != domain.ActivityKindSystem || marker.ProviderItemID != domain.OrchestratorV2ProviderItemID+"@14" ||
					!strings.Contains(string(marker.Detail), domain.OrchestratorV2Event) {
					t.Fatalf("marker = %+v", marker)
				}
			}
			if tc.wantMarked != (len(store.marked) == 1) || len(store.marked) > 1 {
				t.Fatalf("marked = %v, want the project marked once: %v", store.marked, tc.wantMarked)
			}
		})
	}
}

// An orchestrator that moves from V1 greets once per stay in V2, and only when
// its first-open setup is done, whichever of the two comes last.
func TestMoveToV2GreetsOnce(t *testing.T) {
	ctx := t.Context()
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Ops"}}}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	store := &orchestratorV2MarkerStore{fakeStore: st, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}}
	c := &greetingCommander{fakeCommander: &fakeCommander{}, notes: make(chan [2]string, 4)}
	svc := &Service{manager: c, store: store}
	svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 })
	open := func() {
		t.Helper()
		if got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{}); err != nil || got.State != EnsureChatReady {
			t.Fatalf("EnsureChatOrchestrator = %+v, %v; want ready", got, err)
		}
	}
	expect := func(when, want string) {
		t.Helper()
		select {
		case note := <-c.notes:
			if want == "" || !strings.Contains(note[0], want) {
				t.Fatalf("%s: greeting = %q, want %q", when, note[0], want)
			}
		case <-time.After(100 * time.Millisecond):
			if want != "" {
				t.Fatalf("%s: no greeting", when)
			}
		}
	}

	open()
	expect("before setup", "")
	st.projects["mer"].Config.Identity.SetUp = true
	svc.GreetSetUpOrchestrator(ctx, "mer")
	expect("after setup", "only what they will get from you")
	open()
	svc.GreetSetUpOrchestrator(ctx, "mer")
	expect("opened again", "")

	svc.MarkOrchestratorsV1(ctx)
	svc.OrchestratorMovedToChat(ctx, "mer-1", true)
	open()
	expect("moved with its work", "")

	svc.MarkOrchestratorsV1(ctx)
	store.conversation = &domain.ConversationRecord{ID: "c2"}
	open()
	expect("back in V2 on an empty chat", "Hi, I'm Ops.")

	svc.MarkOrchestratorsV1(ctx)
	asleep := st.sessions["mer-1"]
	c.restoreResult.Session = asleep
	asleep.Activity.State = domain.ActivityExited
	st.sessions["mer-1"] = asleep
	open()
	expect("back in V2 with a sleeping agent", "only what they will get from you")
	expect("woken by the switch", "")
	if len(c.resumed) != 1 {
		t.Fatalf("resumed = %v, want the switch to wake it once", c.resumed)
	}
}

// An ended orchestrator greets as it is restored, before its chat is ready, and the switch line still comes first.
func TestOrchestratorMarksTheMoveToV2BeforeItGreets(t *testing.T) {
	sess := domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	for path, greet := range map[string]func(*Service){
		"a restore":     func(svc *Service) { svc.greetReturningOrchestrator(t.Context(), domain.Session{SessionRecord: sess}) },
		"setup is over": func(svc *Service) { svc.GreetSetUpOrchestrator(t.Context(), "mer") },
	} {
		for mode, want := range map[domain.OrchestratorMode]int{domain.OrchestratorModeV1: 0, domain.OrchestratorModeV2: 1} {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Ops", SetUp: true}}}
			st.sessions["mer-1"] = sess
			store := &orchestratorV2MarkerStore{fakeStore: st, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}}
			c := &greetingCommander{fakeCommander: &fakeCommander{}, notes: make(chan [2]string, 1)}
			svc := &Service{manager: c, store: store}
			svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return mode })
			greet(svc)
			if len(store.written) != want {
				t.Fatalf("%s in %s: switch lines = %d, want %d", path, mode, len(store.written), want)
			}
		}
	}
}

type racedResumeCommander struct {
	*greetingCommander
	resume func(context.Context) (sessionmanager.RestoreResult, error)
}

func (c *racedResumeCommander) ResumeAgentWithMode(ctx context.Context, _ domain.SessionID) (sessionmanager.RestoreResult, error) {
	return c.resume(ctx)
}

// Something else waking the sleeping agent first, such as the daemon's own relaunch, neither loses the greeting nor doubles it.
func TestMoveToV2GreetsOnceWhenAnotherWakeWins(t *testing.T) {
	for _, winner := range []string{"daemon", "user"} {
		t.Run(winner, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Ops", SetUp: true}}}
			rec := domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
			rec.Activity.State = domain.ActivityExited
			st.sessions["mer-1"] = rec
			store := &orchestratorV2MarkerStore{fakeStore: st, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}}
			type userResume struct{}
			started, finish, refused := make(chan struct{}), make(chan struct{}), make(chan error)
			c := &racedResumeCommander{&greetingCommander{fakeCommander: &fakeCommander{}, notes: make(chan [2]string, 4)},
				func(ctx context.Context) (sessionmanager.RestoreResult, error) {
					if ctx.Value(userResume{}) != nil {
						close(started)
						<-finish
						return sessionmanager.RestoreResult{Session: rec}, nil
					}
					return sessionmanager.RestoreResult{}, <-refused
				}}
			svc := &Service{manager: c, store: store}
			svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 })
			if winner == "user" {
				go func() { _, _ = svc.ResumeAgent(context.WithValue(context.Background(), userResume{}, true), "mer-1") }()
				<-started
			}
			ctx, cancel := context.WithCancel(t.Context())
			if got, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{}); err != nil || got.State != EnsureChatReady {
				t.Fatalf("EnsureChatOrchestrator = %+v, %v; want ready", got, err)
			}
			cancel()
			for _, err := range []error{sessionmanager.ErrResumeInProgress, sessionmanager.ErrAgentNotExited} {
				select {
				case refused <- err:
				case <-time.After(5 * time.Second):
					t.Fatal("gave up on waking it while another wake ran")
				}
			}
			if winner == "user" {
				select {
				case <-c.notes:
					t.Fatal("greeted beside the user's own resume")
				case <-time.After(50 * time.Millisecond):
				}
				close(finish)
			}
			select {
			case <-c.notes:
			case <-time.After(5 * time.Second):
				t.Fatal("no greeting")
			}
			select {
			case <-c.notes:
				t.Fatal("greeted twice")
			case <-time.After(2 * orchestratorGreetingRetry):
			}
		})
	}
}

// firstFocusStore adds the converted orchestrator's one question to the marker store.
type firstFocusStore struct {
	*orchestratorV2MarkerStore
	marked chan struct{}
}

func (s *firstFocusStore) MarkFirstFocusAsked(_ context.Context, _ string) error {
	s.marked <- struct{}{}
	return nil
}

// A project that became an orchestrator on the move to V2 is asked what to focus on, once, only while it has no objective.
func TestConvertedOrchestratorAsksForTodaysFocus(t *testing.T) {
	for name, tc := range map[string]struct {
		identity domain.OrchestratorIdentity
		asks     bool
	}{
		"to ask":           {domain.OrchestratorIdentity{Name: "Ops", SetUp: true, FirstFocus: domain.FirstFocusAsk}, true},
		"asked before":     {domain.OrchestratorIdentity{Name: "Ops", SetUp: true, FirstFocus: domain.FirstFocusAsked}, false},
		"has an objective": {domain.OrchestratorIdentity{Name: "Ops", SetUp: true, FirstFocus: domain.FirstFocusAsk, Objective: "Keep CI green."}, false},
	} {
		t.Run(name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &tc.identity}}
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
			store := &firstFocusStore{&orchestratorV2MarkerStore{fakeStore: st, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}}, make(chan struct{}, 1)}
			c := &greetingCommander{fakeCommander: &fakeCommander{}, notes: make(chan [2]string, 4)}
			svc := &Service{manager: c, store: store}
			svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 })
			if _, err := svc.EnsureChatOrchestrator(t.Context(), "mer", EnsureChatInput{}); err != nil {
				t.Fatal(err)
			}
			select {
			case note := <-c.notes:
				if got := strings.Contains(note[0], "What would you like me to focus on today?"); got != tc.asks {
					t.Fatalf("asked = %v, want %v:\n%s", got, tc.asks, note[0])
				}
			case <-time.After(time.Second):
				t.Fatal("no greeting")
			}
			select {
			case <-store.marked:
				if !tc.asks {
					t.Fatal("marked asked without asking")
				}
			case <-time.After(100 * time.Millisecond):
				if tc.asks {
					t.Fatal("not marked asked, so it would ask again")
				}
			}
		})
	}
}

// Another computer may still be in V1 when the user answers its project's setup; the question waits for V2.
func TestFirstFocusQuestionWaitsForV2(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{
		Name: "Ops", SetUp: true, V2Marked: true, FirstFocus: domain.FirstFocusAsk}}}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	store := &firstFocusStore{&orchestratorV2MarkerStore{fakeStore: st, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}}, make(chan struct{}, 4)}
	c := &greetingCommander{fakeCommander: &fakeCommander{}, notes: make(chan [2]string, 4)}
	mode := domain.OrchestratorModeV1
	svc := &Service{manager: c, store: store}
	svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return mode })
	if _, err := svc.EnsureChatOrchestrator(t.Context(), "mer", EnsureChatInput{}); err != nil {
		t.Fatal(err)
	}
	select {
	case note := <-c.notes:
		t.Fatalf("asked in V1: %v", note)
	case <-time.After(100 * time.Millisecond):
	}
	mode = domain.OrchestratorModeV2
	svc.AskPendingFirstFocus(t.Context())
	select {
	case note := <-c.notes:
		if !strings.Contains(note[0], "What would you like me to focus on today?") {
			t.Fatalf("note = %q", note[0])
		}
	case <-time.After(time.Second):
		t.Fatal("the question was lost")
	}
}

// notingCommander is ensureChatCommander that also takes greetings.
type notingCommander struct {
	*ensureChatCommander
	notes chan string
}

func (c *notingCommander) SendWithClientMessageID(_ context.Context, _ domain.SessionID, text, _ string) error {
	c.notes <- text
	return nil
}

// The first question waits for a terminal's history, so it can recap it, and is not lost by waiting.
func TestFirstFocusQuestionWaitsForTheTerminalsHistory(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{
		Name: "Ops", SetUp: true, FirstFocus: domain.FirstFocusAsk}}}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
	store := &firstFocusStore{&orchestratorV2MarkerStore{fakeStore: st, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}}, make(chan struct{}, 4)}
	c := &notingCommander{&ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{
		Transition: &domain.SessionInterfaceTransition{SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
			Phase: domain.SessionInterfaceTransitionActivating}}}, make(chan string, 4)}
	svc := &Service{manager: c, store: store}
	svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 })
	open := func(want EnsureChatState) {
		t.Helper()
		svc.GreetSetUpOrchestrator(t.Context(), "mer")
		svc.AskPendingFirstFocus(t.Context())
		if got, err := svc.EnsureChatOrchestrator(t.Context(), "mer", EnsureChatInput{}); err != nil || got.State != want {
			t.Fatalf("EnsureChatOrchestrator = %+v, %v; want %s", got, err, want)
		}
	}
	open(EnsureChatSwitching)
	select {
	case note := <-c.notes:
		t.Fatalf("asked before the history came over: %v", note)
	case <-time.After(100 * time.Millisecond):
	}
	c.status = sessionmanager.InterfaceTransitionStatus{}
	open(EnsureChatReady)
	select {
	case note := <-c.notes:
		if !strings.Contains(note, "What would you like me to focus on today?") {
			t.Fatalf("note = %q", note)
		}
	case <-time.After(time.Second):
		t.Fatal("the question was lost")
	}
	select {
	case note := <-c.notes:
		t.Fatalf("asked twice: %v", note)
	case <-time.After(100 * time.Millisecond):
	}
}

// movedWorkStore also tells where the note for the work a terminal left stands.
type movedWorkStore struct {
	*firstFocusStore
	noteID string
	note   domain.OpeningQuestion
}

func (s *movedWorkStore) OpeningQuestion(_ context.Context, _, clientMessageID string) (domain.OpeningQuestion, error) {
	if clientMessageID == s.noteID {
		return s.note, nil
	}
	return domain.OpeningQuestion{MessageID: clientMessageID}, nil
}

func (s *movedWorkStore) AskFirstFocusAgain(context.Context, string) error { return nil }

// Work or a question the move to Chat stopped comes before today's focus, which follows once that is settled, also after a restart.
func TestTodaysFocusFollowsTheWorkATerminalLeft(t *testing.T) {
	for _, kind := range []domain.OrchestratorMoveNoteKind{domain.OrchestratorMoveContinues, domain.OrchestratorMoveAsksAgain} {
		for _, restart := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s restart=%v", kind, restart), func(t *testing.T) {
				st := newFakeStore()
				st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{
					Name: "Ops", SetUp: true, V2Marked: true, FirstFocus: domain.FirstFocusAsk}}}
				sess := domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
				st.sessions["mer-1"] = sess
				store := &movedWorkStore{noteID: domain.OrchestratorMoveNoteMessageID(kind, "move-1"), firstFocusStore: &firstFocusStore{
					&orchestratorV2MarkerStore{fakeStore: st, conversation: &domain.ConversationRecord{ID: "c1", LatestSequence: 14}}, make(chan struct{}, 4)}}
				c := &notingCommander{&ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{
					Transition: &domain.SessionInterfaceTransition{ID: "move-1", SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
						Phase: domain.SessionInterfaceTransitionActivating}}}, make(chan string, 4)}
				start := func() *Service {
					svc := &Service{manager: c, store: store}
					svc.SetOrchestratorMode(func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 })
					return svc
				}
				svc := start()
				svc.OrchestratorMovedToChat(t.Context(), "mer-1", true)
				c.status.Transition.Phase = domain.SessionInterfaceTransitionCompleted
				open := func(when string, state domain.ActivityState, note domain.OpeningQuestion, asks bool) {
					t.Helper()
					sess.Activity.State, store.note = state, note
					st.sessions["mer-1"] = sess
					if _, err := svc.EnsureChatOrchestrator(t.Context(), "mer", EnsureChatInput{}); err != nil {
						t.Fatal(err)
					}
					select {
					case text := <-c.notes:
						if !asks || !strings.Contains(text, "What would you like me to focus on today?") {
							t.Fatalf("%s: note = %q", when, text)
						}
					case <-time.After(100 * time.Millisecond):
						if asks {
							t.Fatalf("%s: today's focus was not asked", when)
						}
					}
				}
				open("the note is on its way", domain.ActivityIdle, domain.OpeningQuestion{}, false)
				open("before the agent took it", domain.ActivityIdle, domain.OpeningQuestion{Sent: true, Running: true}, false)
				if restart {
					svc = start()
				}
				open("question open", domain.ActivityWaitingInput, domain.OpeningQuestion{Sent: true}, false)
				open("still working on it", domain.ActivityActive, domain.OpeningQuestion{Sent: true}, false)
				open("settled", domain.ActivityIdle, domain.OpeningQuestion{Sent: true}, true)
				open("opened again", domain.ActivityIdle, domain.OpeningQuestion{Sent: true}, false)
			})
		}
	}
}

// stoppedWorkFake also remembers whose request a replacement still has to get.
type stoppedWorkFake struct {
	*settingsSavingStore
	mu      sync.Mutex
	cleared chan struct{}
}

func (s *stoppedWorkFake) GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settingsSavingStore.GetProject(ctx, id)
}

func (s *stoppedWorkFake) set(id string, work *domain.StoppedOrchestratorWork) {
	s.mu.Lock()
	defer s.mu.Unlock()
	project := s.projects[id]
	project.Config.Identity = &domain.OrchestratorIdentity{StoppedWork: work}
	s.projects[id] = project
}

func (s *stoppedWorkFake) SetProjectStoppedWork(_ context.Context, id string, work domain.StoppedOrchestratorWork) error {
	s.set(id, &work)
	return nil
}

func (s *stoppedWorkFake) ClearProjectStoppedWork(_ context.Context, id string, _ domain.SessionID) error {
	s.set(id, nil)
	s.cleared <- struct{}{}
	return nil
}

type stoppedWorkCommander struct {
	*notingCommander
	st *fakeStore
}

func (c *stoppedWorkCommander) RetireForReplacement(ctx context.Context, id domain.SessionID) error {
	rec := c.st.sessions[id]
	rec.IsTerminated = true
	c.st.sessions[id] = rec
	return c.notingCommander.RetireForReplacement(ctx, id)
}

// The request of an orchestrator that was stopped to be replaced reaches the new one, whatever happens in between.
func TestAReplacedOrchestratorsRequestIsNotLost(t *testing.T) {
	for _, name := range []string{"the client leaves", "the start fails", "a restart before the note", "the user went on in the old terminal"} {
		t.Run(name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: "pi"}}}
			asked := time.Now().Add(-time.Hour)
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "pi",
				CreatedAt: asked, Metadata: domain.SessionMetadata{LatestUserPrompt: "ship the login page", LatestUserPromptAt: asked}}
			store := &stoppedWorkFake{settingsSavingStore: &settingsSavingStore{fakeStore: st}, cleared: make(chan struct{}, 4)}
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "INTERFACE_HANDOFF_UNSUPPORTED"},
				chatAgents: map[domain.AgentHarness]bool{"pi": true}, work: sessionmanager.TerminalWorking, store: st}
			fc.spawnFunc = func(c ports.SpawnConfig) domain.SessionRecord {
				rec := domain.SessionRecord{ID: "mer-2", ProjectID: c.ProjectID, Kind: c.Kind, Harness: "pi", Mode: c.RequestedMode, CreatedAt: time.Now()}
				st.sessions[rec.ID] = rec
				return rec
			}
			notes := make(chan string, 4)
			open := func(ctx context.Context) error {
				svc := &Service{manager: &stoppedWorkCommander{&notingCommander{fc, notes}, st}, store: store}
				_, err := svc.EnsureChatOrchestrator(ctx, "mer", EnsureChatInput{})
				return err
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			want := 1
			switch name {
			case "the client leaves":
				cancel()
				fc.spawnHook = func(ctx context.Context) {
					if ctx.Err() != nil {
						t.Error("the start stopped with the request")
					}
					if _, limited := ctx.Deadline(); !limited {
						t.Error("the start has no time limit")
					}
				}
			case "the start fails", "the user went on in the old terminal":
				fc.spawnErr = errors.New("no such agent")
				if err := open(ctx); err == nil {
					t.Fatal("the failed start was not reported")
				}
				fc.spawnErr, fc.work = nil, sessionmanager.TerminalIdle
				if name == "the user went on in the old terminal" {
					rec := st.sessions["mer-1"]
					rec.Metadata.LatestUserPromptAt = time.Now().Add(time.Second)
					st.sessions["mer-1"], want = rec, 0
				}
			case "a restart before the note":
				store.set("mer", &domain.StoppedOrchestratorWork{SessionID: "mer-1", StoppedAt: time.Now()})
				old := st.sessions["mer-1"]
				old.IsTerminated = true
				st.sessions["mer-1"] = old
				fc.spawnFunc(ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindOrchestrator, RequestedMode: domain.SessionModeChat})
			}
			if err := open(ctx); err != nil {
				t.Fatal(err)
			}
			select {
			case <-store.cleared:
			case <-time.After(5 * time.Second):
				t.Fatal("the request is still recorded")
			}
			if err := open(t.Context()); err != nil {
				t.Fatal(err)
			}
			if len(notes) != want {
				t.Fatalf("%d notes, want %d", len(notes), want)
			}
			if want == 1 {
				if note := <-notes; !strings.Contains(note, "ship the login page") {
					t.Fatalf("note = %q", note)
				}
			}
		})
	}
}
