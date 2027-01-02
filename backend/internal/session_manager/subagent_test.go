package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/forkseed"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func subagentParent(t *testing.T, st *fakeStore, permissions domain.PermissionMode) domain.SessionRecord {
	t.Helper()
	parent := domain.SessionRecord{
		ID: "mer-parent", ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, Activity: domain.Activity{State: domain.ActivityIdle},
		Metadata: domain.SessionMetadata{WorkspacePath: t.TempDir(), Branch: "orchestrator/mer-parent/root", Permissions: permissions, Model: "parent-model"},
	}
	st.sessions[parent.ID] = parent
	return parent
}

func subagentConfig(parent domain.SessionID) ports.SpawnConfig {
	return ports.SpawnConfig{Kind: domain.KindSubagent, ParentSessionID: parent, SenderSessionID: parent, Harness: domain.HarnessCodex, Prompt: "review the change", Async: true}
}

func TestSubagentWorksInItsParentsFolderAndNeverOwnsIt(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)
	parent := subagentParent(t, st, ports.PermissionModeAuto)
	parent.BrowserTemporary = true
	st.sessions[parent.ID] = parent

	rec, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	for _, work := range *deferred {
		work()
	}
	if len(launcher.started) != 1 || launcher.started[0].WorkspacePath != parent.Metadata.WorkspacePath {
		t.Fatalf("started = %+v, want one chat in %s", launcher.started, parent.Metadata.WorkspacePath)
	}
	got := st.sessions[rec.ID]
	if got.Metadata.WorkspacePath != "" || got.Metadata.Branch != "" || got.ParentSessionID != parent.ID || got.ProjectID != parent.ProjectID {
		t.Fatalf("subagent row = %+v, want no folder or branch of its own", got)
	}
	if !got.BrowserTemporary {
		t.Fatal("the subagent of a temporary-browser session opens the signed-in browser")
	}
	if got.ProvisionState != domain.SessionProvisionReady || launcher.queued[0] != "review the change" || len(launcher.drained) != 1 {
		t.Fatalf("state = %q queued = %v drained = %v", got.ProvisionState, launcher.queued, launcher.drained)
	}
	if err := m.checkSessionHealth(context.Background(), got); err != nil {
		t.Fatalf("startup check: %v", err)
	}
	if _, ok := st.sessions[rec.ID]; !ok {
		t.Fatal("the startup check deleted a subagent for having no folder")
	}
	if _, err := m.resumeSubagent(context.Background(), "resume", st.sessions[rec.ID], false, false, ""); err != nil {
		t.Fatalf("resume: %v", err)
	}
	if path := st.sessions[rec.ID].Metadata.WorkspacePath; path != "" {
		t.Fatalf("resume stored the parent's folder on the subagent: %s", path)
	}
	if _, err := m.Kill(context.Background(), rec.ID); err != nil {
		t.Fatalf("kill: %v", err)
	}
	if ws.createCount != 0 || ws.destroyed != 0 {
		t.Fatalf("created = %d destroyed = %d, want the parent's folder left alone", ws.createCount, ws.destroyed)
	}
}

func TestChatOpenedInATabStartsEmptyInTheParentsFolder(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)
	parent := subagentParent(t, st, ports.PermissionModeAuto)
	cfg := subagentConfig(parent.ID)
	cfg.Prompt = ""
	if _, _, _, err := m.Spawn(context.Background(), cfg); !errors.Is(err, ErrSubagentInvalid) {
		t.Fatalf("a subagent an agent starts without a task: err = %v", err)
	}
	cfg.SenderSessionID = ""
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	for _, work := range *deferred {
		work()
	}
	got := st.sessions[rec.ID]
	if !got.IsTabChat() || got.ProvisionState != domain.SessionProvisionReady || got.Metadata.WorkspacePath != "" || len(launcher.queued) != 0 {
		t.Fatalf("tab chat = %+v queued = %v", got, launcher.queued)
	}
	if len(launcher.started) != 1 || launcher.started[0].WorkspacePath != parent.Metadata.WorkspacePath {
		t.Fatalf("started = %+v, want one chat in %s", launcher.started, parent.Metadata.WorkspacePath)
	}
	if _, err := m.Kill(context.Background(), rec.ID); err != nil {
		t.Fatalf("kill: %v", err)
	}
	if ws.destroyed != 0 || st.sessions[parent.ID].IsTerminated {
		t.Fatal("closing the tab touched the session it was opened in")
	}
}

