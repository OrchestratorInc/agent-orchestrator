package sessionmanager

import (
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestSpawn_DefaultBranchFetchFailureRecordsSpawnWarning(t *testing.T) {
	m, st, _, ws := newManager()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: "/repo/mer", Config: testRoleAgents()}
	ws.fetchErr = errors.New("network unavailable")

	worker, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
	if err != nil {
		t.Fatal(err)
	}
	warnings := st.sessions[worker.ID].SpawnWarnings
	if len(warnings) != 1 {
		t.Fatalf("spawn warnings = %+v, want one warning", warnings)
	}
	if warnings[0].Code != domain.SpawnWarningDefaultBranchFetchFailed || warnings[0].Repo != "mer" {
		t.Fatalf("warning = %+v, want the fetch-failed code for repo mer", warnings[0])
	}
}

func TestSpawn_SuccessfulDefaultBranchFetchRecordsNoSpawnWarning(t *testing.T) {
	m, st, _, _ := newManager()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: "/repo/mer", Config: testRoleAgents()}

	worker, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
	if err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[worker.ID].SpawnWarnings; len(got) != 0 {
		t.Fatalf("spawn warnings = %+v, want none", got)
	}
}

func TestSpawn_DisableFetchBeforeSpawnSkipsFetchAndCreatesWorktree(t *testing.T) {
	m, st, _, ws := newManager()
	cfg := testRoleAgents()
	cfg.DisableFetchBeforeSpawn = true
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: "/repo/mer", Config: cfg}
	ws.fetchErr = errors.New("would fail if attempted")

	worker, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
	if err != nil {
		t.Fatal(err)
	}
	if len(ws.fetches) != 0 {
		t.Fatalf("fetches = %d, want 0 with DisableFetchBeforeSpawn", len(ws.fetches))
	}
	if ws.lastCfg.Branch == "" {
		t.Fatal("worktree was not created")
	}
	if got := st.sessions[worker.ID].SpawnWarnings; len(got) != 0 {
		t.Fatalf("spawn warnings = %+v, want none when the fetch is disabled", got)
	}
}

func TestRecordSpawnWarningsReplacesPreviousAttempt(t *testing.T) {
	m, st, _, _ := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID:            "mer-1",
		SpawnWarnings: []domain.SpawnWarning{{Code: domain.SpawnWarningDefaultBranchFetchFailed, Repo: "mer"}},
	}

	m.recordSpawnWarnings(ctx, "mer-1", nil)

	if got := st.sessions["mer-1"].SpawnWarnings; len(got) != 0 {
		t.Fatalf("spawn warnings = %+v, want the earlier attempt's warning replaced by none", got)
	}
}

func TestSpawn_FailedForegroundFetchRetrySucceedsRecordsNoWarning(t *testing.T) {
	m, st, _, ws := newManager()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: "/repo/mer", Config: testRoleAgents()}
	ws.resolved = map[string]ports.WorkspaceDefaultBranch{"/repo/mer": {Remote: "origin", Branch: "main", BaseRef: "refs/remotes/origin/main", FetchFailed: true}}

	worker, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
	if err != nil {
		t.Fatal(err)
	}
	if len(ws.fetches) != 1 {
		t.Fatalf("fetches = %d, want the synchronous retry", len(ws.fetches))
	}
	if got := st.sessions[worker.ID].SpawnWarnings; len(got) != 0 {
		t.Fatalf("spawn warnings = %+v, want none after a successful retry", got)
	}
}

func TestSpawn_FailedForegroundFetchRetryFailsRecordsOneWarning(t *testing.T) {
	m, st, _, ws := newManager()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: "/repo/mer", Config: testRoleAgents()}
	ws.resolved = map[string]ports.WorkspaceDefaultBranch{"/repo/mer": {Remote: "origin", Branch: "main", BaseRef: "refs/remotes/origin/main", FetchFailed: true}}
	ws.fetchErr = errors.New("remote unreachable")

	worker, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
	if err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[worker.ID].SpawnWarnings; len(got) != 1 {
		t.Fatalf("spawn warnings = %+v, want exactly one warning after a failed retry", got)
	}
}
