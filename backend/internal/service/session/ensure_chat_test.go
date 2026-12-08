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
	status    sessionmanager.InterfaceTransitionStatus
	startErr  error
	started   []domain.SessionID
	policy    domain.SessionInterfaceTransitionPolicy
	history   domain.SessionInterfaceTransitionHistoryPolicy
	chatAgent domain.AgentHarness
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

func (c *ensureChatCommander) SupportsChatHarness(h domain.AgentHarness) bool {
	return h == c.chatAgent
}

type settingsSavingStore struct {
	*fakeStore
	saved domain.ProjectConfig
}

func (s *settingsSavingStore) UpdateProjectSettings(_ context.Context, id string, _ string, cfg domain.ProjectConfig) (bool, error) {
	s.saved = cfg
	p := s.projects[id]
	p.Config = cfg
	s.projects[id] = p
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
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: tc.status, startErr: tc.startErr, chatAgent: domain.HarnessClaudeCode}
			store := &settingsSavingStore{fakeStore: st}
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: store.projects["mer"].Config.Orchestrator.Harness}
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
			if tc.wantStart && (fc.policy != domain.SessionInterfaceTransitionDrain || fc.history != domain.SessionInterfaceTransitionHistoryProvider) {
				t.Fatalf("switch policy %q history %q; a switch must drain the turn and keep history", fc.policy, fc.history)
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
			fc := &ensureChatCommander{fakeCommander: &fakeCommander{}, status: sessionmanager.InterfaceTransitionStatus{ReasonCode: "CHAT_UNSUPPORTED"}, chatAgent: domain.HarnessClaudeCode}
			fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				return domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: store.projects["mer"].Config.Orchestrator.Harness}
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
