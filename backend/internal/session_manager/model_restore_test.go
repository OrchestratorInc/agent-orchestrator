package sessionmanager

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/lifecycle"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type modelRestoreSelection struct {
	name          string
	projectModel  string
	projectEffort string
	roleModel     string
	roleEffort    string
	spawnModel    string
	spawnEffort   string
	wantModel     string
	wantEffort    string
	legacy        bool
}

var (
	modelRestoreHarnesses = []domain.AgentHarness{
		domain.HarnessClaudeCode,
		domain.HarnessCodex,
		domain.HarnessCommandCode,
		domain.HarnessHermes,
	}
	modelRestoreKinds      = []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator}
	modelRestoreOperations = []string{"restore", "native_resume", "restore_all", "saved_prompt", "chat_restore", "chat_resume"}
	modelRestoreSelections = []modelRestoreSelection{
		{name: "spawn_override", projectModel: "opus", projectEffort: "low", roleModel: "sonnet", roleEffort: "medium", spawnModel: "haiku", spawnEffort: "high", wantModel: "haiku", wantEffort: "high"},
		{name: "role_default", projectModel: "opus", projectEffort: "low", roleModel: "sonnet", roleEffort: "high", wantModel: "sonnet", wantEffort: "high"},
		{name: "project_default", projectModel: "opus", projectEffort: "medium", wantModel: "opus", wantEffort: "medium"},
		{name: "custom_provider_model", projectModel: "opus", spawnModel: "provider/model-vNext", wantModel: "provider/model-vNext"},
		{name: "agent_default"},
		{name: "legacy_unknown", spawnModel: "haiku", wantModel: "haiku", legacy: true},
	}
	modelRestoreExtraHigh = modelRestoreSelection{
		name: "extra_high", spawnModel: "haiku", spawnEffort: "xhigh", wantModel: "haiku", wantEffort: "xhigh",
	}
)

type modelRestoreCase struct {
	harness   domain.AgentHarness
	kind      domain.SessionKind
	selection modelRestoreSelection
	operation string
}

// buildPairwiseModelRestoreCases constructs the minimal 42-case 2-way covering
// array over (harness, kind, selection, operation), guaranteeing 100% coverage
// of every valid pair across all 4 dimensions instead of a ~300-case Cartesian
// product.
func buildPairwiseModelRestoreCases(t *testing.T) []modelRestoreCase {
	t.Helper()
	cases := make([]modelRestoreCase, 0, len(modelRestoreSelections)*len(modelRestoreOperations)+len(modelRestoreOperations))
	for si, sel := range modelRestoreSelections {
		for oi, op := range modelRestoreOperations {
			cases = append(cases, modelRestoreCase{
				harness:   modelRestoreHarnesses[(si+oi)%len(modelRestoreHarnesses)],
				kind:      modelRestoreKinds[(si+oi/2)%len(modelRestoreKinds)],
				selection: sel,
				operation: op,
			})
		}
	}
	for oi, op := range modelRestoreOperations {
		cases = append(cases, modelRestoreCase{
			harness:   domain.HarnessCodex,
			kind:      modelRestoreKinds[oi%len(modelRestoreKinds)],
			selection: modelRestoreExtraHigh,
			operation: op,
		})
	}
	assertFullPairwiseCoverage(t, cases)
	return cases
}

