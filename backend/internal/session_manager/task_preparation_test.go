package sessionmanager

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	workspacerouter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/router"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
)

func TestTaskPreparationIsClaimedWithoutCreatingAnotherWorktree(t *testing.T) {
	m, st, _, ws := newManager()
	m.runBackground = func(work func()) { work() }
	project := st.projects["mer"]

	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	prepared := st.sessions["mer-1"]
	if !prepared.IsTaskPreparation || prepared.Metadata.WorkspacePath == "" {
		t.Fatalf("prepared row = %+v, want hidden row with workspace", prepared)
	}

	spawned, _, _, err := m.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:       "mer",
		Kind:            domain.KindWorker,
		TaskPreparation: token,
	})
	if err != nil {
		t.Fatal(err)
	}
	if spawned.ID != "mer-1" {
		t.Fatalf("session id = %q, want reserved mer-1", spawned.ID)
	}
	if got := ws.createCount; got != 1 {
		t.Fatalf("workspace creates = %d, want speculative create only", got)
	}
	if st.sessions[spawned.ID].IsTaskPreparation {
		t.Fatal("claimed session remained hidden")
	}
	if got := st.sessions[spawned.ID].ProvisionState.WithDefault(); got != domain.SessionProvisionReady {
		t.Fatalf("synchronous task provision state = %q, want ready", got)
	}
}

func TestCancelTaskPreparationRemovesWorkspaceAndRow(t *testing.T) {
	m, st, _, ws := newManager()
	m.runBackground = func(work func()) { work() }

	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
	if err != nil {
		t.Fatal(err)
	}
	if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
		t.Fatal(err)
	}
	if ws.destroyed != 1 {
		t.Fatalf("destroy calls = %d, want 1", ws.destroyed)
	}
	if _, ok := st.sessions["mer-1"]; ok {
		t.Fatal("canceled preparation row still exists")
	}
}

func TestTaskPreparationCapsOutstandingPerProject(t *testing.T) {
	m, st, _, _ := newManager()
	deferred := deferredBackground(m)
	project := st.projects["mer"]
	var tokens []domain.TaskPreparationToken
	for i := 0; i < 3; i++ {
		token, err := m.PrepareTaskWorkspace(context.Background(), project)
		if err != nil {
			t.Fatal(err)
		}
		tokens = append(tokens, token)
	}
	if tokens[0] == "" || tokens[1] == "" || tokens[2] != "" {
		t.Fatalf("preparation tokens = %q, want two owned preparations and a skipped third", tokens)
	}
	if len(*deferred) != 2 {
		t.Fatalf("background creates = %d, want 2", len(*deferred))
	}
	if len(st.sessions) != 2 {
		t.Fatalf("hidden session rows = %d, want 2", len(st.sessions))
	}
	for _, token := range tokens[:2] {
		(*deferred)[0]()
		*deferred = (*deferred)[1:]
		if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
			t.Fatal(err)
		}
		if token == tokens[0] {
			if _, ok := st.sessions[domain.SessionID(tokens[1])]; !ok {
				t.Fatal("closing one composer canceled another composer's preparation")
			}
		}
	}
}

type partialPreparedWorkspace struct{ *fakeWorkspace }

type cancelledClaimedWorkspace struct {
	*fakeWorkspace
	entered    chan struct{}
	release    chan struct{}
	destroyErr error
}

func (w *cancelledClaimedWorkspace) Create(ctx context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	close(w.entered)
	<-ctx.Done()
	<-w.release
	return ports.WorkspaceInfo{Path: "/ws/partial", Branch: cfg.Branch,
		SessionID: cfg.SessionID, ProjectID: cfg.ProjectID}, ctx.Err()
}

func (w *cancelledClaimedWorkspace) Destroy(context.Context, ports.WorkspaceInfo) error {
	return w.destroyErr
}

type failedStartSignalStore struct {
	*fakeStore
	failed chan struct{}
	once   sync.Once
}

func (s *failedStartSignalStore) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok, err := s.fakeStore.GetSession(ctx, id)
	if ok && rec.ProvisionState == domain.SessionProvisionFailed {
		s.once.Do(func() { close(s.failed) })
	}
	return rec, ok, err
}

func TestCancelledClaimedPreparationAccountsForPartialWorkspace(t *testing.T) {
	for _, tc := range []struct {
		name       string
		destroyErr error
		wantPath   string
	}{
		{name: "dirty worktree is retained", destroyErr: ports.ErrWorkspaceDirty, wantPath: "/ws/partial"},
		{name: "clean worktree is removed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newChatManager(t, &recordingLauncher{})
			workspace := &cancelledClaimedWorkspace{fakeWorkspace: m.workspace.(*fakeWorkspace),
				entered: make(chan struct{}), release: make(chan struct{}), destroyErr: tc.destroyErr}
			m.workspace = workspace
			signalStore := &failedStartSignalStore{fakeStore: st, failed: make(chan struct{})}
			m.store = signalStore
			m.browserCapabilities = browsersvc.NewAuthority()
			token, err := m.PrepareTaskWorkspace(context.Background(), st.projects[string(chatTestProject)])
			if err != nil {
				t.Fatal(err)
			}
			<-workspace.entered
			cfg := asyncChatSpawnConfig("do the thing")
			cfg.TaskPreparation = token
			rec, _, _, err := m.Spawn(context.Background(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			m.asyncChatSpawnsMu.Lock()
			run := m.asyncChatSpawns[rec.ID]
			m.asyncChatSpawnsMu.Unlock()
			run.cancel()
			<-signalStore.failed
			var deferredRetry []func()
			m.runBackground = func(work func()) { deferredRetry = append(deferredRetry, work) }
			_, retryErr := m.ResumeAgentWithMode(context.Background(), rec.ID)
			m.asyncChatSpawnsMu.Lock()
			stillOwnsSpawn := m.asyncChatSpawns[rec.ID] == run
			m.asyncChatSpawnsMu.Unlock()
			close(workspace.release)
			<-run.done
			if !errors.Is(retryErr, ErrResumeInProgress) || !stillOwnsSpawn || len(deferredRetry) != 0 {
				t.Fatalf("retry during claimed cleanup = %v, original owner=%v, new workers=%d", retryErr, stillOwnsSpawn, len(deferredRetry))
			}
			stored := st.sessions[rec.ID]
			if stored.Metadata.WorkspacePath != tc.wantPath {
				t.Fatalf("cancelled partial worktree path = %q, want %q", stored.Metadata.WorkspacePath, tc.wantPath)
			}
		})
	}
}

func (w *partialPreparedWorkspace) Create(_ context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	return ports.WorkspaceInfo{
		Path: "/ws/partial", Branch: cfg.Branch, BaseSHA: "creation-sha", BaseRef: "main",
		SessionID: cfg.SessionID, ProjectID: cfg.ProjectID,
	}, context.Canceled
}

func (w *partialPreparedWorkspace) Destroy(context.Context, ports.WorkspaceInfo) error {
	return ports.ErrWorkspaceDirty
}

func TestTaskPreparationPersistsPartialWorktreeForRetry(t *testing.T) {
	m, st, _, base := newManager()
	m.workspace = &partialPreparedWorkspace{base}
	m.runBackground = func(work func()) { work() }
	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
	if err != nil {
		t.Fatal(err)
	}
	rec := st.sessions[domain.SessionID(token)]
	if rec.Metadata.WorkspacePath != "/ws/partial" || rec.Metadata.DiffBaseSHA != "creation-sha" {
		t.Fatalf("partial worktree was not durably retained: %+v", rec.Metadata)
	}
	if err := m.CancelTaskPreparation(context.Background(), token); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("cancel partial preparation = %v, want preserve dirty path", err)
	}
	if _, ok := st.sessions[domain.SessionID(token)]; !ok {
		t.Fatal("partial worktree lost its hidden retry row")
	}
}