func TestIsolatedSubagentGetsAWorktreeAtItsParentsCommit(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)
	parent := subagentParent(t, st, ports.PermissionModeAuto)
	for _, args := range [][]string{{"init", "-q"}, {"-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = parent.Metadata.WorkspacePath
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	head, err := forkseed.Capture(context.Background(), parent.Metadata.WorkspacePath, "")
	if err != nil {
		t.Fatal(err)
	}
	cfg := subagentConfig(parent.ID)
	cfg.IsolateSubagent = true
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	for _, work := range *deferred {
		work()
	}
	got := st.sessions[rec.ID]
	if got.ProvisionState != domain.SessionProvisionReady || got.BorrowsWorkspace() || got.Metadata.Branch == "" || got.Metadata.WorkspacePath == parent.Metadata.WorkspacePath {
		t.Fatalf("subagent row = %+v, want a folder and branch of its own", got)
	}
	if !ws.lastCfg.FreshBranch || ws.lastCfg.StartPoint != head {
		t.Fatalf("worktree = %+v, want a new branch at %s", ws.lastCfg, head)
	}
	if launcher.started[0].WorkspacePath != got.Metadata.WorkspacePath {
		t.Fatalf("chat started in %s", launcher.started[0].WorkspacePath)
	}
	if _, err := m.Kill(context.Background(), rec.ID); err != nil || ws.destroyed != 1 {
		t.Fatalf("kill: %v, destroyed = %d", err, ws.destroyed)
	}
}

func TestSubagentStoppedBeforeItStartsNeverRuns(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	deferred := deferredBackground(m)
	parent := subagentParent(t, st, ports.PermissionModeAuto)
	rec, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID))
	if err != nil {
		t.Fatal(err)
	}
	stopped := st.sessions[rec.ID]
	stopped.IsTerminated = true
	st.sessions[rec.ID] = stopped
	for _, work := range *deferred {
		work()
	}
	if len(launcher.started) != 0 || len(launcher.drained) != 0 || !st.sessions[rec.ID].IsTerminated {
		t.Fatalf("started = %+v drained = %v session = %+v", launcher.started, launcher.drained, st.sessions[rec.ID])
	}
}

func TestArchiveAndDeleteTakeSubagentsAlong(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	deferred := deferredBackground(m)
	parent := subagentParent(t, st, ports.PermissionModeAuto)
	child, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID))
	if err != nil {
		t.Fatal(err)
	}
	for _, work := range *deferred {
		work()
	}
	nested := child
	nested.ID, nested.ParentSessionID = "mer-nested", child.ID
	nested.ProvisionState = domain.SessionProvisionReady
	st.sessions[nested.ID] = nested
	m.workspace.(*fakeWorkspace).destroyHook = func() {
		if !st.sessions[child.ID].IsTerminated || !st.sessions[nested.ID].IsTerminated {
			t.Error("the folder was removed under a running subagent")
		}
	}
	if _, err := m.Kill(context.Background(), parent.ID); err != nil {
		t.Fatalf("kill: %v", err)
	}
	if m.workspace.(*fakeWorkspace).destroyed != 1 || !st.sessions[nested.ID].IsTerminated {
		t.Fatalf("destroyed = %d nested = %+v", m.workspace.(*fakeWorkspace).destroyed, st.sessions[nested.ID])
	}
	if err := m.DeleteSession(context.Background(), parent.ID, true); err != nil || len(st.sessions) != 0 {
		t.Fatalf("delete: %v, left %+v", err, st.sessions)
	}
}

func TestSubagentsShareWorkspaceAcrossWideAndDeepTrees(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	deferred := deferredBackground(m)
	parent := subagentParent(t, st, ports.PermissionModeAuto)
	spawn := func(id domain.SessionID) domain.SessionID {
		t.Helper()
		rec, _, _, err := m.Spawn(t.Context(), subagentConfig(id))
		if err != nil {
			t.Fatalf("start under %s: %v", id, err)
		}
		return rec.ID
	}
	var last domain.SessionID
	for range 8 {
		last = spawn(parent.ID)
	}
	for range 8 {
		last = spawn(last)
	}
	for _, work := range *deferred {
		work()
	}
	if len(launcher.started) != 16 {
		t.Fatalf("started %d chats, want 16", len(launcher.started))
	}
	for _, chat := range launcher.started {
		if chat.WorkspacePath != parent.Metadata.WorkspacePath {
			t.Fatalf("%s started in %q, want %q", chat.SessionID, chat.WorkspacePath, parent.Metadata.WorkspacePath)
		}
	}
}

