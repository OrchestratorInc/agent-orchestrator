package sessionmanager

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// v2SpawnManager has a bypassed orchestrator mer-0 in mer, its subagent mer-1,
// that subagent's own subagent mer-2, and a second project other.
func v2SpawnManager(t *testing.T, mode domain.OrchestratorMode) (*Manager, *fakeStore, *fakeRuntime) {
	t.Helper()
	m, st, rt, _ := newManager()
	m.SetOrchestratorMode(modeSetting(&mode))
	other := st.projects["mer"]
	other.ID = "other"
	st.projects["other"] = other
	for id, rec := range map[domain.SessionID]domain.SessionRecord{
		"mer-0": {Kind: domain.KindOrchestrator},
		"mer-1": {Kind: domain.KindSubagent, ParentSessionID: "mer-0"},
		"mer-2": {Kind: domain.KindSubagent, ParentSessionID: "mer-1"},
	} {
		rec.ID, rec.ProjectID, rec.Harness, rec.Mode = id, "mer", domain.HarnessClaudeCode, domain.SessionModeChat
		rec.Metadata.Permissions = domain.PermissionModeBypassPermissions
		st.sessions[id] = rec
		st.conversations[id] = domain.ConversationRecord{
			SessionID: id, Settings: domain.ConversationSettings{ApprovalMode: domain.PermissionModeBypassPermissions},
		}
	}
	return m, st, rt
}

func TestSpawn_V2AutoCapFollowsSubagentsAndProjects(t *testing.T) {
	const bypass, auto, edits = domain.PermissionModeBypassPermissions, domain.PermissionModeAuto, domain.PermissionModeAcceptEdits
	for _, tc := range []struct {
		name      string
		mode      domain.OrchestratorMode
		parent    domain.SessionID
		project   domain.ProjectID
		setting   domain.PermissionMode
		harness   domain.AgentHarness
		requested domain.PermissionMode
		want      domain.PermissionMode
	}{
		{"other project, bypass requested", domain.OrchestratorModeV2, "mer-0", "other", "", "", bypass, ""},
		{"other project, nothing requested", domain.OrchestratorModeV2, "mer-0", "other", "", "", "", auto},
		{"other project allows bypass", domain.OrchestratorModeV2, "mer-0", "other", bypass, "", bypass, bypass},
		{"subagent, bypass requested", domain.OrchestratorModeV2, "mer-1", "mer", "", "", bypass, ""},
		{"subagent, nothing requested", domain.OrchestratorModeV2, "mer-1", "mer", "", "", "", auto},
		{"subagent, stricter requested", domain.OrchestratorModeV2, "mer-1", "mer", "", "", edits, edits},
		{"subagent, project allows bypass", domain.OrchestratorModeV2, "mer-1", "mer", bypass, "", bypass, bypass},
		{"nested subagent in another project", domain.OrchestratorModeV2, "mer-2", "other", "", "", bypass, ""},
		{"agent with its own default mode", domain.OrchestratorModeV2, "mer-1", "mer", "", domain.HarnessMastraCode, bypass, ""},
		{"V1 subagent keeps the parent's ceiling", domain.OrchestratorModeV1, "mer-1", "mer", "", "", bypass, bypass},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, rt := v2SpawnManager(t, tc.mode)
			project := st.projects[string(tc.project)]
			project.Config.Worker.AgentConfig.Permissions = tc.setting
			st.projects[string(tc.project)] = project
			_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{
				ProjectID: tc.project, Kind: domain.KindWorker, ParentSessionID: tc.parent, Harness: tc.harness,
				AgentConfig: ports.AgentConfig{Permissions: tc.requested},
			})
			if tc.want == "" {
				if !errors.Is(err, ErrSpawnPermissionExceedsPolicy) {
					t.Fatalf("spawn error = %v, want permission ceiling refusal", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got := rt.lastCfg.Env[EnvPermissionMode]; got != string(tc.want) {
				t.Fatalf("worker permission = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSpawn_V2WorkerTakesAStricterAppDefault(t *testing.T) {
	for _, tc := range []struct {
		name   string
		parent domain.SessionID
		app    domain.PermissionMode
		want   domain.PermissionMode
	}{
		{"stricter default, orchestrator", "mer-0", domain.PermissionModeAcceptEdits, domain.PermissionModeAcceptEdits},
		{"stricter default, subagent", "mer-1", domain.PermissionModeAcceptEdits, domain.PermissionModeAcceptEdits},
		{"looser default, orchestrator", "mer-0", domain.PermissionModeBypassPermissions, domain.PermissionModeAuto},
		{"looser default, subagent", "mer-1", domain.PermissionModeBypassPermissions, domain.PermissionModeAuto},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, _, rt := v2SpawnManager(t, domain.OrchestratorModeV2)
			m.defaults = claudePermissionDefaults(tc.app)
			if _, _, _, err := m.Spawn(ctx, ports.SpawnConfig{
				ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: tc.parent, Harness: domain.HarnessClaudeCode,
			}); err != nil {
				t.Fatal(err)
			}
			if got := rt.lastCfg.Env[EnvPermissionMode]; got != string(tc.want) {
				t.Fatalf("worker permission = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSpawn_FailsWhenTheOrchestratorModeCannotBeRead(t *testing.T) {
	m, st, _ := v2SpawnManager(t, domain.OrchestratorModeV2)
	unreadable := errors.New("settings unavailable")
	m.SetOrchestratorMode(func(context.Context) (domain.OrchestratorMode, error) { return "", unreadable })
	before := len(st.sessions)
	for _, parent := range []domain.SessionID{"mer-0", "mer-1"} {
		if _, _, _, err := m.Spawn(ctx, ports.SpawnConfig{
			ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: parent,
		}); !errors.Is(err, unreadable) {
			t.Fatalf("spawn from %s = %v, want the settings error", parent, err)
		}
	}
	if len(st.sessions) != before {
		t.Fatalf("sessions = %d, want %d: a refused spawn left a row", len(st.sessions), before)
	}
}

// Back in V1, before the orchestrator restarts, its workers inherit the user's
// mode, not the bypass V2 put in its place.
func TestSpawn_V1WorkerInheritsTheModeV2Replaced(t *testing.T) {
	m, st, rt := v2SpawnManager(t, domain.OrchestratorModeV1)
	conversation := st.conversations["mer-0"]
	chosen := domain.PermissionModeAcceptEdits
	conversation.ReplacedApprovalMode = &chosen
	st.conversations["mer-0"] = conversation
	if _, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "mer-0"}); err != nil {
		t.Fatal(err)
	}
	if got := rt.lastCfg.Env[EnvPermissionMode]; got != string(chosen) {
		t.Fatalf("worker permission = %q, want %q", got, chosen)
	}
}