type partialProjectWorkspace struct {
	*fakeWorkspace
	partial ports.WorkspaceProjectInfo
}

func (w *partialProjectWorkspace) CreateWorkspaceProject(context.Context, ports.WorkspaceProjectConfig) (ports.WorkspaceProjectInfo, error) {
	return w.partial, context.Canceled
}

func TestTaskPreparationPersistsPartialWorkspaceProjectAcrossStartup(t *testing.T) {
	m, st, _, base := newManager()
	project := st.projects["mer"]
	project.Kind = domain.ProjectKindWorkspace
	project.Path = "/repo/root"
	st.projects["mer"] = project
	st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "api", RelativePath: "api", GitStatus: domain.GitStatusReady}}
	branch := "ao/mer-1/root"
	root := ports.WorkspaceInfo{Path: "/ws/mer-1", Branch: branch, BaseSHA: "root-created", BaseRef: "main", SessionID: "mer-1", ProjectID: "mer"}
	base.destroyErr = ports.ErrWorkspaceDirty
	m.workspace = &partialProjectWorkspace{fakeWorkspace: base, partial: ports.WorkspaceProjectInfo{
		Root: root,
		Worktrees: []ports.WorkspaceRepoInfo{
			{RepoName: domain.RootWorkspaceRepoName, RepoPath: project.Path, Path: root.Path, Branch: branch, BaseSHA: "root-base", CreationSHA: root.BaseSHA, BaseRef: "main", SessionID: "mer-1", ProjectID: "mer"},
			{RepoName: "api", RepoPath: "/repo/root/api", Path: "/ws/mer-1/api", Branch: branch, BaseSHA: "api-base", CreationSHA: "api-created", BaseRef: "main", SessionID: "mer-1", ProjectID: "mer", RelativePath: "api"},
		},
	}}
	m.runBackground = func(work func()) { work() }
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	if got := st.worktrees[domain.SessionID(token)]; len(got) != 2 || got[1].CreationSHA != "api-created" {
		t.Fatalf("partial project rows = %+v, want both durably recorded", got)
	}
	m.taskPreparationsMu.Lock()
	prep := m.taskPreparations[token]
	prep.timer.Stop()
	delete(m.taskPreparations, token)
	m.taskPreparationsMu.Unlock()
	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, ok := st.sessions[domain.SessionID(token)]; !ok {
		t.Fatal("startup cleanup deleted a dirty partial workspace project row")
	}
}

func TestRecoveredPreparationCreationSHAMatchesExactWorktreeIdentity(t *testing.T) {
	for _, tc := range []struct {
		name, branch, wantSHA string
	}{
		{name: "same worktree", branch: "ao/mer-1/root", wantSHA: "original-sha"},
		{name: "new suffixed branch", branch: "ao/mer-1/root-2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _, ws := newManager()
			project := st.projects["mer"]
			project.Kind = domain.ProjectKindWorkspace
			st.projects["mer"] = project
			st.worktrees["mer-1"] = []domain.SessionWorktreeRecord{{
				SessionID: "mer-1", RepoName: domain.RootWorkspaceRepoName,
				Branch: "ao/mer-1/root", BaseRef: "main", CreationSHA: "original-sha", WorktreePath: "/ws/mer-1",
			}}
			ws.projectCreateInfo = ports.WorkspaceProjectInfo{
				Root: ports.WorkspaceInfo{Path: "/ws/mer-1", Branch: tc.branch, ProjectID: "mer", SessionID: "mer-1"},
				Worktrees: []ports.WorkspaceRepoInfo{{
					RepoName: domain.RootWorkspaceRepoName, Path: "/ws/mer-1", Branch: tc.branch,
					BaseRef: "main", ProjectID: "mer", SessionID: "mer-1",
				}},
			}
			root, info, err := m.createSessionWorkspace(context.Background(), project, ports.SpawnConfig{
				ProjectID: "mer", Kind: domain.KindWorker, TaskPreparation: "mer-1",
			}, "mer-1", tc.branch, nil)
			if err != nil {
				t.Fatal(err)
			}
			if root.BaseSHA != tc.wantSHA || info.Worktrees[0].CreationSHA != tc.wantSHA || st.worktrees["mer-1"][0].CreationSHA != tc.wantSHA {
				t.Fatalf("creation SHA = root:%q worktree:%q stored:%q, want %q", root.BaseSHA, info.Worktrees[0].CreationSHA, st.worktrees["mer-1"][0].CreationSHA, tc.wantSHA)
			}
		})
	}
}

type blockedPreparationWorkspace struct {
	*fakeWorkspace
	mu            sync.Mutex
	calls         int
	firstEntered  chan struct{}
	secondEntered chan struct{}
	releaseFirst  chan struct{}
}

func (w *blockedPreparationWorkspace) Create(ctx context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	w.mu.Lock()
	w.calls++
	call := w.calls
	w.mu.Unlock()
	switch call {
	case 1:
		close(w.firstEntered)
		<-w.releaseFirst
	case 2:
		close(w.secondEntered)
	}
	return w.fakeWorkspace.Create(ctx, cfg)
}

func TestTaskPreparationSerializesWorkspaceCreationPerProject(t *testing.T) {
	m, st, _, base := newManager()
	ws := &blockedPreparationWorkspace{
		fakeWorkspace: base, firstEntered: make(chan struct{}), secondEntered: make(chan struct{}), releaseFirst: make(chan struct{}),
	}
	m.workspace = ws
	deferred := deferredBackground(m)
	project := st.projects["mer"]
	first, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	second, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	firstDone := make(chan struct{})
	go func() { (*deferred)[0](); close(firstDone) }()
	<-ws.firstEntered
	secondDone := make(chan struct{})
	go func() { (*deferred)[1](); close(secondDone) }()
	secondBeforeRelease := false
	select {
	case <-ws.secondEntered:
		secondBeforeRelease = true
	case <-time.After(100 * time.Millisecond):
	}
	close(ws.releaseFirst)
	<-firstDone
	<-secondDone
	if secondBeforeRelease {
		t.Fatal("second worktree creation entered while first still held the project workspace gate")
	}
	if err := m.CancelTaskPreparation(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	if err := m.CancelTaskPreparation(context.Background(), second); err != nil {
		t.Fatal(err)
	}
}

func TestAsyncPreparedSpawnAnswersWhilePreparationOwnsWorkspaceGate(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	ws := &blockedPreparationWorkspace{
		fakeWorkspace: m.workspace.(*fakeWorkspace),
		firstEntered:  make(chan struct{}), secondEntered: make(chan struct{}), releaseFirst: make(chan struct{}),
	}
	m.workspace = ws
	jobs := make(chan func(), 2)
	m.runBackground = func(work func()) { jobs <- work }
	project := st.projects["mer"]
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	prepDone := make(chan struct{})
	go func() { (<-jobs)(); close(prepDone) }()
	<-ws.firstEntered
	result := make(chan error, 1)
	go func() {
		cfg := asyncChatSpawnConfig("do the thing")
		cfg.TaskPreparation = token
		_, _, _, err := m.Spawn(context.Background(), cfg)
		result <- err
	}()
	answeredBeforeGit := false
	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("async prepared spawn: %v", err)
		}
		answeredBeforeGit = true
	case <-time.After(500 * time.Millisecond):
	}
	close(ws.releaseFirst)
	<-prepDone
	if !answeredBeforeGit {
		if err := <-result; err != nil {
			t.Fatal(err)
		}
		t.Fatal("async Start Task waited for speculative git work to finish")
	}
	(<-jobs)()
	if ws.calls != 1 {
		t.Fatalf("worktree creates = %d, want only the prepared worktree", ws.calls)
	}
}

