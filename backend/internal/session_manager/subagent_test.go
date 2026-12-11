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

func TestSubagentLimits(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	deferredBackground(m)
	parent := subagentParent(t, st, ports.PermissionModeAuto)
	last := parent.ID
	for depth := 1; depth <= maxSubagentDepth; depth++ {
		rec, _, _, err := m.Spawn(context.Background(), subagentConfig(last))
		if err != nil {
			t.Fatalf("depth %d: %v", depth, err)
		}
		last = rec.ID
	}
	if _, _, _, err := m.Spawn(context.Background(), subagentConfig(last)); !errors.Is(err, ErrSubagentLimit) {
		t.Fatalf("depth %d: err = %v, want ErrSubagentLimit", maxSubagentDepth+1, err)
	}
	for i := 1; i < maxWorkingPerParent; i++ {
		if _, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID)); err != nil {
			t.Fatalf("subagent %d: %v", i, err)
		}
	}
	if _, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID)); !errors.Is(err, ErrSubagentLimit) {
		t.Fatalf("err = %v, want ErrSubagentLimit", err)
	}
	for id, rec := range st.sessions {
		if rec.Kind == domain.KindSubagent {
			rec.ProvisionState, rec.Activity.State = domain.SessionProvisionReady, domain.ActivityIdle
			st.sessions[id] = rec
		}
	}
	if _, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID)); err != nil {
		t.Fatalf("finished subagents still count: %v", err)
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
		{domain.HarnessCodex, "", "", ask, nil, ""},
		{domain.HarnessCodex, "", "", auto, nil, auto},
		{domain.HarnessCodex, "", "", ask, []domain.PermissionMode{ports.PermissionModeAsk, ask, edits}, ports.PermissionModeAsk},
		{domain.HarnessUnreal, "", "", auto, []domain.PermissionMode{bypass}, ""},
	} {
		got, err := clampPermission(tt.harness, tt.requested, tt.preferred, tt.ceiling, tt.supported)
		if got != tt.want || (tt.want == "") != errors.Is(err, ErrSpawnPermissionExceedsPolicy) {
			t.Errorf("%+v: got %q, %v", tt, got, err)
		}
	}
}

func TestSessionStartedByAWorkerIsHeldToTheWorkersMode(t *testing.T) {
	for _, tt := range []struct{ parent, project, want domain.PermissionMode }{
		{ports.PermissionModeAcceptEdits, "", ports.PermissionModeAcceptEdits},
		{ports.PermissionModeAcceptEdits, ports.PermissionModeBypassPermissions, ports.PermissionModeAcceptEdits},
		{ports.PermissionModeBypassPermissions, ports.PermissionModeAcceptEdits, ports.PermissionModeAcceptEdits},
		{ports.PermissionModeBypassPermissions, "", ports.PermissionModeAuto},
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
				Harness: domain.HarnessClaudeCode, Prompt: "x", RequestedMode: domain.SessionModeChat,
			}); err != nil {
				t.Fatal(err)
			}
			if got := launcher.started[0].Permissions; got != tt.want {
				t.Fatalf("permissions = %q, want %q", got, tt.want)
			}
		})
	}
}