func assertFullPairwiseCoverage(t *testing.T, cases []modelRestoreCase) {
	t.Helper()
	type pair struct{ a, b string }
	gotHS, gotHK, gotHO := map[pair]bool{}, map[pair]bool{}, map[pair]bool{}
	gotKS, gotKO, gotSO := map[pair]bool{}, map[pair]bool{}, map[pair]bool{}
	for _, tc := range cases {
		h, k, s, o := string(tc.harness), string(tc.kind), tc.selection.name, tc.operation
		gotHS[pair{h, s}] = true
		gotHK[pair{h, k}] = true
		gotHO[pair{h, o}] = true
		gotKS[pair{k, s}] = true
		gotKO[pair{k, o}] = true
		gotSO[pair{s, o}] = true
	}
	allSels := append(append([]modelRestoreSelection(nil), modelRestoreSelections...), modelRestoreExtraHigh)
	for _, h := range modelRestoreHarnesses {
		for _, k := range modelRestoreKinds {
			if !gotHK[pair{string(h), string(k)}] {
				t.Fatalf("missing (harness, kind) pair: (%s, %s)", h, k)
			}
		}
		for _, o := range modelRestoreOperations {
			if !gotHO[pair{string(h), o}] {
				t.Fatalf("missing (harness, operation) pair: (%s, %s)", h, o)
			}
		}
		for _, s := range allSels {
			if s.spawnEffort == "xhigh" && h != domain.HarnessCodex {
				continue
			}
			if !gotHS[pair{string(h), s.name}] {
				t.Fatalf("missing (harness, selection) pair: (%s, %s)", h, s.name)
			}
		}
	}
	for _, k := range modelRestoreKinds {
		for _, s := range allSels {
			if !gotKS[pair{string(k), s.name}] {
				t.Fatalf("missing (kind, selection) pair: (%s, %s)", k, s.name)
			}
		}
		for _, o := range modelRestoreOperations {
			if !gotKO[pair{string(k), o}] {
				t.Fatalf("missing (kind, operation) pair: (%s, %s)", k, o)
			}
		}
	}
	for _, s := range allSels {
		for _, o := range modelRestoreOperations {
			if !gotSO[pair{s.name, o}] {
				t.Fatalf("missing (selection, operation) pair: (%s, %s)", s.name, o)
			}
		}
	}
}

// batchRestoreAgent records per-session restore calls so RestoreAll can restore
// an entire harness batch in one SQLite reopen while asserting every case.
type batchRestoreAgent struct {
	recordingAgent
	restoresBySession map[string]ports.RestoreConfig
}

func (a *batchRestoreAgent) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	if a.restoresBySession == nil {
		a.restoresBySession = map[string]ports.RestoreConfig{}
	}
	a.restoresBySession[cfg.Session.ID] = cfg
	return a.recordingAgent.GetRestoreCommand(ctx, cfg)
}

// Use the production lifecycle and reopen SQLite: the fake lifecycle copies
// metadata wholesale and cannot catch fields dropped by the real reducer.
// Exercises a mathematically verified 42-case 2-way pairwise covering array
// batched per harness across isolated project IDs so every valid pair of
// (harness, kind, selection, operation) is verified through real SQLite
// persistence without creating hundreds of redundant databases.
func TestSessionModelSurvivesRestore(t *testing.T) {
	allCases := buildPairwiseModelRestoreCases(t)
	byHarnessIndividual := map[domain.AgentHarness][]modelRestoreCase{}
	byHarnessRestoreAll := map[domain.AgentHarness][]modelRestoreCase{}
	for _, tc := range allCases {
		if tc.operation == "restore_all" {
			byHarnessRestoreAll[tc.harness] = append(byHarnessRestoreAll[tc.harness], tc)
		} else {
			byHarnessIndividual[tc.harness] = append(byHarnessIndividual[tc.harness], tc)
		}
	}
	for _, harness := range modelRestoreHarnesses {
		t.Run(string(harness), func(t *testing.T) {
			t.Parallel()
			if indiv := byHarnessIndividual[harness]; len(indiv) > 0 {
				t.Run("individual", func(t *testing.T) {
					t.Parallel()
					testSessionModelSurvivesIndividualOps(t, indiv)
				})
			}
			if ra := byHarnessRestoreAll[harness]; len(ra) > 0 {
				t.Run("restore_all", func(t *testing.T) {
					t.Parallel()
					testSessionModelSurvivesRestoreAll(t, harness, ra)
				})
			}
		})
	}
}

type seededModelRestoreCase struct {
	label      string
	operation  string
	chat       bool
	rec        domain.SessionRecord
	wantModel  string
	wantEffort string
}