func TestCancelTaskPreparationDoesNotReuseStaleBranch(t *testing.T) {
	m, st, ws, repo := newGitTaskPreparationManager(t)
	project := st.projects["mer"]

	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	branch := st.sessions["mer-1"].Metadata.Branch
	if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
		t.Fatal(err)
	}
	assertManagerBranchAbsent(t, repo, branch)

	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("new main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, repo, "add", "README.md")
	runManagerGit(t, repo, "commit", "-m", "advance main")
	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{
		ProjectID: "mer", SessionID: "mer-1", Kind: domain.KindWorker,
		Branch: branch, BaseBranch: "main",
	})
	if err != nil {
		t.Fatal(err)
	}
	if got, want := runManagerGit(t, info.Path, "rev-parse", "HEAD"), runManagerGit(t, repo, "rev-parse", "HEAD"); got != want {
		t.Fatalf("recycled branch HEAD = %q, want current main %q", got, want)
	}
}

func newGitTaskPreparationManager(t *testing.T) (*Manager, *fakeStore, *gitworktree.Workspace, string) {
	t.Helper()
	repo := newManagerGitRepo(t)
	ws, err := gitworktree.New(gitworktree.Options{
		ManagedRoot:  t.TempDir(),
		RepoResolver: gitworktree.StaticRepoResolver{"mer": repo},
	})
	if err != nil {
		t.Fatal(err)
	}
	m, st, _, _ := newManager()
	m.workspace = ws
	m.runBackground = func(work func()) { work() }
	project := st.projects["mer"]
	project.Path = repo
	project.Config.DefaultBranch = "main"
	st.projects["mer"] = project
	return m, st, ws, repo
}

func assertManagerBranchAbsent(t *testing.T, repo, branch string) {
	t.Helper()
	out, err := exec.Command("git", "-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/"+branch).CombinedOutput()
	if err == nil {
		t.Fatalf("discarded preparation left branch %q behind", branch)
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 {
		t.Fatalf("inspect branch: %v: %s", err, out)
	}
}

func TestCancelTaskPreparationPreservesDirtyWorktree(t *testing.T) {
	m, st, _, repo := newGitTaskPreparationManager(t)
	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
	if err != nil {
		t.Fatal(err)
	}
	rec := st.sessions["mer-1"]
	file := filepath.Join(rec.Metadata.WorkspacePath, "user-work.txt")
	if err := os.WriteFile(file, []byte("keep me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.CancelTaskPreparation(context.Background(), token); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("cancel error = %v, want dirty-worktree refusal", err)
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("dirty worktree removed: %v", err)
	}
	if _, ok := st.sessions["mer-1"]; !ok {
		t.Fatal("dirty preparation lost its hidden row")
	}
	if got := runManagerGit(t, repo, "rev-parse", "refs/heads/"+rec.Metadata.Branch); got == "" {
		t.Fatal("dirty preparation lost its branch")
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
		t.Fatal(err)
	}
	assertManagerBranchAbsent(t, repo, rec.Metadata.Branch)
}

func TestCancelTaskPreparationPreservesCommittedBranchButDoesNotReuseIt(t *testing.T) {
	m, st, _, repo := newGitTaskPreparationManager(t)
	project := st.projects["mer"]
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	rec := st.sessions["mer-1"]
	if err := os.WriteFile(filepath.Join(rec.Metadata.WorkspacePath, "user-work.txt"), []byte("keep me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, rec.Metadata.WorkspacePath, "add", "user-work.txt")
	runManagerGit(t, rec.Metadata.WorkspacePath, "commit", "-m", "user commit")
	committed := runManagerGit(t, rec.Metadata.WorkspacePath, "rev-parse", "HEAD")
	// Even if main later contains this commit, it was not part of the branch
	// when the preparation started and must not be pruned by cleanup.
	runManagerGit(t, repo, "merge", "--ff-only", rec.Metadata.Branch)
	if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
		t.Fatal(err)
	}
	if got := runManagerGit(t, repo, "rev-parse", "refs/heads/"+rec.Metadata.Branch); got != committed {
		t.Fatalf("committed branch moved or deleted: got %q, want %q", got, committed)
	}
	// SQLite assigns MAX(num)+1, so a deleted hidden row can reuse this ID.
	st.num = 0
	next, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	prepared := st.sessions["mer-1"]
	if prepared.Metadata.Branch != rec.Metadata.Branch+"-2" {
		t.Fatalf("new branch = %q, want suffix -2 after retained user branch", prepared.Metadata.Branch)
	}
	if got, want := runManagerGit(t, prepared.Metadata.WorkspacePath, "rev-parse", "HEAD"), runManagerGit(t, repo, "rev-parse", "HEAD"); got != want {
		t.Fatalf("fresh task started at %q, want main %q", got, want)
	}
	if err := m.CancelTaskPreparation(context.Background(), next); err != nil {
		t.Fatal(err)
	}
}

func TestCancelWorkspaceProjectPreparationRemovesEachBranch(t *testing.T) {
	m, st, _, root := newGitTaskPreparationManager(t)
	child := newManagerGitRepo(t)
	childPath := filepath.Join(root, "api")
	if err := os.Rename(child, childPath); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, childPath, "remote", "add", "origin", childPath)
	runManagerGit(t, childPath, "fetch", "origin", "main")
	runManagerGit(t, childPath, "remote", "set-head", "origin", "main")
	assetPath := filepath.Join(root, "local-assets")
	if err := os.MkdirAll(assetPath, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assetPath, "note.txt"), []byte("local only\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("api/\nlocal-assets/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, root, "add", ".gitignore")
	runManagerGit(t, root, "commit", "-m", "ignore workspace children")
	project := st.projects["mer"]
	project.Kind = domain.ProjectKindWorkspace
	st.projects["mer"] = project
	st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{
		{Name: "api", RelativePath: "api", GitStatus: domain.GitStatusReady},
		{Name: "local-assets", RelativePath: "local-assets", GitStatus: domain.GitStatusNeedsInit},
	}

	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	if prep := m.taskPreparations[token]; prep.err != nil {
		t.Fatalf("prepare workspace project: %v", prep.err)
	}
	branch := st.sessions["mer-1"].Metadata.Branch
	if _, err := os.Stat(filepath.Join(st.sessions["mer-1"].Metadata.WorkspacePath, "local-assets")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected legacy plain directory to be absent: %v", err)
	}
	if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
		t.Fatal(err)
	}
	assertManagerBranchAbsent(t, root, branch)
	assertManagerBranchAbsent(t, childPath, branch)
}

func TestStartupCleanupPreservesUnrecordedDirtyChildWorktree(t *testing.T) {
	m, st, _, root := newGitTaskPreparationManager(t)
	child := newManagerGitRepo(t)
	childPath := filepath.Join(root, "api")
	if err := os.Rename(child, childPath); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, childPath, "remote", "add", "origin", childPath)
	runManagerGit(t, childPath, "fetch", "origin", "main")
	runManagerGit(t, childPath, "remote", "set-head", "origin", "main")
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("api/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, root, "add", ".gitignore")
	runManagerGit(t, root, "commit", "-m", "ignore child checkout")
	project := st.projects["mer"]
	project.Kind = domain.ProjectKindWorkspace
	st.projects["mer"] = project
	st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "api", RelativePath: "api", GitStatus: domain.GitStatusReady}}
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	if prep := m.taskPreparations[token]; prep.err != nil {
		t.Fatal(prep.err)
	}
	rows := st.worktrees[domain.SessionID(token)]
	if len(rows) != 2 {
		t.Fatalf("worktree rows = %+v, want root and child", rows)
	}
	childWorktree := rows[1].WorktreePath
	file := filepath.Join(childWorktree, "user.txt")
	if err := os.WriteFile(file, []byte("keep me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Simulate a crash after Git created the child but before its DB upsert.
	st.worktrees[domain.SessionID(token)] = rows[:1]
	prep := m.taskPreparations[token]
	prep.timer.Stop()
	delete(m.taskPreparations, token)
	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("unrecorded dirty child contents removed: %v", err)
	}
	if _, err := os.Stat(rows[0].WorktreePath); err != nil {
		t.Fatalf("parent removed before unrecorded child cleanup: %v", err)
	}
	if _, ok := st.sessions[domain.SessionID(token)]; !ok {
		t.Fatal("startup cleanup deleted retry row for unrecorded child")
	}
}