func TestSubagentRefusedInPlanModeOrWithoutARunningParent(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	deferredBackground(m)
	parent := subagentParent(t, st, ports.PermissionModeAuto)
	st.conversations = map[domain.SessionID]domain.ConversationRecord{
		parent.ID: {SessionID: parent.ID, Settings: domain.ConversationSettings{PlanMode: true}},
	}
	if _, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID)); !errors.Is(err, ErrSubagentInvalid) {
		t.Fatalf("plan mode: err = %v", err)
	}
	st.conversations = nil
	if err := m.beginKillOperation(context.Background(), parent.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID)); !errors.Is(err, ErrSubagentInvalid) {
		t.Fatalf("parent being archived: err = %v", err)
	}
	m.endAgentOperation(parent.ID, agentOperationKill)
	terminal := parent
	terminal.Mode, terminal.Harness = domain.SessionModeTUI, domain.HarnessOpenCodeV2
	st.sessions[parent.ID] = terminal
	if _, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID)); !errors.Is(err, ErrSubagentInvalid) {
		t.Fatalf("terminal that cannot be woken: err = %v", err)
	}
	awaited := subagentConfig(parent.ID)
	awaited.AwaitSubagent = true
	if _, _, _, err := m.Spawn(context.Background(), awaited); err != nil {
		t.Fatalf("terminal that waits for the result itself: err = %v", err)
	}
	sandboxed := parent
	sandboxed.Metadata.WorkspacePath = "/m/.orchestrator-sandbox/p/" + string(parent.ID)
	st.sessions[parent.ID] = sandboxed
	if _, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID)); !errors.Is(err, ports.ErrCloudSandboxRemoved) {
		t.Fatalf("removed-sandbox parent: err = %v", err)
	}
	parent.IsTerminated = true
	st.sessions[parent.ID] = parent
	if _, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID)); !errors.Is(err, ErrSubagentInvalid) {
		t.Fatalf("ended parent: err = %v", err)
	}
}

func TestClampPermission(t *testing.T) {
	const (
		ask    = ports.PermissionModeDefault
		edits  = ports.PermissionModeAcceptEdits
		auto   = ports.PermissionModeAuto
		bypass = ports.PermissionModeBypassPermissions
	)
	for _, tt := range []struct {
		harness                       domain.AgentHarness
		requested, preferred, ceiling domain.PermissionMode
		supported                     []domain.PermissionMode
		want                          domain.PermissionMode
	}{
		{domain.HarnessClaudeCode, "", "", auto, nil, auto},
		{domain.HarnessClaudeCode, "", "", bypass, nil, bypass},
		{domain.HarnessClaudeCode, ask, "", auto, nil, ask},
		{domain.HarnessClaudeCode, bypass, "", auto, nil, ""},
		{domain.HarnessClaudeCode, "", bypass, auto, nil, auto},
		{domain.HarnessClaudeCode, "", edits, auto, nil, edits},
		{domain.HarnessKimi, "", "", edits, []domain.PermissionMode{ask, auto, bypass}, ask},
		{domain.HarnessCodex, ask, "", auto, nil, ""},
		{domain.HarnessCodex, "", "", ask, nil, ports.PermissionModeAsk},
		{domain.HarnessCodex, "", ask, ask, nil, ports.PermissionModeAsk},
		{domain.HarnessCodex, "", "", auto, nil, auto},
		{domain.HarnessCodex, "", "", ask, []domain.PermissionMode{ports.PermissionModeAsk, ask, edits}, ports.PermissionModeAsk},
		{domain.HarnessClaudeCode, "", ports.PermissionModeAsk, ask, nil, ask},
		{domain.HarnessUnreal, "", "", auto, []domain.PermissionMode{bypass}, ""},
	} {
		got, err := clampPermission(tt.harness, tt.requested, tt.preferred, tt.ceiling, tt.supported)
		if got != tt.want || (tt.want == "") != errors.Is(err, ErrSpawnPermissionExceedsPolicy) {
			t.Errorf("%+v: got %q, %v", tt, got, err)
		}
	}
}