func newModelRestoreManager(
	store *sqlite.Store,
	agent ports.Agent,
	runtime *fakeRuntime,
	workspace *fakeWorkspace,
	launcher *recordingLauncher,
	dataDir string,
) *Manager {
	messenger := &fakeMessenger{}
	manager := New(Deps{
		Runtime: runtime, Agents: singleAgent{agent: agent}, Workspace: workspace,
		Store: store, Messenger: messenger, Lifecycle: lifecycle.New(store, messenger),
		Chat: launcher, DataDir: dataDir,
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})
	manager.SetModelCatalog(tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "opus", Efforts: []string{"low", "medium", "high"}},
		{ID: "sonnet", Efforts: []string{"low", "medium", "high"}},
		{ID: "haiku", Efforts: []string{"low", "medium", "high", "xhigh"}},
		{ID: "provider/model-vNext"},
	}}})
	return manager
}

func seedModelRestoreCase(
	t *testing.T,
	store *sqlite.Store,
	manager *Manager,
	runtime *fakeRuntime,
	projectID string,
	tc modelRestoreCase,
) seededModelRestoreCase {
	t.Helper()
	ctx := context.Background()
	project := domain.ProjectRecord{
		ID: projectID, Path: t.TempDir(), RegisteredAt: time.Now().UTC(),
		Config: domain.ProjectConfig{
			AgentConfig: domain.AgentConfig{Model: tc.selection.projectModel, Effort: tc.selection.projectEffort},
			Worker: domain.RoleOverride{
				Harness: tc.harness, AgentConfig: domain.AgentConfig{Model: tc.selection.roleModel, Effort: tc.selection.roleEffort},
			},
			Orchestrator: domain.RoleOverride{
				Harness: tc.harness, AgentConfig: domain.AgentConfig{Model: tc.selection.roleModel, Effort: tc.selection.roleEffort},
			},
		},
	}
	if err := store.UpsertProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	chat := strings.HasPrefix(tc.operation, "chat_")
	mode := domain.SessionModeTUI
	if chat {
		mode = domain.SessionModeChat
	}
	rec, _, _, err := manager.Spawn(ctx, ports.SpawnConfig{
		ProjectID: domain.ProjectID(project.ID), Kind: tc.kind, Prompt: "continue the task", RequestedMode: mode,
		AgentConfig: ports.AgentConfig{Model: tc.selection.spawnModel, Effort: tc.selection.spawnEffort},
	})
	if err != nil {
		t.Fatalf("%s/%s/%s spawn: %v", tc.kind, tc.selection.name, tc.operation, err)
	}
	if rec.Metadata.Model != tc.selection.wantModel {
		t.Fatalf("%s/%s/%s spawn model = %q, want %q", tc.kind, tc.selection.name, tc.operation, rec.Metadata.Model, tc.selection.wantModel)
	}
	if rec.Metadata.Effort != tc.selection.wantEffort {
		t.Fatalf("%s/%s/%s spawn effort = %q, want %q", tc.kind, tc.selection.name, tc.operation, rec.Metadata.Effort, tc.selection.wantEffort)
	}

	// Emulate an exited provider or a terminated session, preserving the
	// native conversation id independently of its selected model.
	rec.IsTerminated = tc.operation != "native_resume" && tc.operation != "chat_resume"
	rec.Activity.State = domain.ActivityExited
	if runtime.exitedLaunches == nil {
		runtime.exitedLaunches = map[string]bool{}
	}
	runtime.exitedLaunches[rec.Metadata.RuntimeLaunchID] = true
	rec.Metadata.AgentSessionID = "native-model-test"
	if tc.operation == "saved_prompt" {
		rec.Metadata.AgentSessionID = ""
	}
	wantModel := tc.selection.wantModel
	wantEffort := tc.selection.wantEffort
	if tc.selection.legacy {
		// Older rows have no selection snapshot, even if a model was
		// explicitly chosen. Do not infer it from current defaults.
		rec.Metadata.Model = ""
		rec.Metadata.Effort = ""
		wantModel = ""
		wantEffort = ""
	}
	if err := store.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if tc.operation == "restore_all" {
		if err := store.UpsertSessionWorktree(ctx, domain.SessionWorktreeRecord{
			SessionID: rec.ID, RepoName: domain.RootWorkspaceRepoName,
			WorktreePath: rec.Metadata.WorkspacePath, Branch: rec.Metadata.Branch, State: "removed",
		}); err != nil {
			t.Fatal(err)
		}
	}
	project.Config.AgentConfig.Model = "changed-project-model"
	project.Config.AgentConfig.Effort = "changed-project-effort"
	project.Config.AgentConfig.Permissions = domain.PermissionModeBypassPermissions
	project.Config.Worker.AgentConfig.Model = "changed-worker-model"
	project.Config.Worker.AgentConfig.Effort = "changed-worker-effort"
	project.Config.Orchestrator.AgentConfig.Model = "changed-orchestrator-model"
	project.Config.Orchestrator.AgentConfig.Effort = "changed-orchestrator-effort"
	if err := store.UpsertProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	return seededModelRestoreCase{
		label:      string(tc.kind) + "/" + tc.selection.name + "/" + tc.operation,
		operation:  tc.operation,
		chat:       chat,
		rec:        rec,
		wantModel:  wantModel,
		wantEffort: wantEffort,
	}
}