func TestStartupCleanupPreservesWorkspaceProjectWithNoWorktreeRows(t *testing.T) {
	m, st, _, ws := newManager()
	project := st.projects["mer"]
	project.Kind = domain.ProjectKindWorkspace
	st.projects["mer"] = project
	st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "api", RelativePath: "api", GitStatus: domain.GitStatusReady}}
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, IsTaskPreparation: true,
		Metadata: domain.SessionMetadata{Branch: "ao/mer-1/root"},
	}
	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if ws.destroyed != 0 {
		t.Fatalf("destroy calls = %d before any worktree was accounted for", ws.destroyed)
	}
	if _, ok := st.sessions["mer-1"]; !ok {
		t.Fatal("preparation without worktree rows lost its recovery handle")
	}
}

func TestStartupCleanupPreservesUnregisteredRecoveredChildWithUnknownCreationSHA(t *testing.T) {
	m, st, _, root := newGitTaskPreparationManager(t)
	child := newManagerGitRepo(t)
	childPath := filepath.Join(root, "api")
	if err := os.Rename(child, childPath); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, childPath, "remote", "add", "origin", childPath)
	runManagerGit(t, childPath, "fetch", "origin", "main")
	runManagerGit(t, childPath, "remote", "set-head", "origin", "main")
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("api/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, root, "add", ".gitignore")
	runManagerGit(t, root, "commit", "-m", "ignore child checkout")
	project := st.projects["mer"]
	project.Kind = domain.ProjectKindWorkspace
	st.projects["mer"] = project
	st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "api", RelativePath: "api", GitStatus: domain.GitStatusReady}}
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	if prep := m.taskPreparations[token]; prep.err != nil {
		t.Fatal(prep.err)
	}
	rows := st.worktrees[domain.SessionID(token)]
	if len(rows) != 2 || rows[1].BaseSHA == "" {
		t.Fatalf("prepared rows = %+v, want root and child comparison base", rows)
	}
	// A recovered branch has no trusted creation SHA. Then Git loses the
	// child registration while an unregistered, nonempty path remains.
	rows[1].CreationSHA = ""
	st.worktrees[domain.SessionID(token)] = rows
	runManagerGit(t, childPath, "worktree", "remove", "--force", rows[1].WorktreePath)
	if err := os.MkdirAll(rows[1].WorktreePath, 0o755); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(rows[1].WorktreePath, "user.txt")
	if err := os.WriteFile(file, []byte("keep me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prep := m.taskPreparations[token]
	prep.timer.Stop()
	delete(m.taskPreparations, token)
	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("unregistered child contents removed: %v", err)
	}
	if _, err := os.Stat(rows[0].WorktreePath); err != nil {
		t.Fatalf("parent removed after child refusal: %v", err)
	}
	if _, ok := st.sessions[domain.SessionID(token)]; !ok {
		t.Fatal("dirty recovered child lost its hidden cleanup row")
	}
}

func TestCancelTaskPreparationCanRetryAfterCleanupFailure(t *testing.T) {
	m, st, _, ws := newManager()
	m.runBackground = func(work func()) { work() }
	m.taskPreparationTTL = time.Hour
	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
	if err != nil {
		t.Fatal(err)
	}
	st.deletePrepErr = errors.New("database busy")
	if err := m.CancelTaskPreparation(context.Background(), token); err == nil {
		t.Fatal("cancel succeeded despite delete failure")
	}
	m.taskPreparationsMu.Lock()
	_, retained := m.taskPreparations[token]
	m.taskPreparationsMu.Unlock()
	if !retained {
		t.Fatal("failed cleanup consumed its retry handle")
	}

	st.deletePrepErr = nil
	if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
		t.Fatal(err)
	}
	if ws.destroyed != 1 {
		t.Fatalf("workspace destroy calls = %d, want one successful cleanup followed by a row-only retry", ws.destroyed)
	}
	if _, ok := st.sessions["mer-1"]; ok {
		t.Fatal("retried cleanup left preparation row behind")
	}
}

func TestClaimedPreparationRollsBackWhenChatQueueFails(t *testing.T) {
	launcher := &recordingLauncher{queueErr: errors.New("queue unavailable")}
	m, st, _ := newChatManager(t, launcher)
	m.runBackground = func(work func()) { work() }
	ws := m.workspace.(*fakeWorkspace)

	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects[string(chatTestProject)])
	if err != nil {
		t.Fatal(err)
	}
	cfg := asyncChatSpawnConfig("do the thing")
	cfg.TaskPreparation = token
	if _, _, _, err := m.Spawn(context.Background(), cfg); err == nil {
		t.Fatal("spawn succeeded despite queue failure")
	}
	if _, ok := st.sessions["mer-1"]; ok {
		t.Fatal("failed prepared spawn left its session row")
	}
	if ws.destroyed != 1 {
		t.Fatalf("destroy calls = %d, want 1", ws.destroyed)
	}
}

