package session

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
	busy       bool
	store      *fakeStore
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
	return nil
}

func (c *ensureChatCommander) AcknowledgeInterfaceTransitionNotice(context.Context, domain.SessionID, string) (domain.SessionInterfaceTransition, error) {
	return domain.SessionInterfaceTransition{}, nil
}

func (c *ensureChatCommander) CanRunInChat(_ context.Context, h domain.AgentHarness) bool {
	return c.chatAgents[h]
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

func (s *settingsSavingStore) SetProjectOrchestratorAgent(_ context.Context, id string, harness domain.AgentHarness) (bool, error) {
	if s.saveErr != nil {
		return false, s.saveErr
	}
	p := s.projects[id]
	p.Config.Orchestrator.Harness = harness
	p.Config.Orchestrator.AgentConfig = domain.AgentConfig{}
	s.projects[id] = p
	s.saved = p.Config
	return true, nil
}

func TestEnsureChatOrchestrator(t *testing.T) {
	ctx := context.Background()
	terminal := func(st *fakeStore) {
		st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeTUI, Harness: "aider"}
	}
	for _, tc := range []struct {
		name      string
		seed      func(*fakeStore)
		status    sessionmanager.InterfaceTransitionStatus
		startErr  error
		want      EnsureChatState
		wantStart bool
		wantSpawn bool
		replaced  bool
	}{
		{name: "no orchestrator starts one in chat", seed: func(*fakeStore) {}, want: EnsureChatReady, wantSpawn: true},
		{name: "chat orchestrator is ready", seed: func(st *fakeStore) {
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
		}, want: EnsureChatReady},
		{name: "terminal orchestrator is switched", seed: terminal, status: sessionmanager.InterfaceTransitionStatus{Supported: true}, want: EnsureChatSwitching, wantStart: true},
		{name: "a second caller joins the running switch", seed: terminal,
			status: sessionmanager.InterfaceTransitionStatus{Supported: true, Transition: &domain.SessionInterfaceTransition{Phase: domain.SessionInterfaceTransitionDraining}},
			want:   EnsureChatSwitching},
		{name: "a busy orchestrator waits", seed: terminal, status: sessionmanager.InterfaceTransitionStatus{Supported: true},
			startErr: apierr.Conflict("SESSION_AWAITING_DECISION", "waiting on a decision", nil), want: EnsureChatWaiting, wantStart: true},
		{name: "an agent with no chat is replaced", seed: terminal, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "CHAT_UNSUPPORTED"},
			want: EnsureChatReady, wantSpawn: true, replaced: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
			tc.seed(st)
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: tc.status, startErr: tc.startErr, chatAgents: map[domain.AgentHarness]bool{domain.HarnessClaudeCode: true}}
			fc.store = st
			store := &settingsSavingStore{fakeStore: st}
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: store.projects["mer"].Config.Orchestrator.Harness, Mode: cfg.RequestedMode}
			}
			svc := &Service{manager: fc, store: store}

			got, err := svc.EnsureChatOrchestrator(ctx, "mer")
			if err != nil {
				t.Fatalf("EnsureChatOrchestrator: %v", err)
			}
			if got.State != tc.want || got.Replaced != tc.replaced {
				t.Fatalf("result = %+v, want state %q replaced %v", got, tc.want, tc.replaced)
			}
			if (len(fc.started) > 0) != tc.wantStart {
				t.Fatalf("switch started = %v, want %v", fc.started, tc.wantStart)
			}
			if tc.wantStart && (fc.policy != domain.SessionInterfaceTransitionDrain || fc.history != domain.SessionInterfaceTransitionHistoryStrict) {
				t.Fatalf("switch policy %q history %q; a first switch must drain the turn and use strict history", fc.policy, fc.history)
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
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "CHAT_UNSUPPORTED"}, chatAgents: map[domain.AgentHarness]bool{domain.HarnessClaudeCode: true}}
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
			got, err := svc.EnsureChatOrchestrator(ctx, "mer")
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
		fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "CHAT_UNSUPPORTED"}, chatAgents: agents, busy: busy}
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
	got, err := svc.EnsureChatOrchestrator(ctx, "mer")
	if err != nil || got.State != EnsureChatWaiting || fc.spawned || store.saved.Orchestrator.Harness != "" {
		t.Fatalf("busy orchestrator: %+v, %v, spawned %v, saved %q; want waiting and nothing changed", got, err, fc.spawned, store.saved.Orchestrator.Harness)
	}

	svc, fc, store = newService(tui, aider, codexOnly, false)
	got, err = svc.EnsureChatOrchestrator(ctx, "mer")
	if err != nil || got.State != EnsureChatReady || !got.Replaced || store.saved.Orchestrator.Harness != domain.HarnessCodex || len(fc.retired) != 1 {
		t.Fatalf("idle replacement: %+v, %v, saved %q, retired %v; want codex", got, err, store.saved.Orchestrator.Harness, fc.retired)
	}

	svc, fc, store = newService(func(*fakeStore) {}, aider, codexOnly, false)
	got, err = svc.EnsureChatOrchestrator(ctx, "mer")
	if err != nil || got.State != EnsureChatReady || store.saved.Orchestrator.Harness != domain.HarnessCodex || fc.spawnedCfg.RequestedMode != domain.SessionModeChat {
		t.Fatalf("first start: %+v, %v, saved %q; want a Chat orchestrator on codex", got, err, store.saved.Orchestrator.Harness)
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
	got, err := svc.EnsureChatOrchestrator(ctx, "mer")
	if err != nil || got.State != EnsureChatReady || !got.Replaced || len(fc.retired) != 1 || store.saved.Orchestrator.Harness != "" {
		t.Fatalf("result %+v, err %v, retired %v, saved %q; want a replacement on pi with nothing saved", got, err, fc.retired, store.saved.Orchestrator.Harness)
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
	fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "CHAT_UNSUPPORTED"},
		chatAgents: map[domain.AgentHarness]bool{domain.HarnessCodex: true}}
	fc.store = st
	fc.spawnFunc = func(c ports.SpawnConfig) domain.SessionRecord {
		return domain.SessionRecord{ID: "mer-9", ProjectID: c.ProjectID, Kind: c.Kind, Harness: c.Harness, Mode: c.RequestedMode}
	}
	svc := &Service{manager: fc, store: store}
	got, err := svc.EnsureChatOrchestrator(context.Background(), "mer")
	if err != nil || got.State != EnsureChatReady || len(fc.retired) != 1 || !fc.spawned {
		t.Fatalf("result %+v, err %v, retired %v, spawned %v; want the replacement started", got, err, fc.retired, fc.spawned)
	}
	if fc.spawnedCfg.Harness != domain.HarnessCodex {
		t.Fatalf("replacement harness = %q, want codex", fc.spawnedCfg.Harness)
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
	if got, err := svc.EnsureChatOrchestrator(context.Background(), "mer"); err != nil || got.State != EnsureChatReady {
		t.Fatalf("EnsureChatOrchestrator = %+v, %v", got, err)
	}
	if len(store.ensured) != 1 || store.ensured[0] != "mer" {
		t.Fatalf("ensured ids for %v, want mer", store.ensured)
	}
}