func testSessionModelSurvivesIndividualOps(t *testing.T, inputs []modelRestoreCase) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := sqlitetest.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if store != nil {
			if err := store.Close(); err != nil {
				t.Error(err)
			}
		}
	})
	agent := &recordingAgent{}
	runtime := &fakeRuntime{}
	workspace := &fakeWorkspace{path: t.TempDir()}
	launcher := &recordingLauncher{}
	manager := newModelRestoreManager(store, agent, runtime, workspace, launcher, dataDir)

	cases := make([]seededModelRestoreCase, 0, len(inputs))
	for i, tc := range inputs {
		cases = append(cases, seedModelRestoreCase(t, store, manager, runtime, fmt.Sprintf("mer-%d", i+1), tc))
	}

	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store = nil
	store, err = sqlite.OpenPreMigrated(dataDir)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	manager = newModelRestoreManager(store, agent, runtime, workspace, launcher, dataDir)

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			*agent = recordingAgent{}
			launcher.started = nil
			runtime.created = 0
			var err error
			switch tc.operation {
			case "native_resume", "chat_resume":
				_, err = manager.ResumeAgentWithMode(ctx, tc.rec.ID)
			default:
				_, err = manager.RestoreWithMode(ctx, tc.rec.ID)
			}
			if err != nil {
				t.Fatalf("%s: %v", tc.operation, err)
			}
			if tc.chat {
				if len(launcher.started) != 1 || runtime.created != 0 {
					t.Fatalf("controller starts: Chat=%d TUI=%d", len(launcher.started), runtime.created)
				}
				if got := launcher.started[0].Model; got != tc.wantModel {
					t.Fatalf("Chat model = %q, want %q", got, tc.wantModel)
				}
				if got := launcher.started[0].Effort; got != tc.wantEffort {
					t.Fatalf("Chat effort = %q, want %q", got, tc.wantEffort)
				}
				if got := launcher.started[0].Permissions; got != tc.rec.Metadata.Permissions {
					t.Fatalf("Chat permissions = %q, want saved %q", got, tc.rec.Metadata.Permissions)
				}
				if got := launcher.started[0].ProviderConversationID; got != tc.rec.Metadata.ProviderConversationID {
					t.Fatalf("Chat conversation = %q, want %q", got, tc.rec.Metadata.ProviderConversationID)
				}
			} else {
				if runtime.created != 1 {
					t.Fatalf("runtime Create calls = %d, want 1", runtime.created)
				}
				if agent.lastConfig.Model != tc.wantModel {
					t.Fatalf("continued model = %q, want %q", agent.lastConfig.Model, tc.wantModel)
				}
				if agent.lastConfig.Effort != tc.wantEffort {
					t.Fatalf("continued effort = %q, want %q", agent.lastConfig.Effort, tc.wantEffort)
				}
				if agent.lastConfig.Permissions != tc.rec.Metadata.Permissions {
					t.Fatalf("continued permissions = %q, want saved %q", agent.lastConfig.Permissions, tc.rec.Metadata.Permissions)
				}
				if tc.operation == "saved_prompt" {
					if agent.launchCalls != 1 {
						t.Fatalf("saved-prompt launches = %d, want 1", agent.launchCalls)
					}
				} else if agent.restoreCalls != 1 || agent.lastRestore.Session.Metadata[ports.MetadataKeyAgentSessionID] != "native-model-test" {
					t.Fatalf("native restore lost conversation identity: %+v", agent.lastRestore)
				}
			}
			stored, ok, err := store.GetSession(ctx, tc.rec.ID)
			if err != nil || !ok {
				t.Fatalf("read restored session: found=%t err=%v", ok, err)
			}
			if stored.IsTerminated || stored.Metadata.Model != tc.wantModel || stored.Metadata.Effort != tc.wantEffort {
				t.Fatalf("restored session: terminated=%t model=%q effort=%q, want live model=%q effort=%q", stored.IsTerminated, stored.Metadata.Model, stored.Metadata.Effort, tc.wantModel, tc.wantEffort)
			}
		})
	}
}