func TestTaskPreparationExpires(t *testing.T) {
	m, st, _, ws := newManager()
	m.runBackground = func(work func()) { work() }
	m.taskPreparationTTL = 5 * time.Millisecond

	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		m.taskPreparationsMu.Lock()
		_, active := m.taskPreparations[token]
		m.taskPreparationsMu.Unlock()
		if !active {
			if _, ok := st.sessions["mer-1"]; ok {
				t.Fatal("expired preparation row still exists")
			}
			if ws.destroyed != 1 {
				t.Fatalf("destroy calls = %d, want 1", ws.destroyed)
			}
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("preparation did not expire")
}

func TestTaskPreparationRenewalDelaysExpiry(t *testing.T) {
	// Fake time: expiry fires only when the bubble's clock passes the TTL.
	synctest.Test(t, func(t *testing.T) {
		m, st, _, _ := newManager()
		m.runBackground = func(work func()) { work() }
		m.taskPreparationTTL = time.Minute

		token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
		if err != nil {
			t.Fatal(err)
		}
		active := func() bool {
			m.taskPreparationsMu.Lock()
			defer m.taskPreparationsMu.Unlock()
			_, ok := m.taskPreparations[token]
			return ok
		}
		// Renewed just before each expiry, it outlives several TTLs.
		for range 5 {
			time.Sleep(m.taskPreparationTTL - time.Second)
			m.RenewTaskPreparation(token)
			synctest.Wait()
			if !active() {
				t.Fatal("a renewed preparation expired")
			}
		}
		// Left alone, it expires one TTL after the last renewal.
		time.Sleep(m.taskPreparationTTL - time.Second)
		synctest.Wait()
		if !active() {
			t.Fatal("preparation expired before a full TTL since the last renewal")
		}
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if active() {
			t.Fatal("preparation did not expire after renewals stopped")
		}
		// Renewing a token that is gone does nothing.
		m.RenewTaskPreparation(token)
		m.RenewTaskPreparation("unknown")
	})
}

func TestTaskPreparationExpiryDeletesUnmodifiedBranch(t *testing.T) {
	m, st, _, repo := newGitTaskPreparationManager(t)
	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
	if err != nil {
		t.Fatal(err)
	}
	branch := st.sessions["mer-1"].Metadata.Branch
	m.taskPreparationsMu.Lock()
	prep := m.taskPreparations[token]
	prep.timer.Stop()
	m.taskPreparationTTL = time.Millisecond
	m.scheduleTaskPreparationCleanup(token, prep)
	m.taskPreparationsMu.Unlock()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		m.taskPreparationsMu.Lock()
		_, active := m.taskPreparations[token]
		m.taskPreparationsMu.Unlock()
		if !active {
			assertManagerBranchAbsent(t, repo, branch)
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("preparation expiry did not finish cleanup")
}

func TestStartupCleansInterruptedTaskPreparation(t *testing.T) {
	m, st, _, ws := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID:                "mer-1",
		ProjectID:         "mer",
		Kind:              domain.KindWorker,
		IsTaskPreparation: true,
		Metadata: domain.SessionMetadata{
			Branch:        "ao/mer-1/root",
			WorkspacePath: "/ws/mer-1",
		},
	}

	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if ws.destroyed != 1 {
		t.Fatalf("destroy calls = %d, want 1", ws.destroyed)
	}
	if _, ok := st.sessions["mer-1"]; ok {
		t.Fatal("interrupted preparation row still exists")
	}
}

func TestStartupCleanupDeletesUnmodifiedBranch(t *testing.T) {
	m, st, _, repo := newGitTaskPreparationManager(t)
	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
	if err != nil {
		t.Fatal(err)
	}
	branch := st.sessions["mer-1"].Metadata.Branch
	m.taskPreparationsMu.Lock()
	prep := m.taskPreparations[token]
	prep.timer.Stop()
	delete(m.taskPreparations, token)
	m.taskPreparationsMu.Unlock()
	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	assertManagerBranchAbsent(t, repo, branch)
	if _, ok := st.sessions["mer-1"]; ok {
		t.Fatal("startup cleanup left hidden reservation")
	}
}

func TestStartupDropsInterruptedPreparationWithoutCreatingWorkspace(t *testing.T) {
	m, st, _, ws := newManager()
	delete(st.projects, "mer")
	ws.createErr = errors.New("repository moved")
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		IsTaskPreparation: true,
		Metadata:          domain.SessionMetadata{Branch: "ao/mer-1/root"},
	}

	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatalf("startup cleanup blocked daemon: %v", err)
	}
	if ws.createCount != 0 {
		t.Fatalf("workspace creates = %d, want zero", ws.createCount)
	}
	if _, ok := st.sessions["mer-1"]; ok {
		t.Fatal("interrupted preparation row still exists")
	}
}

func TestStartupCleanupFailureDoesNotBlockDaemon(t *testing.T) {
	m, st, _, ws := newManager()
	ws.destroyErr = errors.New("worktree is busy")
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		IsTaskPreparation: true,
		Metadata:          domain.SessionMetadata{Branch: "ao/mer-1/root", WorkspacePath: "/ws/mer-1"},
	}

	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatalf("cleanup failure blocked daemon startup: %v", err)
	}
	if _, ok := st.sessions["mer-1"]; !ok {
		t.Fatal("failed cleanup lost the hidden row needed for a later retry")
	}
}

func TestStartupSafetyDefersInterruptedPreparationGitCleanup(t *testing.T) {
	m, st, _, ws := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker,
		IsTaskPreparation: true, ProvisionState: domain.SessionProvisionProvisioning,
		CreatedAt: time.Date(2026, time.September, 20, 12, 0, 0, 0, time.UTC),
		Metadata:  domain.SessionMetadata{Branch: "ao/mer-1/root", WorkspacePath: "/ws/mer-1"},
	}
	if err := m.ReconcileStartupSafety(context.Background()); err != nil {
		t.Fatal(err)
	}
	if ws.destroyed != 0 {
		t.Fatalf("startup safety destroyed %d worktrees before the listener bound", ws.destroyed)
	}
	if rec, ok := st.sessions["mer-1"]; !ok || rec.ProvisionState != domain.SessionProvisionProvisioning {
		t.Fatalf("startup safety touched interrupted preparation: %+v, exists=%v", rec, ok)
	}
	// A preparation opened after the listener binds belongs to this daemon,
	// not the interrupted set captured by startup safety.
	st.sessions["mer-2"] = domain.SessionRecord{
		ID: "mer-2", ProjectID: "mer", Kind: domain.KindWorker,
		IsTaskPreparation: true, ProvisionState: domain.SessionProvisionProvisioning,
		Metadata: domain.SessionMetadata{Branch: "ao/mer-2/root", WorkspacePath: "/ws/mer-2"},
	}
	st.sessions["mer-3"] = domain.SessionRecord{
		ID: "mer-3", ProjectID: "mer", Kind: domain.KindWorker,
		Mode: domain.SessionModeChat, ProvisionState: domain.SessionProvisionProvisioning,
	}
	if err := m.ReconcileBackground(context.Background()); err != nil {
		t.Fatal(err)
	}
	if ws.destroyed != 1 {
		t.Fatalf("background cleanup destroyed %d worktrees, want 1", ws.destroyed)
	}
	if _, ok := st.sessions["mer-1"]; ok {
		t.Fatal("background cleanup left the preparation row")
	}
	if rec, ok := st.sessions["mer-2"]; !ok || rec.ProvisionState != domain.SessionProvisionProvisioning {
		t.Fatalf("background cleanup touched a new preparation: %+v, exists=%v", rec, ok)
	}
	if got := st.sessions["mer-3"].ProvisionState; got != domain.SessionProvisionProvisioning {
		t.Fatalf("background retry marked a new async spawn %q, want provisioning", got)
	}
}

// A preparation that failed on its own is not the spawn's failure: the spawn
// creates a fresh worktree, and the step that then ends it is reported.
func TestFailedPreparationFallbackReportsTheStepThatEndedTheSpawn(t *testing.T) {
	m, st, _, ws := newManager()
	m.runBackground = func(work func()) { work() }
	project := st.projects["mer"]
	ws.createErr = errors.New("speculative worktree failed")
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	ws.createErr = nil
	ws.path = t.TempDir()
	project.Config.PostCreate = []string{"exit 3"}
	st.projects["mer"] = project
	ctx, trace := WithSpawnTrace(context.Background())
	if _, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, TaskPreparation: token}); err == nil {
		t.Fatal("Spawn succeeded, want the Setup step to fail it")
	}
	if ws.createCount != 2 {
		t.Fatalf("workspace creates = %d, want the failed preparation then a fresh worktree", ws.createCount)
	}
	facts := trace.Facts()
	if facts.FailedStep != SpawnStepSetup {
		t.Fatalf("failed_step = %q, want %q: the preparation's own failure was recovered", facts.FailedStep, SpawnStepSetup)
	}
	if _, ok := facts.StepMs["worktree_ms"]; !ok {
		t.Fatalf("steps = %v, want the worktree step timed", facts.StepMs)
	}
}