func TestSessionStartedByAWorkerIsHeldToTheWorkersMode(t *testing.T) {
	for _, tt := range []struct {
		harness               domain.AgentHarness
		parent, project, want domain.PermissionMode
	}{
		{domain.HarnessClaudeCode, ports.PermissionModeAcceptEdits, "", ports.PermissionModeAcceptEdits},
		{domain.HarnessClaudeCode, ports.PermissionModeAcceptEdits, ports.PermissionModeBypassPermissions, ports.PermissionModeAcceptEdits},
		{domain.HarnessClaudeCode, ports.PermissionModeBypassPermissions, ports.PermissionModeAcceptEdits, ports.PermissionModeAcceptEdits},
		{domain.HarnessClaudeCode, ports.PermissionModeBypassPermissions, "", ports.PermissionModeAuto},
		{domain.HarnessCodex, ports.PermissionModeDefault, "", ports.PermissionModeAsk},
	} {
		t.Run(fmt.Sprint(tt), func(t *testing.T) {
			launcher := &recordingLauncher{}
			m, st, _ := newChatManager(t, launcher)
			parent := subagentParent(t, st, tt.parent)
			project := st.projects["mer"]
			project.Config.AgentConfig.Permissions = tt.project
			st.projects["mer"] = project
			if _, _, _, err := m.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID: chatTestProject, Kind: domain.KindWorker, ParentSessionID: parent.ID,
				Harness: tt.harness, Prompt: "x", RequestedMode: domain.SessionModeChat,
			}); err != nil {
				t.Fatal(err)
			}
			if got := launcher.started[0].Permissions; got != tt.want {
				t.Fatalf("permissions = %q, want %q", got, tt.want)
			}
		})
	}
}

// A V2 orchestrator's subagent, and its own subagent, are held to the mode V2
// replaced for the orchestrator, as in V1, never to its bypass.
func TestV2OrchestratorSubagentIsHeldToTheModeV2Replaced(t *testing.T) {
	const bypass, auto, edits = ports.PermissionModeBypassPermissions, ports.PermissionModeAuto, ports.PermissionModeAcceptEdits
	for _, tc := range []struct {
		name      string
		mode      domain.OrchestratorMode
		parent    domain.SessionID
		replaced  *domain.PermissionMode
		requested domain.PermissionMode
		want      domain.PermissionMode
	}{
		{"V2, the user chose accept-edits", domain.OrchestratorModeV2, "mer-orch", new(edits), "", edits},
		{"V2, bypass requested", domain.OrchestratorModeV2, "mer-orch", new(edits), bypass, ""},
		{"V2, the user never chose a mode", domain.OrchestratorModeV2, "mer-orch", new(domain.PermissionMode("")), "", auto},
		{"V2, the user chose bypass", domain.OrchestratorModeV2, "mer-orch", nil, "", bypass},
		{"V2, nested under a subagent bypassed before", domain.OrchestratorModeV2, "mer-sub", new(auto), "", auto},
		{"V1, the mode V2 replaced", domain.OrchestratorModeV1, "mer-orch", new(edits), "", edits},
		{"V1, bypass", domain.OrchestratorModeV1, "mer-orch", nil, "", bypass},
	} {
		t.Run(tc.name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			m, st, _ := newChatManager(t, launcher)
			deferred := deferredBackground(m)
			mode := tc.mode
			m.SetOrchestratorMode(modeSetting(&mode))
			folder := t.TempDir()
			for id, kind := range map[domain.SessionID]domain.SessionKind{"mer-orch": domain.KindOrchestrator, "mer-sub": domain.KindSubagent} {
				rec := domain.SessionRecord{
					ID: id, ProjectID: chatTestProject, Kind: kind, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
					Activity: domain.Activity{State: domain.ActivityIdle}, Metadata: domain.SessionMetadata{WorkspacePath: folder, Branch: "orchestrator/mer-0/root"},
				}
				if kind == domain.KindSubagent {
					rec.ParentSessionID, rec.Metadata = "mer-orch", domain.SessionMetadata{}
				}
				st.sessions[id] = rec
				conversation := domain.ConversationRecord{SessionID: id, Settings: domain.ConversationSettings{ApprovalMode: bypass}}
				if id == tc.parent {
					conversation.ReplacedApprovalMode = tc.replaced
				}
				st.conversations[id] = conversation
			}
			cfg := subagentConfig(tc.parent)
			cfg.Harness, cfg.AgentConfig.Permissions = domain.HarnessClaudeCode, tc.requested
			_, _, _, err := m.Spawn(context.Background(), cfg)
			if tc.want == "" {
				if !errors.Is(err, ErrSpawnPermissionExceedsPolicy) {
					t.Fatalf("spawn error = %v, want permission ceiling refusal", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, work := range *deferred {
				work()
			}
			if len(launcher.started) != 1 || launcher.started[0].Permissions != tc.want {
				t.Fatalf("started = %+v, want one subagent in %q", launcher.started, tc.want)
			}
		})
	}
}