func testSessionModelSurvivesRestoreAll(t *testing.T, harness domain.AgentHarness, inputs []modelRestoreCase) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := sqlitetest.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if store != nil {
			if err := store.Close(); err != nil {
				t.Error(err)
			}
		}
	})
	agent := &batchRestoreAgent{}
	runtime := &fakeRuntime{}
	workspace := &fakeWorkspace{path: t.TempDir()}
	launcher := &recordingLauncher{}
	manager := newModelRestoreManager(store, agent, runtime, workspace, launcher, dataDir)

	cases := make([]seededModelRestoreCase, 0, len(inputs))
	for i, tc := range inputs {
		cases = append(cases, seedModelRestoreCase(t, store, manager, runtime, fmt.Sprintf("mer-ra-%d", i+1), tc))
	}

	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store = nil
	if harness == domain.HarnessClaudeCode {
		store, err = sqlite.Open(dataDir)
	} else {
		store, err = sqlite.OpenPreMigrated(dataDir)
	}
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	manager = newModelRestoreManager(store, agent, runtime, workspace, launcher, dataDir)
	*agent = batchRestoreAgent{}
	launcher.started = nil
	runtime.created = 0

	if err := manager.RestoreAll(ctx); err != nil {
		t.Fatalf("restore_all: %v", err)
	}
	if runtime.created != len(cases) {
		t.Fatalf("runtime Create calls = %d, want %d", runtime.created, len(cases))
	}
	if agent.restoreCalls != len(cases) {
		t.Fatalf("agent restore calls = %d, want %d", agent.restoreCalls, len(cases))
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			restoreCfg, ok := agent.restoresBySession[string(tc.rec.ID)]
			if !ok {
				t.Fatalf("session %s was not restored by RestoreAll", tc.rec.ID)
			}
			if restoreCfg.Config.Model != tc.wantModel {
				t.Fatalf("continued model = %q, want %q", restoreCfg.Config.Model, tc.wantModel)
			}
			if restoreCfg.Config.Effort != tc.wantEffort {
				t.Fatalf("continued effort = %q, want %q", restoreCfg.Config.Effort, tc.wantEffort)
			}
			if restoreCfg.Config.Permissions != tc.rec.Metadata.Permissions {
				t.Fatalf("continued permissions = %q, want saved %q", restoreCfg.Config.Permissions, tc.rec.Metadata.Permissions)
			}
			if restoreCfg.Session.Metadata[ports.MetadataKeyAgentSessionID] != "native-model-test" {
				t.Fatalf("native restore lost conversation identity: %+v", restoreCfg)
			}
			stored, found, err := store.GetSession(ctx, tc.rec.ID)
			if err != nil || !found {
				t.Fatalf("read restored session: found=%t err=%v", found, err)
			}
			if stored.IsTerminated || stored.Metadata.Model != tc.wantModel || stored.Metadata.Effort != tc.wantEffort {
				t.Fatalf("restored session: terminated=%t model=%q effort=%q, want live model=%q effort=%q", stored.IsTerminated, stored.Metadata.Model, stored.Metadata.Effort, tc.wantModel, tc.wantEffort)
			}
		})
	}
}