func TestInterruptedPreparationWithSkippedChild(t *testing.T) {
	for _, occupied := range []bool{false, true} {
		t.Run(fmt.Sprintf("occupied=%t", occupied), func(t *testing.T) {
			m, st, _, root := newGitTaskPreparationManager(t)
			if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("/api\n"), 0644); err != nil {
				t.Fatal(err)
			}
			runManagerGit(t, root, "add", ".gitignore")
			runManagerGit(t, root, "commit", "-m", "ignore child repository")
			project := st.projects["mer"]
			project.Kind = domain.ProjectKindWorkspace
			st.projects["mer"] = project
			st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "api", RelativePath: "api", GitStatus: domain.GitStatusReady}}
			token, err := m.PrepareTaskWorkspace(context.Background(), project)
			if err != nil {
				t.Fatal(err)
			}
			prep := m.taskPreparations[token]
			if prep.err != nil {
				t.Fatal(prep.err)
			}
			prep.timer.Stop()
			delete(m.taskPreparations, token)
			rec := st.sessions[domain.SessionID(token)]
			target := filepath.Join(rec.Metadata.WorkspacePath, "api")
			if occupied {
				if err := os.WriteFile(target, []byte("keep"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
				t.Fatal(err)
			}
			if _, exists := st.sessions[rec.ID]; exists != occupied {
				t.Fatalf("hidden preparation retained = %v, want %v", exists, occupied)
			}
			if occupied {
				if data, err := os.ReadFile(target); err != nil || string(data) != "keep" {
					t.Fatalf("unexpected child = %q, %v", data, err)
				}
			} else {
				assertManagerBranchAbsent(t, root, rec.Metadata.Branch)
				if _, err := os.Stat(rec.Metadata.WorkspacePath); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("root path after cleanup: %v", err)
				}
			}
		})
	}
}

func TestFailedPreparationRollbackDoesNotLeaveRestartOrphans(t *testing.T) {
	m, st, _, root := newGitTaskPreparationManager(t)
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("/api\n"), 0644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, root, "add", ".gitignore")
	runManagerGit(t, root, "commit", "-m", "ignore child repository")
	project := st.projects["mer"]
	project.Kind = domain.ProjectKindWorkspace
	st.projects["mer"] = project
	st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "api", RelativePath: "api", GitStatus: domain.GitStatusReady}}
	deferred := deferredBackground(m)
	st.upsertWTErr = errors.New("worktree row write failed")
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	prep := m.taskPreparations[token]
	(*deferred)[0]()
	if prep.err == nil {
		t.Fatal("preparation succeeded, want the worktree row write to fail it")
	}
	prep.timer.Stop()
	delete(m.taskPreparations, token)
	st.upsertWTErr = nil
	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, exists := st.sessions[domain.SessionID(token)]; exists {
		t.Fatal("successful rollback left a preparation that startup cleanup cannot reclaim")
	}
	if len(st.skippedChildren[domain.SessionID(token)]) != 0 {
		t.Fatal("successful rollback left skipped-child records")
	}
	assertManagerBranchAbsent(t, root, prep.record.Metadata.Branch)
}

func TestRestoreAll_WorkspaceProjectUnavailableChildKeepsHealthyRepos(t *testing.T) {
	for _, rootOnly := range []bool{true, false} {
		for _, emptySource := range []bool{false, true} {
			t.Run(fmt.Sprintf("rootOnly=%v/emptySource=%v", rootOnly, emptySource), func(t *testing.T) {
				ctx := context.Background()
				root := newManagerGitRepo(t)
				var repos []ports.WorkspaceProjectRepoConfig
				for _, name := range []string{"api", "missing"} {
					child := filepath.Join(root, name)
					if err := os.Rename(newManagerGitRepo(t), child); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(child, "README.md"), []byte(name+" repository\n"), 0600); err != nil {
						t.Fatal(err)
					}
					runManagerGit(t, child, "add", "README.md")
					runManagerGit(t, child, "commit", "-m", "identify child")
					runManagerGit(t, child, "remote", "add", "origin", child)
					runManagerGit(t, child, "fetch", "origin", "main")
					runManagerGit(t, child, "remote", "set-head", "origin", "main")
					repos = append(repos, ports.WorkspaceProjectRepoConfig{Name: name, RelativePath: name, RepoPath: child, BaseBranch: "main"})
				}
				if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("/api\n/missing\n"), 0600); err != nil {
					t.Fatal(err)
				}
				runManagerGit(t, root, "add", ".gitignore")
				runManagerGit(t, root, "commit", "-m", "ignore child repositories")
				ws, err := gitworktree.New(gitworktree.Options{ManagedRoot: t.TempDir(), RepoResolver: gitworktree.StaticRepoResolver{"mer": root}})
				if err != nil {
					t.Fatal(err)
				}
				info, err := ws.CreateWorkspaceProject(ctx, ports.WorkspaceProjectConfig{ProjectID: "mer", SessionID: "mer-1", Branch: "ao/restore-children", RootRepoPath: root, BaseBranch: "main", Repos: repos})
				if err != nil {
					t.Fatal(err)
				}
				if err := ws.DestroyWorkspaceProject(ctx, info); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(filepath.Join(root, "missing"), filepath.Join(t.TempDir(), "moved")); err != nil {
					t.Fatal(err)
				}
				if emptySource {
					if err := os.Mkdir(filepath.Join(root, "missing"), 0700); err != nil {
						t.Fatal(err)
					}
				}
				st := newFakeStore()
				st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: root, Kind: domain.ProjectKindWorkspace, Config: testRoleAgents()}
				st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "api", RelativePath: "api"}, {Name: "missing", RelativePath: "missing"}}
				st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, IsTerminated: true,
					Metadata: domain.SessionMetadata{WorkspacePath: info.Root.Path, Branch: info.Root.Branch, AgentSessionID: "native-worker"}, Activity: domain.Activity{State: domain.ActivityExited}}
				for _, row := range info.Worktrees {
					if rootOnly && row.RepoName != domain.RootWorkspaceRepoName {
						continue
					}
					st.worktrees["mer-1"] = append(st.worktrees["mer-1"], domain.SessionWorktreeRecord{SessionID: "mer-1", RepoName: row.RepoName, WorktreePath: row.Path, Branch: row.Branch, BaseSHA: row.BaseSHA, BaseRef: row.BaseRef, State: "removed"})
				}
				var logs bytes.Buffer
				rt := &fakeRuntime{}
				routed := workspacerouter.New(workspacerouter.Deps{Git: ws, Projects: st})
				m := New(Deps{Runtime: rt, Agents: fakeAgents{}, Workspace: routed, Store: st, Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, DataDir: t.TempDir(),
					LookPath: func(string) (string, error) { return "/bin/true", nil }, Logger: slog.New(slog.NewTextHandler(&logs, nil))})
				if err := m.RestoreAll(ctx); err != nil {
					t.Fatal(err)
				}
				if rt.created != 1 {
					t.Fatalf("healthy session was not relaunched: creates=%d logs=%s", rt.created, logs.String())
				}
				if data, err := os.ReadFile(filepath.Join(info.Root.Path, "api", "README.md")); err != nil || string(data) != "api repository\n" {
					t.Fatalf("healthy child not restored: %q, %v", data, err)
				}
				if _, err := os.Lstat(filepath.Join(info.Root.Path, "missing")); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("unavailable child adopted the parent repository: %v", err)
				}
				if !strings.Contains(logs.String(), "missing") || !strings.Contains(logs.String(), "unavailable") {
					t.Fatalf("unavailable child was not reported: %s", logs.String())
				}
				for _, row := range st.worktrees["mer-1"] {
					if row.RepoName == "missing" && row.State != "removed" {
						t.Fatalf("unrestored child lost its recovery state: %+v", row)
					}
				}
				resolvedRows, _, err := m.workspaceProjectRows(ctx, st.sessions["mer-1"])
				if err != nil {
					t.Fatal(err)
				}
				lateNote := filepath.Join(info.Root.Path, "api", "during-cleanup.txt")
				if err := os.WriteFile(lateNote, []byte("keep child work"), 0600); err != nil {
					t.Fatal(err)
				}
				movedAPI := filepath.Join(t.TempDir(), "moved-api")
				if err := os.Rename(filepath.Join(root, "api"), movedAPI); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(filepath.Join(root, "api"), 0700); err != nil {
					t.Fatal(err)
				}
				if _, err := m.destroyWorkspaceProjectRows(ctx, resolvedRows); !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
					t.Fatalf("cleanup after resolving a now-unavailable child: %v", err)
				}
				if data, err := os.ReadFile(lateNote); err != nil || string(data) != "keep child work" {
					t.Fatalf("root cleanup removed the failed child's files: %q, %v", data, err)
				}
				if err := os.Remove(filepath.Join(root, "api")); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(movedAPI, filepath.Join(root, "api")); err != nil {
					t.Fatal(err)
				}
				if err := os.Remove(lateNote); err != nil {
					t.Fatal(err)
				}
				note := filepath.Join(info.Root.Path, "missing", "recovered.txt")
				if err := os.MkdirAll(filepath.Dir(note), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(note, []byte("preserve recovery data"), 0600); err != nil {
					t.Fatal(err)
				}
				cleanupRows, _, err := m.workspaceProjectRows(ctx, st.sessions["mer-1"])
				if err != nil {
					t.Fatal(err)
				}
				if _, err := m.destroyWorkspaceProjectRows(ctx, cleanupRows); !errors.Is(err, ports.ErrWorkspaceDirty) {
					t.Fatalf("cleanup did not preserve the unavailable child's directory: %v", err)
				}
				if data, err := os.ReadFile(note); err != nil || string(data) != "preserve recovery data" {
					t.Fatalf("recovery data lost after restart: %q, %v", data, err)
				}
			})
		}
	}
}

func TestSaveAndTeardownWorkspaceProjectPreservesFailedChild(t *testing.T) {
	ctx := context.Background()
	m, st, ws, root := newGitTaskPreparationManager(t)
	child := filepath.Join(root, "api")
	if err := os.Rename(newManagerGitRepo(t), child); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("/api\n"), 0600); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, root, "add", ".gitignore")
	runManagerGit(t, root, "commit", "-m", "ignore child repository")
	project := st.projects["mer"]
	project.Kind = domain.ProjectKindWorkspace
	st.projects["mer"] = project
	st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "api", RelativePath: "api"}}
	m.workspace = workspacerouter.New(workspacerouter.Deps{Git: ws, Projects: st})
	info, err := ws.CreateWorkspaceProject(ctx, ports.WorkspaceProjectConfig{
		ProjectID: "mer", SessionID: "mer-1", Branch: "ao/save-child", RootRepoPath: root, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: child, BaseBranch: "main"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	rec := domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Metadata: domain.SessionMetadata{WorkspacePath: info.Root.Path, Branch: info.Root.Branch, RuntimeHandleID: "h1"}}
	st.sessions[rec.ID] = rec
	if err := os.WriteFile(filepath.Join(info.Root.Path, "api", "before-save.txt"), []byte("captured work"), 0600); err != nil {
		t.Fatal(err)
	}
	lateNote := filepath.Join(info.Root.Path, "api", "after-save.txt")
	moved := filepath.Join(t.TempDir(), "moved-api")
	rt := m.runtime.(*fakeRuntime)
	rt.onDestroy = func(int, ports.RuntimeHandle) {
		if err := os.Rename(child, moved); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(child, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(lateNote, []byte("work after save"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	err = m.saveAndTeardownWorkspaceProject(ctx, rec, info.Worktrees)
	if data, readErr := os.ReadFile(lateNote); readErr != nil || string(data) != "work after save" {
		t.Fatalf("save teardown removed the failed child's later work: %q, %v (teardown error: %v)", data, readErr, err)
	}
	if !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
		t.Fatalf("save teardown = %v, want unavailable child", err)
	}
	if err := os.Remove(child); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(moved, child); err != nil {
		t.Fatal(err)
	}
	var saved string
	for _, row := range st.worktrees[rec.ID] {
		if row.RepoName == "api" {
			saved = row.PreservedRef
		}
	}
	if saved == "" || runManagerGit(t, child, "show", saved+":before-save.txt") != "captured work" {
		t.Fatal("initial save did not capture the child's earlier work")
	}
	if err := exec.Command("git", "-C", child, "cat-file", "-e", saved+":after-save.txt").Run(); err == nil {
		t.Fatal("later work was already present in the earlier snapshot")
	}
	rt.onDestroy = nil
	if err := m.saveAndTeardownWorkspaceProject(ctx, rec, info.Worktrees); err != nil {
		t.Fatalf("retry with restored child: %v", err)
	}
	if _, err := os.Lstat(info.Root.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("healthy retry did not remove the root: %v", err)
	}
	for _, row := range st.worktrees[rec.ID] {
		if row.RepoName == "api" && runManagerGit(t, child, "show", row.PreservedRef+":after-save.txt") != "work after save" {
			t.Fatal("retry did not capture the child's later work")
		}
	}
}

type slowPreparationWorkspace struct{ *fakeWorkspace }

func (w *slowPreparationWorkspace) Create(_ context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	return ports.WorkspaceInfo{Path: "/ws/partial", Branch: cfg.Branch, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID}, context.Canceled
}

func (w *slowPreparationWorkspace) Destroy(ctx context.Context, _ ports.WorkspaceInfo) error {
	time.Sleep(29 * time.Second)
	return ctx.Err()
}

type slowPreparationStore struct{ *fakeStore }

func (s *slowPreparationStore) SetSessionProvisionedWorkspace(ctx context.Context, id domain.SessionID, branch, path, repo string, now time.Time) (bool, error) {
	time.Sleep(2 * time.Second)
	return s.fakeStore.SetSessionProvisionedWorkspace(ctx, id, branch, path, repo, now)
}

func (s *slowPreparationStore) DeleteTaskPreparation(ctx context.Context, id domain.SessionID) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	return s.fakeStore.DeleteTaskPreparation(ctx, id)
}

func TestFailedPreparationDeletionGetsFreshContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m, st, _, ws := newManager()
		deferred := deferredBackground(m)
		m.workspace = &slowPreparationWorkspace{ws}
		m.store = &slowPreparationStore{st}
		token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
		if err != nil {
			t.Fatal(err)
		}
		prep := m.taskPreparations[token]
		(*deferred)[0]()
		prep.timer.Stop()
		if _, exists := st.sessions[domain.SessionID(token)]; exists {
			t.Fatal("successful slow rollback left a hidden preparation")
		}
	})
}

func TestOrdinarySpawnRetainsPartialWorkspaceOwnership(t *testing.T) {
	m, st, _, base := newManager()
	project := st.projects["mer"]
	project.Kind = domain.ProjectKindWorkspace
	project.Path = t.TempDir()
	st.projects["mer"] = project
	st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "missing", RelativePath: "missing", GitStatus: domain.GitStatusReady}}
	root := t.TempDir()
	note := filepath.Join(root, "missing", "notes.txt")
	if err := os.MkdirAll(filepath.Dir(note), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(note, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	base.destroyErr = ports.ErrWorkspaceDirty
	m.workspace = &partialProjectWorkspace{fakeWorkspace: base, partial: ports.WorkspaceProjectInfo{
		Root: ports.WorkspaceInfo{Path: root, Branch: "ao/partial", SessionID: "mer-1", ProjectID: "mer"},
		Worktrees: []ports.WorkspaceRepoInfo{{RepoName: domain.RootWorkspaceRepoName,
			RepoPath: project.Path, Path: root, Branch: "ao/partial", SessionID: "mer-1", ProjectID: "mer"}},
		SkippedChildren: map[string]string{"missing": filepath.Dir(note)},
	}}
	_, _, _, err := m.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode})
	if !errors.Is(err, ErrWorkspaceCreate) {
		t.Fatalf("spawn = %v", err)
	}
	rec, ok := st.sessions["mer-1"]
	if !ok || rec.Metadata.WorkspacePath != root || !rec.IsTerminated || len(st.worktrees["mer-1"]) != 1 {
		t.Fatalf("partial workspace lost cleanup ownership: %+v, rows=%v", rec, st.worktrees["mer-1"])
	}
	if data, err := os.ReadFile(note); err != nil || string(data) != "keep" {
		t.Fatalf("partial workspace contents lost: %q, %v", data, err)
	}
	if err := os.RemoveAll(filepath.Dir(note)); err != nil {
		t.Fatal(err)
	}
	base.destroyErr = nil
	if freed, err := m.Kill(context.Background(), "mer-1"); err != nil || !freed {
		t.Fatalf("cleanup retry through the retained session = %v, %v", freed, err)
	}
	if base.lastDestroyInfo.SkippedChildren["missing"] != filepath.Dir(note) {
		t.Fatal("cleanup retry lost the skipped-child ownership boundary")
	}
}

type failingPreparationPublicationStore struct {
	*fakeStore
	fail bool
}

func TestRetriedWorkspaceCleanupKeepsSkippedChildren(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprintf("legacy=%v", legacy), func(t *testing.T) {
			m, st, ws, root := newGitTaskPreparationManager(t)
			if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("/missing/\n"), 0600); err != nil {
				t.Fatal(err)
			}
			runManagerGit(t, root, "add", ".gitignore")
			runManagerGit(t, root, "commit", "-m", "ignore unavailable child")
			project := st.projects["mer"]
			project.Kind = domain.ProjectKindWorkspace
			st.projects["mer"] = project
			st.workspaceRepo["mer"] = []domain.WorkspaceRepoRecord{{Name: "missing", RelativePath: "missing", GitStatus: domain.GitStatusReady}}
			info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
				ProjectID: "mer", SessionID: "mer-retry", Kind: domain.KindWorker, Branch: "ao/retry", RootRepoPath: root, BaseBranch: "main", FreshBranch: true,
				Repos: []ports.WorkspaceProjectRepoConfig{{Name: "missing", RelativePath: "missing", RepoPath: filepath.Join(root, "missing")}},
			})
			if err != nil {
				t.Fatal(err)
			}
			rec := domain.SessionRecord{ID: "mer-retry", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
				ProvisionState: domain.SessionProvisionProvisioning, Metadata: domain.SessionMetadata{Branch: info.Root.Branch, WorkspacePath: info.Root.Path, WorkspaceRepoPath: root}}
			if legacy {
				rec.ClientRequestID = "legacy-retry"
				rec.ProvisionSteps = []domain.SessionProvisionStep{{ID: domain.SessionProvisionStepSetup, Status: domain.SessionProvisionStepRunning}}
			}
			st.sessions[rec.ID] = rec
			for _, row := range info.Worktrees {
				if err := st.UpsertSessionWorktree(context.Background(), domain.SessionWorktreeRecord{SessionID: rec.ID, RepoName: row.RepoName, WorktreePath: row.Path, Branch: row.Branch, BaseSHA: row.BaseSHA}); err != nil {
					t.Fatal(err)
				}
			}
			note := filepath.Join(info.Root.Path, "missing", "notes.txt")
			if err := os.MkdirAll(filepath.Dir(note), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(note, []byte("keep retry notes"), 0600); err != nil {
				t.Fatal(err)
			}
			if legacy {
				if _, _, err := m.rollbackLegacyClientSetup(context.Background(), rec); err != nil {
					t.Fatal(err)
				}
			} else {
				m.store = &failingPreparationPublicationStore{fakeStore: st, fail: true}
				m.completeAsyncChatSpawn(context.Background(), asyncChatSpawn{record: rec, project: project, projectKind: domain.ProjectKindWorkspace,
					cfg: ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker}, retry: true})
			}
			if data, err := os.ReadFile(note); err != nil || string(data) != "keep retry notes" {
				t.Fatalf("retry rollback lost ignored notes: %q, %v", data, err)
			}
		})
	}
}

func (s *failingPreparationPublicationStore) SetSessionProvisionedWorkspace(ctx context.Context, id domain.SessionID, branch, path, repo string, now time.Time) (bool, error) {
	if s.fail {
		return false, errors.New("transient workspace publication failure")
	}
	return s.fakeStore.SetSessionProvisionedWorkspace(ctx, id, branch, path, repo, now)
}

func TestFailedPreparationCanStartOnFirstAttempt(t *testing.T) {
	for _, claimed := range []bool{false, true} {
		t.Run(fmt.Sprintf("claimed=%v", claimed), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m, st, _, ws := newManager()
				deferred := deferredBackground(m)
				publication := &failingPreparationPublicationStore{fakeStore: st, fail: true}
				m.store = publication
				token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
				if err != nil {
					t.Fatal(err)
				}
				cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, TaskPreparation: token}
				var spawned domain.SessionRecord
				var spawnErr error
				done := make(chan struct{})
				if claimed {
					go func() { spawned, _, _, spawnErr = m.Spawn(context.Background(), cfg); close(done) }()
					synctest.Wait()
				}
				(*deferred)[0]()
				publication.fail = false
				if !claimed {
					spawned, _, _, spawnErr = m.Spawn(context.Background(), cfg)
					close(done)
				}
				<-done
				if spawnErr != nil {
					t.Fatalf("first Start Task after successful rollback: %v", spawnErr)
				}
				if spawned.Metadata.WorkspacePath == "" || st.sessions[spawned.ID].IsTaskPreparation {
					t.Fatalf("fresh fallback did not publish a visible workspace: %+v", spawned)
				}
				if ws.createCount != 2 {
					t.Fatalf("workspace creates = %d, want failed preparation and fresh fallback", ws.createCount)
				}
				for _, rec := range st.sessions {
					if rec.IsTaskPreparation {
						t.Fatalf("hidden preparation leaked: %s", rec.ID)
					}
				}
			})
		})
	}
}

func TestFailedClaimedAsyncPreparationFallsBack(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	publication := &failingPreparationPublicationStore{fakeStore: st, fail: true}
	m.store = publication
	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects[string(chatTestProject)])
	if err != nil {
		t.Fatal(err)
	}
	cfg := asyncChatSpawnConfig("start after preparation rollback")
	cfg.TaskPreparation = token
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	publication.fail = false
	(*deferred)[1]()
	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionReady || stored.Metadata.WorkspacePath == "" || stored.IsTaskPreparation {
		t.Fatalf("async fallback did not publish ready session: %+v", stored)
	}
}
