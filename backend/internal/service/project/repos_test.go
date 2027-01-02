package project_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type repoFixture struct {
	mgr      *project.Service
	store    *sqlite.Store
	storeDir string
	dataDir  string
	src      string
}

func newRepoFixture(t *testing.T) repoFixture {
	t.Helper()
	t.Setenv("GIT_CEILING_DIRECTORIES", os.TempDir())
	configureCommitter(t)
	storeDir := t.TempDir()
	store, err := sqlitetest.Open(storeDir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	dataDir := t.TempDir()
	return repoFixture{
		mgr:      project.NewWithDeps(project.Deps{Store: store, DataDir: dataDir}),
		store:    store,
		storeDir: storeDir,
		dataDir:  dataDir,
		src:      t.TempDir(),
	}
}

func (f repoFixture) repo(t *testing.T, name string) string {
	t.Helper()
	return gitRepoWithCommit(t, filepath.Join(f.src, name))
}

func (f repoFixture) seedSession(t *testing.T, projectID string) domain.SessionRecord {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Second)
	rec, err := f.store.CreateSession(context.Background(), domain.SessionRecord{
		ProjectID: domain.ProjectID(projectID),
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessClaudeCode,
		Activity:  domain.Activity{State: domain.ActivityActive, LastActivityAt: now},
		CreatedAt: now,
		UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	return rec
}

func TestAddRepoConvertsSingleRepoProjectOntoOwnedRoot(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	ao := f.repo(t, "ao")
	landing := f.repo(t, "landing")
	cfg := &domain.ProjectConfig{DefaultBranch: "main", PostCreate: []string{"npm ci"}, Env: map[string]string{"A": "1"}}
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: ao, ProjectID: ptr("ao"), Config: cfg}); err != nil {
		t.Fatalf("add project: %v", err)
	}
	old := f.seedSession(t, "ao")

	p, err := f.mgr.AddRepo(ctx, "ao", project.AddRepoInput{Path: landing})
	if err != nil {
		t.Fatalf("add repo: %v", err)
	}
	root := domain.OwnedProjectRoot(f.dataDir, "ao")
	if p.Kind != domain.ProjectKindWorkspace || !p.RootManaged || p.Path != root {
		t.Fatalf("project = kind %q managed %v path %q, want a workspace on %s", p.Kind, p.RootManaged, p.Path, root)
	}
	if len(p.WorkspaceRepos) != 2 || p.WorkspaceRepos[0].Name != "ao" || p.WorkspaceRepos[1].Name != "landing" {
		t.Fatalf("repos = %+v, want ao and landing", p.WorkspaceRepos)
	}
	original := p.WorkspaceRepos[0]
	if original.SourcePath != ao || original.Origin != "added" || original.Setup == nil || original.Setup.PostCreate[0] != "npm ci" {
		t.Fatalf("original repo = %+v, want ao's own folder carrying its post-create step", original)
	}
	if p.Config == nil || len(p.Config.PostCreate) != 0 || p.Config.DefaultBranch != "" || p.Config.Env["A"] != "1" {
		t.Fatalf("config = %+v, want setup moved off the project and env kept", p.Config)
	}
	ignore, err := os.ReadFile(filepath.Join(root, ".gitignore"))
	if err != nil {
		t.Fatalf("read root .gitignore: %v", err)
	}
	for _, want := range []string{"/ao/", "/landing/", "/REPOS.md"} {
		if !strings.Contains(string(ignore), want+"\n") {
			t.Fatalf(".gitignore = %q, want %s", ignore, want)
		}
	}
	if status := gitIn(t, root, "status", "--porcelain"); status != "" {
		t.Fatalf("owned root git status = %q, want clean", status)
	}
	if text, err := os.ReadFile(filepath.Join(root, domain.ProjectReposFileName)); err != nil || !strings.Contains(string(text), "`landing/`") {
		t.Fatalf("REPOS.md = %q, %v; want it to list landing", text, err)
	}
	got, ok, err := f.store.GetSession(ctx, old.ID)
	if err != nil || !ok || got.WorkspaceLayout != domain.SessionWorkspaceLayoutSingle {
		t.Fatalf("old session layout = %q (ok=%v err=%v), want single", got.WorkspaceLayout, ok, err)
	}
	if _, err := f.mgr.AddRepo(ctx, "ao", project.AddRepoInput{Path: landing, Name: "site"}); err == nil {
		t.Fatal("adding the same folder twice was accepted")
	} else {
		wantCode(t, err, "PROJECT_REPO_ALREADY_ADDED")
	}
}

func TestAddRepoOwnsAV1WorkspaceRootInPlace(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	parent := filepath.Join(f.src, "web")
	gitRepoWithCommit(t, filepath.Join(parent, "api"))
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: parent, ProjectID: ptr("web"), AsWorkspace: true}); err != nil {
		t.Fatalf("add workspace: %v", err)
	}
	// A session checked out before the root was owned, on a branch without the
	// root's REPOS.md ignore.
	before := filepath.Join(t.TempDir(), "before")
	gitIn(t, parent, "worktree", "add", "-q", "-b", "ao/before", before)
	landing := f.repo(t, "landing")
	p, err := f.mgr.AddRepo(ctx, "web", project.AddRepoInput{Path: landing})
	if err != nil {
		t.Fatalf("add repo: %v", err)
	}
	if err := os.WriteFile(filepath.Join(before, domain.ProjectReposFileName), []byte("# web\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if status := gitIn(t, before, "status", "--porcelain"); status != "" {
		t.Fatalf("an earlier session's checkout shows %q once REPOS.md is written there, want clean", status)
	}
	if p.Path != parent || !p.RootManaged {
		t.Fatalf("project path %q managed %v, want the same root owned in place", p.Path, p.RootManaged)
	}
	if len(p.WorkspaceRepos) != 2 || p.WorkspaceRepos[0].Origin != "scan" || p.WorkspaceRepos[1].Origin != "added" {
		t.Fatalf("repos = %+v, want api (scan) and landing (added)", p.WorkspaceRepos)
	}
	if log := gitIn(t, parent, "log", "-1", "--format=%s"); strings.TrimSpace(log) != "chore: configure Orchestrator workspace ignores" {
		t.Fatalf("last root commit = %q", log)
	}

	_, err = f.mgr.RemoveRepo(ctx, "web", "api")
	wantCode(t, err, "PROJECT_REPO_SCANNED")
	p, err = f.mgr.RemoveRepo(ctx, "web", "landing")
	if err != nil {
		t.Fatalf("remove repo: %v", err)
	}
	if len(p.WorkspaceRepos) != 1 {
		t.Fatalf("repos after remove = %+v", p.WorkspaceRepos)
	}
	if ignore, _ := os.ReadFile(filepath.Join(parent, ".gitignore")); strings.Contains(string(ignore), "/landing/") {
		t.Fatalf(".gitignore still lists landing: %q", ignore)
	}
	if status := gitIn(t, parent, "status", "--porcelain"); status != "" {
		t.Fatalf("root git status after remove = %q, want clean", status)
	}
}

func TestAddRepoRefusesReposThatAreNotValidChildren(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "ao"), ProjectID: ptr("ao")}); err != nil {
		t.Fatalf("add project: %v", err)
	}
	noOrigin := gitRepoWithCommitNoOrigin(t, filepath.Join(f.src, "local"))
	_, err := f.mgr.AddRepo(ctx, "ao", project.AddRepoInput{Path: noOrigin})
	wantCode(t, err, "WORKSPACE_CHILD_ORIGIN_REQUIRED")
	_, err = f.mgr.AddRepo(ctx, "ao", project.AddRepoInput{Path: f.repo(t, "x"), Name: "REPOS.md"})
	wantCode(t, err, "INVALID_REPO_NAME")
	if got, _, _ := f.store.GetProject(ctx, "ao"); got.RootManaged || got.Kind != domain.ProjectKindSingleRepo {
		t.Fatalf("a refused add changed the project: %+v", got)
	}
}

func TestCreateOwnedProjectWithAndWithoutRepos(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	empty, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs bot"), Repos: []project.AddRepoInput{}})
	if err != nil {
		t.Fatalf("create empty project: %v", err)
	}
	if empty.ID != "docs-bot" || empty.Kind != domain.ProjectKindWorkspace || !empty.RootManaged || empty.Path != domain.OwnedProjectRoot(f.dataDir, "docs-bot") {
		t.Fatalf("empty project = %+v", empty)
	}
	// Only V2 makes a project without a folder, so its orchestrator needs no "V1 → V2" marker.
	if got, err := f.mgr.Get(ctx, empty.ID); err != nil || got.Project.Config == nil || got.Project.Config.Identity == nil || !got.Project.Config.Identity.V2Marked {
		t.Fatalf("owned project config = %+v, %v; want its bot marked V2", got.Project, err)
	}
	site := f.repo(t, "site")
	// Another name (orchestrator names are unique) whose id clashes with the first's.
	docs := f.repo(t, "docs")
	origin := "https://demo:secret@example.com/docs.git?key=secret"
	gitIn(t, docs, "remote", "set-url", "origin", origin)
	full, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs-bot"), Repos: []project.AddRepoInput{{Path: docs}, {Path: site}}})
	if err != nil {
		t.Fatalf("create project with repos: %v", err)
	}
	if full.ID != "docs-bot-2" || len(full.WorkspaceRepos) != 2 || full.Repo != "https://example.com/docs.git" || full.WorkspaceRepos[0].Repo != full.Repo {
		t.Fatalf("project = %+v, want a second id, two repos and the first repo's origin", full)
	}
	if strings.TrimSpace(gitIn(t, docs, "remote", "get-url", "origin")) != origin {
		t.Fatal("reading the origin changed the checkout")
	}
	if status := gitIn(t, full.Path, "status", "--porcelain"); status != "" {
		t.Fatalf("owned root git status = %q, want clean", status)
	}
}

func useGitConfig(t *testing.T, config string) {
	t.Helper()
	for _, key := range []string{"GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(t.TempDir(), "gitconfig")
	if err := os.WriteFile(path, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", path)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
}

func TestWorkspaceCommitsWorkWithoutAGitIdentity(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name, config, want string
	}{
		// useConfigOnly stops git guessing an identity from the machine's hostname.
		{"no identity", "[user]\n\tuseConfigOnly = true\n", "Agent Orchestrator <ao@example.com>"},
		{"the user's identity", "[user]\n\tname = Demo User\n\temail = demo@example.com\n", "Demo User <demo@example.com>"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newRepoFixture(t)
			site := f.repo(t, "site")
			parent := gitRepoWithCommitNoOrigin(t, filepath.Join(f.src, "web"))
			gitRepoWithCommit(t, filepath.Join(parent, "api"))
			useGitConfig(t, tc.config)
			wantLatest := func(root, subject string) {
				t.Helper()
				got := strings.TrimSpace(gitIn(t, root, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%s"))
				if want := tc.want + "|" + tc.want + "|" + subject; got != want {
					t.Fatalf("latest commit = %q, want %q", got, want)
				}
			}

			owned, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs bot"), Repos: []project.AddRepoInput{}})
			if err != nil {
				t.Errorf("create project root: %v", err)
			} else {
				wantLatest(owned.Path, "chore: initialize AO workspace root")
				if _, err := f.mgr.AddRepo(ctx, owned.ID, project.AddRepoInput{Path: site}); err != nil {
					t.Errorf("add repo: %v", err)
				} else {
					wantLatest(owned.Path, "chore: configure Orchestrator workspace ignores")
				}
			}
			if _, err := f.mgr.Add(ctx, project.AddInput{Path: parent, ProjectID: ptr("web"), AsWorkspace: true}); err != nil {
				t.Errorf("adopt existing parent: %v", err)
			} else {
				wantLatest(parent, "chore: configure Orchestrator workspace ignores")
			}
		})
	}
}

func TestAddUsedFolderMakesIndependentOrchestratorInV2Only(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	mode := domain.OrchestratorModeV1
	f.mgr = project.NewWithDeps(project.Deps{Store: f.store, DataDir: f.dataDir, OrchestratorMode: func(context.Context) (domain.OrchestratorMode, error) { return mode, nil }})
	shop := f.repo(t, "shop")
	gitIn(t, shop, "branch", "develop")
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: shop}); err != nil {
		t.Fatal(err)
	}
	again := project.AddInput{Path: shop, NewOrchestrator: true}
	_, err := f.mgr.Add(ctx, again)
	wantCode(t, err, "PATH_ALREADY_REGISTERED")

	mode = domain.OrchestratorModeV2
	_, err = f.mgr.Add(ctx, project.AddInput{Path: shop})
	wantCode(t, err, "PATH_ALREADY_REGISTERED")
	_, err = f.mgr.Add(ctx, project.AddInput{Path: shop, NewOrchestrator: true, ClonePreparationID: "same-add-again"})
	wantCode(t, err, "PATH_ALREADY_REGISTERED")
	_, err = f.mgr.Add(ctx, project.AddInput{Path: shop, NewOrchestrator: true, Name: ptr("Shop")})
	wantCode(t, err, "ORCHESTRATOR_NAME_TAKEN")

	alias := filepath.Join(t.TempDir(), "shop")
	if err := os.Symlink(shop, alias); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	routines := []domain.OrchestratorRoutine{{ID: "rt_brief", Name: "Brief", Schedule: "0 9 * * *", Instruction: "Summarize"}}
	for _, want := range []struct {
		in         project.AddInput
		id         domain.ProjectID
		name, base string
	}{
		{again, "shop-2", "shop 2", ""},
		{project.AddInput{Path: alias, NewOrchestrator: true, Config: &domain.ProjectConfig{DefaultBranch: "develop"}}, "shop-3", "shop 3", "develop"},
		{project.AddInput{Path: shop, NewOrchestrator: true, Config: &domain.ProjectConfig{DefaultBranch: domain.DefaultBranchAuto, Routines: routines}}, "shop-4", "shop 4", ""},
	} {
		got, err := f.mgr.Add(ctx, want.in)
		if err != nil {
			t.Fatal(err)
		}
		if got.ID != want.id || got.Name != want.name || !got.RootManaged || len(got.WorkspaceRepos) != 1 || got.WorkspaceRepos[0].Name != "shop" {
			t.Fatalf("new orchestrator = %+v, want %+v with the one repo", got, want)
		}
		repos, err := f.store.ListWorkspaceRepos(ctx, string(got.ID))
		if err != nil || repos[0].DefaultBranch != want.base {
			t.Fatalf("repos = %+v, %v; want base %s", repos, err, want.base)
		}
	}
	_, err = f.mgr.Add(ctx, project.AddInput{Path: shop, NewOrchestrator: true, Config: &domain.ProjectConfig{Routines: routines}})
	wantCode(t, err, "INVALID_PROJECT_CONFIG")

	// A workspace root and its child can have one folder name.
	suite := f.repo(t, "suite")
	child := gitRepoWithCommit(t, filepath.Join(suite, "suite"))
	gitIn(t, child, "remote", "set-url", "origin", "https://example.com/child.git")
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: suite, AsWorkspace: true}); err != nil {
		t.Fatal(err)
	}
	both, err := f.mgr.Add(ctx, project.AddInput{Path: suite, NewOrchestrator: true})
	if err != nil || len(both.WorkspaceRepos) != 2 {
		t.Fatalf("shared workspace = %+v, %v; want both repos", both.WorkspaceRepos, err)
	}

	for name, want := range map[string]string{"separate": "", "linked": "WORKSPACE_CHILD_IS_WORKTREE"} {
		folder := filepath.Join(f.src, name)
		if name == "linked" {
			gitIn(t, shop, "worktree", "add", "-b", "linked", folder)
		} else {
			f.repo(t, name)
			gitIn(t, folder, "init", "--separate-git-dir="+filepath.Join(t.TempDir(), "git"))
		}
		if _, err := f.mgr.Add(ctx, project.AddInput{Path: folder}); err != nil {
			t.Fatal(err)
		}
		_, err := f.mgr.Add(ctx, project.AddInput{Path: folder, NewOrchestrator: true})
		if want != "" {
			wantCode(t, err, want)
		} else if err != nil {
			t.Fatalf("%s git dir: %v", name, err)
		}
	}

	if first, err := f.mgr.Get(ctx, "shop"); err != nil || first.Project.Path != shop || first.Project.RootManaged {
		t.Fatalf("the first orchestrator changed: %+v, %v", first.Project, err)
	}
}

func TestOrchestratorIdentityRoundTripsAndNamesStayUnique(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	for _, id := range []string{"web", "web2"} {
		if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, id), ProjectID: ptr(id), Name: ptr("Web")}); err != nil {
			t.Fatalf("add %s: %v", id, err)
		}
	}
	list, err := f.mgr.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if list[0].Identity == nil || list[0].Identity.Name != "Web" || list[1].Identity == nil || list[1].Identity.Name != "Web-2" || list[1].Identity.NameSet {
		t.Fatalf("default orchestrator names = %+v / %+v, want Web and Web-2", list[0].Identity, list[1].Identity)
	}
	if list[0].Identity.OrchestratorID != "" {
		t.Fatalf("orchestrator id before any V2 use = %q", list[0].Identity.OrchestratorID)
	}

	_, err = f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Name: ptr("web-2")})
	wantCode(t, err, "ORCHESTRATOR_NAME_TAKEN")

	p, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Name: ptr("Ops"), Color: ptr("green.tuner"), Objective: ptr("Keep CI green."), SetUp: boolPtr(true)})
	if err != nil {
		t.Fatalf("set identity: %v", err)
	}
	if p.Identity == nil || p.Identity.Name != "Ops" || p.Identity.Color != "green.tuner" || p.Identity.Objective != "Keep CI green." || !p.Identity.SetUp {
		t.Fatalf("identity = %+v", p.Identity)
	}
	edited, err := f.mgr.Get(ctx, "web")
	if err != nil || edited.Project.Identity == nil || edited.Project.Identity.OrchestratorID == "" {
		t.Fatalf("an identity edit is a V2 use; orchestrator id = %+v, %v", edited.Project.Identity, err)
	}
	orchestratorID := edited.Project.Identity.OrchestratorID
	templated, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Objective: ptr("Keep my PR review queue clear."), ObjectiveTemplate: ptr("pr-reviewer")})
	wantRules, _ := domain.OrchestratorObjectiveTemplateRules("pr-reviewer")
	if err != nil || templated.Identity.ObjectiveTemplate != "pr-reviewer" || templated.Identity.ObjectiveRules != wantRules || templated.Identity.PRWatch != domain.OrchestratorObjectiveTemplateNeedsPRWatch("pr-reviewer") {
		t.Fatalf("identity after picking a template = %+v, %v; want the template's rules", templated.Identity, err)
	}
	cleared, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Objective: ptr(""), ObjectiveTemplate: ptr("pr-reviewer")})
	if err != nil || cleared.Identity.Objective != "" || cleared.Identity.ObjectiveTemplate != "" || cleared.Identity.ObjectiveRules != "" || cleared.Identity.PRWatch {
		t.Fatalf("identity after clearing the objective = %+v, %v; want nothing from the template", cleared.Identity, err)
	}
	if _, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Objective: ptr("Keep CI green.")}); err != nil {
		t.Fatal(err)
	}
	// The same words taking a ready objective get its morning brief in place of the daily check.
	if _, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Objective: ptr("Keep CI green."), ObjectiveTemplate: ptr("pr-reviewer")}); err != nil {
		t.Fatal(err)
	}
	if row, _, err := f.store.GetProject(ctx, "web"); err != nil || len(row.Config.Routines) != 1 || row.Config.Routines[0].Name != domain.MorningBriefRoutineName {
		t.Fatalf("routines after a template for the same words = %+v, %v; want its morning brief", row.Config.Routines, err)
	}
	for _, objective := range []string{"Keep CI green!", "Keep CI green."} {
		if _, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Objective: ptr(objective)}); err != nil {
			t.Fatal(err)
		}
	}
	_, err = f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Color: ptr("Green")})
	wantCode(t, err, "INVALID_ORCHESTRATOR_IDENTITY")
	_, err = f.mgr.SetIdentity(ctx, "web2", project.SetIdentityInput{Name: ptr("OPS")})
	wantCode(t, err, "ORCHESTRATOR_NAME_TAKEN")

	if _, err := f.mgr.SetConfig(ctx, "web", project.SetConfigInput{Config: domain.ProjectConfig{AgentRules: "be brief"}}); err != nil {
		t.Fatalf("set config: %v", err)
	}
	got, err := f.mgr.Get(ctx, "web")
	if err != nil || got.Project.Identity == nil || got.Project.Identity.Name != "Ops" || got.Project.Identity.Objective != "Keep CI green." {
		t.Fatalf("identity after a V1 config save = %+v, %v; want it kept", got.Project, err)
	}
	if got.Project.Identity.OrchestratorID != orchestratorID {
		t.Fatalf("orchestrator id after edits = %q, want %q", got.Project.Identity.OrchestratorID, orchestratorID)
	}
}

func TestUnreadableConfigIsRefusedWithAClearError(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "web"), ProjectID: ptr("web")}); err != nil {
		t.Fatal(err)
	}
	raw, err := sql.Open("sqlite", "file:"+filepath.Join(f.storeDir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	if _, err := raw.Exec(`UPDATE projects SET config = '{"identity": 5}' WHERE id = 'web'`); err != nil {
		t.Fatal(err)
	}
	_, err = f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Name: ptr("Ops")})
	wantCode(t, err, "PROJECT_CONFIG_UNREADABLE")
	_, err = f.mgr.SetConfig(ctx, "web", project.SetConfigInput{Config: domain.ProjectConfig{AgentRules: "be brief"}})
	wantCode(t, err, "PROJECT_CONFIG_UNREADABLE")
}

func TestOrchestratorMadeInV2HasItsIDFromTheStart(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs")}); err != nil {
		t.Fatal(err)
	}
	got, err := f.mgr.Get(ctx, "docs")
	if err != nil || got.Project.Identity == nil || got.Project.Identity.OrchestratorID == "" {
		t.Fatalf("orchestrator made in V2 = %+v, %v; want its id set", got.Project.Identity, err)
	}
}

func boolPtr(b bool) *bool { return &b }

// A session on an owned root is that root's checkout with each repo's checkout
// in its folder, and git in the root sees none of them. A session made after
// another repo is added gets the newer .gitignore commit.
func TestOwnedRootSessionsStartCleanWithEveryRepoInside(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "ao"), ProjectID: ptr("ao")}); err != nil {
		t.Fatalf("add project: %v", err)
	}
	p, err := f.mgr.AddRepo(ctx, "ao", project.AddRepoInput{Path: f.repo(t, "landing")})
	if err != nil {
		t.Fatalf("add repo: %v", err)
	}
	ws, err := gitworktree.New(gitworktree.Options{ManagedRoot: t.TempDir(), RepoResolver: gitworktree.StaticRepoResolver{"ao": p.Path}})
	if err != nil {
		t.Fatal(err)
	}
	spawn := func(id string) ports.WorkspaceProjectInfo {
		t.Helper()
		repos, err := f.store.ListWorkspaceRepos(ctx, "ao")
		if err != nil {
			t.Fatal(err)
		}
		var children []ports.WorkspaceProjectRepoConfig
		for _, repo := range repos {
			children = append(children, ports.WorkspaceProjectRepoConfig{Name: repo.Name, RelativePath: repo.RelativePath, RepoPath: repo.SourcePathUnder(p.Path), BaseBranch: "main"})
		}
		info, err := ws.CreateWorkspaceProject(ctx, ports.WorkspaceProjectConfig{
			ProjectID: "ao", SessionID: domain.SessionID(id), Kind: domain.KindWorker, SessionPrefix: "ao",
			Branch: "ao/" + id, RootRepoPath: p.Path, Repos: children,
		})
		if err != nil {
			t.Fatalf("create session %s: %v", id, err)
		}
		return info
	}
	assertSession := func(info ports.WorkspaceProjectInfo, names ...string) {
		t.Helper()
		if status := gitIn(t, info.Root.Path, "status", "--porcelain"); status != "" {
			t.Fatalf("root checkout git status = %q, want clean", status)
		}
		for _, name := range names {
			if _, err := os.Stat(filepath.Join(info.Root.Path, name, ".git")); err != nil {
				t.Fatalf("session has no checkout of %s: %v", name, err)
			}
		}
	}
	assertSession(spawn("ao-1"), "ao", "landing")

	if _, err := f.mgr.AddRepo(ctx, "ao", project.AddRepoInput{Path: f.repo(t, "docs")}); err != nil {
		t.Fatalf("add third repo: %v", err)
	}
	assertSession(spawn("ao-2"), "ao", "docs", "landing")
}

// Owning a V1 workspace root in place refuses a repo whose name a scanned
// repo or a tracked root file already has, and a root holding the user's own
// REPOS.md, before anything changes.
func TestAddRepoRefusesClashesWhenOwningARootInPlace(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	parent := filepath.Join(f.src, "web")
	gitRepoWithCommit(t, filepath.Join(parent, "api"))
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: parent, ProjectID: ptr("web"), AsWorkspace: true}); err != nil {
		t.Fatalf("add workspace: %v", err)
	}
	_, err := f.mgr.AddRepo(ctx, "web", project.AddRepoInput{Path: f.repo(t, "api")})
	wantCode(t, err, "PROJECT_REPO_NAME_TAKEN")

	if err := os.WriteFile(filepath.Join(parent, "README.md"), []byte("hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	gitIn(t, parent, "add", "README.md")
	gitIn(t, parent, "commit", "-m", "readme")
	_, err = f.mgr.AddRepo(ctx, "web", project.AddRepoInput{Path: f.repo(t, "docs"), Name: "README.md"})
	wantCode(t, err, "PROJECT_REPO_NAME_TAKEN")

	if err := os.WriteFile(filepath.Join(parent, "REPOS.md"), []byte("my notes\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = f.mgr.AddRepo(ctx, "web", project.AddRepoInput{Path: f.repo(t, "site")})
	wantCode(t, err, "PROJECT_ROOT_FILE_TAKEN")
	if got, _, _ := f.store.GetProject(ctx, "web"); got.RootManaged {
		t.Fatal("a refused add owned the root")
	}
	if text, _ := os.ReadFile(filepath.Join(parent, "REPOS.md")); string(text) != "my notes\n" {
		t.Fatalf("the user's REPOS.md changed: %q", text)
	}
}

// A project whose folder has a reserved name keeps working once converted: its
// repo takes a valid folder name.
func TestConvertingAReservedFolderNameGivesTheRepoAValidName(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "__root__"), ProjectID: ptr("odd")}); err != nil {
		t.Fatalf("add project: %v", err)
	}
	p, err := f.mgr.AddRepo(ctx, "odd", project.AddRepoInput{Path: f.repo(t, "landing")})
	if err != nil {
		t.Fatalf("add repo: %v", err)
	}
	if len(p.WorkspaceRepos) != 2 {
		t.Fatalf("repos = %+v, want the converted repo and landing", p.WorkspaceRepos)
	}
	for _, repo := range p.WorkspaceRepos {
		if domain.IsReservedWorkspaceRepoName(repo.Name) || domain.ValidateWorkspaceRepoName(repo.Name) != nil {
			t.Fatalf("repo name %q is not a valid repo folder", repo.Name)
		}
	}
}

// Converting a workspace whose root folder's name matches one of its scanned
// repos keeps both: the root's repo takes a suffix.
func TestConvertedRootNameDoesNotTakeAScannedRepoName(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	parent := gitRepoWithCommit(t, filepath.Join(f.src, "web app"))
	gitRepoWithCommit(t, filepath.Join(parent, "web-app"))
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: parent, ProjectID: ptr("web"), AsWorkspace: true}); err != nil {
		t.Fatalf("add workspace: %v", err)
	}
	p, err := f.mgr.AddRepo(ctx, "web", project.AddRepoInput{Path: f.repo(t, "landing")})
	if err != nil {
		t.Fatalf("add repo: %v", err)
	}
	names := map[string]bool{}
	for _, repo := range p.WorkspaceRepos {
		names[repo.Name] = true
	}
	if len(p.WorkspaceRepos) != 3 || !names["web-app"] || !names["web-app-2"] || !names["landing"] {
		t.Fatalf("repos = %+v, want web-app (scanned), web-app-2 (the old root) and landing", p.WorkspaceRepos)
	}
}

// An owned root's folder is replaced only when it is a leftover holding
// nothing but Orchestrator's files. Another project's checkout there is
// refused and left exactly as it was.
func TestOwnedRootNeverReplacesAnOccupiedFolder(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	taken := domain.OwnedProjectRoot(f.dataDir, "web")
	gitRepoWithCommit(t, taken)
	if err := os.WriteFile(filepath.Join(taken, "draft.txt"), []byte("unsaved"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: taken, ProjectID: ptr("site")}); err != nil {
		t.Fatalf("register the checkout: %v", err)
	}
	if _, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Web app"), ProjectID: ptr("web")}); !hasAPICode(err, "PROJECT_ROOT_TAKEN") {
		t.Fatalf("owned project over a checkout err = %v, want PROJECT_ROOT_TAKEN", err)
	}
	if data, err := os.ReadFile(filepath.Join(taken, "draft.txt")); err != nil || string(data) != "unsaved" {
		t.Fatalf("checkout file after refusal = %q, %v", data, err)
	}

	leftover := domain.OwnedProjectRoot(f.dataDir, "docs")
	if err := os.MkdirAll(filepath.Join(leftover, ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(leftover, domain.ProjectReposFileName), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	docs, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs"), ProjectID: ptr("docs")})
	if err != nil || docs.Path != leftover {
		t.Fatalf("owned project over a leftover root = %+v, %v", docs, err)
	}
}

func hasAPICode(err error, code string) bool {
	var apiErr *apierr.Error
	return errors.As(err, &apiErr) && apiErr.Code == code
}

// A repo add whose ignore commit failed leaves .gitignore written but not
// committed; adding it again finishes that commit, so new sessions branch
// from a root that ignores the repo.
func TestAddRepoRetryFinishesAFailedIgnoreCommit(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	owned, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs")})
	if err != nil {
		t.Fatalf("create owned project: %v", err)
	}
	hook := filepath.Join(owned.Path, ".git", "hooks", "pre-commit")
	if err := os.MkdirAll(filepath.Dir(hook), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hook, []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	site := f.repo(t, "site")
	if _, err := f.mgr.AddRepo(ctx, owned.ID, project.AddRepoInput{Path: site}); err == nil {
		t.Fatal("AddRepo succeeded although the ignore commit failed")
	}
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	if _, err := f.mgr.AddRepo(ctx, owned.ID, project.AddRepoInput{Path: site}); err != nil {
		t.Fatalf("retry AddRepo: %v", err)
	}
	if status := gitIn(t, owned.Path, "status", "--porcelain", "--", ".gitignore"); status != "" {
		t.Fatalf(".gitignore after retry = %q, want committed", status)
	}
	if committed := gitIn(t, owned.Path, "show", "HEAD:.gitignore"); !strings.Contains(committed, "site") {
		t.Fatalf("committed .gitignore = %q, want the site entry", committed)
	}
}

// The project list marks a project whose folder Orchestrator owns, so V2's
// setup never suggests that folder as a repo to work in.
func TestListMarksOrchestratorOwnedRoots(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "ao"), ProjectID: ptr("ao")}); err != nil {
		t.Fatalf("add project: %v", err)
	}
	if _, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs bot"), Repos: []project.AddRepoInput{}}); err != nil {
		t.Fatalf("create owned project: %v", err)
	}
	list, err := f.mgr.List(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	managed := map[domain.ProjectID]bool{}
	for _, summary := range list {
		managed[summary.ID] = summary.RootManaged
	}
	if len(managed) != 2 || managed["ao"] || !managed["docs-bot"] {
		t.Fatalf("rootManaged by project = %v, want only docs-bot", managed)
	}
	raw, err := json.Marshal(list)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if got := strings.Count(string(raw), `"rootManaged":true`); got != 1 {
		t.Fatalf("list JSON carries rootManaged %d times, want once: %s", got, raw)
	}
}

// A converted workspace keeps its old root as a repo with the scanned children
// under it. That repo can't be removed on its own: the children would stay
// checked out under it, and as scanned repos nothing could remove them.
func TestRemoveRepoRefusesAConvertedRootWithReposInside(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	parent := gitRepoWithCommit(t, filepath.Join(f.src, "web"))
	gitRepoWithCommit(t, filepath.Join(parent, "api"))
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: parent, ProjectID: ptr("web"), AsWorkspace: true}); err != nil {
		t.Fatalf("add workspace: %v", err)
	}
	p, err := f.mgr.AddRepo(ctx, "web", project.AddRepoInput{Path: f.repo(t, "landing")})
	if err != nil {
		t.Fatalf("add repo: %v", err)
	}
	var oldRoot string
	for _, repo := range p.WorkspaceRepos {
		if repo.SourcePath == parent {
			oldRoot = repo.Name
		}
	}
	if oldRoot == "" {
		t.Fatalf("repos = %+v, want the old root as a repo", p.WorkspaceRepos)
	}
	_, err = f.mgr.RemoveRepo(ctx, "web", oldRoot)
	wantCode(t, err, "PROJECT_REPO_HAS_NESTED_REPOS")
	after, err := f.mgr.Get(ctx, "web")
	if err != nil || len(after.Project.WorkspaceRepos) != 3 {
		t.Fatalf("repos after a refused remove = %+v, %v; want all three kept", after.Project.WorkspaceRepos, err)
	}
	if _, err := f.mgr.RemoveRepo(ctx, "web", "landing"); err != nil {
		t.Fatalf("remove a repo with nothing inside: %v", err)
	}
}

// Orchestrator names stay unique on create as on edit: a second V2 create, or
// an add naming its orchestrator, can't take a name another orchestrator has.
func TestCreateRefusesATakenOrchestratorName(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Web"), Repos: []project.AddRepoInput{}}); err != nil {
		t.Fatalf("create first orchestrator: %v", err)
	}
	_, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("web"), Repos: []project.AddRepoInput{}})
	wantCode(t, err, "ORCHESTRATOR_NAME_TAKEN")
	_, err = f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs"), Repos: []project.AddRepoInput{}, Config: &domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "WEB"}}})
	wantCode(t, err, "ORCHESTRATOR_NAME_TAKEN")
	_, err = f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "site"), ProjectID: ptr("site"), Config: &domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "web"}}})
	wantCode(t, err, "ORCHESTRATOR_NAME_TAKEN")
	// A V1 add without an orchestrator name may share a project name, as before.
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "web"), ProjectID: ptr("web-folder")}); err != nil {
		t.Fatalf("a V1 add without an orchestrator name was refused: %v", err)
	}
	if _, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Docs"), Repos: []project.AddRepoInput{}}); err != nil {
		t.Fatalf("create with a free name: %v", err)
	}
}

type recordingFiles struct{ writes []domain.ProjectID }

func (r *recordingFiles) WriteProjectFiles(_ context.Context, id domain.ProjectID) error {
	r.writes = append(r.writes, id)
	return nil
}

func TestRenamingTheOrchestratorRewritesItsFiles(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	files := &recordingFiles{}
	mgr := project.NewWithDeps(project.Deps{Store: f.store, DataDir: f.dataDir, ProjectFiles: files})
	if _, err := mgr.Add(ctx, project.AddInput{Path: f.repo(t, "web"), ProjectID: ptr("web"), Name: ptr("Web")}); err != nil {
		t.Fatal(err)
	}
	files.writes = nil
	if _, err := mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Name: ptr("Release Bot")}); err != nil {
		t.Fatal(err)
	}
	if len(files.writes) != 1 || files.writes[0] != "web" {
		t.Fatalf("writes after a rename = %v, want one for web", files.writes)
	}
	if _, err := mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Color: ptr("green.tuner")}); err != nil {
		t.Fatal(err)
	}
	if len(files.writes) != 1 {
		t.Fatalf("writes after a color change = %v, want none", files.writes)
	}
	if _, err := mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Objective: ptr("Test PRs"), MorningBrief: new(true)}); err != nil {
		t.Fatal(err)
	}
	files.writes = nil
	if _, err := mgr.SetIdentity(ctx, "web", project.SetIdentityInput{MorningBrief: new(false)}); err != nil {
		t.Fatal(err)
	}
	if len(files.writes) != 1 || files.writes[0] != "web" {
		t.Fatalf("brief-only writes = %v", files.writes)
	}
}

func TestNewOrchestratorStartsWithItsTemplateRulesAndAMorningBrief(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	add := func(name string, identity domain.OrchestratorIdentity) (domain.ProjectConfig, error) {
		t.Helper()
		p, err := f.mgr.Add(ctx, project.AddInput{Name: ptr(name), Repos: []project.AddRepoInput{}, Config: &domain.ProjectConfig{Identity: &identity}})
		if err != nil {
			return domain.ProjectConfig{}, err
		}
		row, _, err := f.store.GetProject(ctx, string(p.ID))
		return row.Config, err
	}

	ready, err := add("Reviews", domain.OrchestratorIdentity{SetUp: true, Objective: "Keep my queue clear.", ObjectiveTemplate: "pr-reviewer"})
	if err != nil {
		t.Fatal(err)
	}
	rules, _ := domain.OrchestratorObjectiveTemplateRules("pr-reviewer")
	if rules == "" || ready.Identity.ObjectiveRules != rules || !ready.Identity.PRWatch {
		t.Fatalf("ready objective identity = %+v", ready.Identity)
	}
	if len(ready.Routines) != 1 || ready.Routines[0].Name != domain.MorningBriefRoutineName || ready.Routines[0].RunAs != domain.RoutineRunAsOrchestrator {
		t.Fatalf("routines = %+v, want the morning brief", ready.Routines)
	}
	own, err := add("Own", domain.OrchestratorIdentity{SetUp: true, Objective: "Keep the docs current."})
	if err != nil {
		t.Fatal(err)
	}
	if own.Identity.ObjectiveRules != "" || own.Identity.PRWatch || len(own.Routines) != 1 || own.Routines[0].Schedule != "0 9 * * *" {
		t.Fatalf("own objective config = %+v", own)
	}
	// The other ready objectives, and unknown ones, start like one the user wrote: no template, rules or PR watch.
	for _, id := range []string{"migration-engineer", "nope"} {
		cfg, err := add(id, domain.OrchestratorIdentity{SetUp: true, Objective: "x", ObjectiveTemplate: id})
		if err != nil || cfg.Identity.ObjectiveTemplate != "" || cfg.Identity.ObjectiveRules != "" || cfg.Identity.PRWatch || len(cfg.Routines) != 1 || cfg.Routines[0].Schedule != "0 9 * * *" {
			t.Fatalf("%s config = %+v, %v; want it set up like a written objective", id, cfg, err)
		}
	}
	// Adding to the ready objective's text keeps it set up.
	edited, err := add("Reviews 2", domain.OrchestratorIdentity{SetUp: true, Objective: "Keep my queue clear. Also tell me where to look deeper.", ObjectiveTemplate: "pr-reviewer"})
	if err != nil || edited.Identity.ObjectiveTemplate != "pr-reviewer" || edited.Identity.ObjectiveRules != rules || !edited.Identity.PRWatch {
		t.Fatalf("edited ready objective = %+v, %v", edited.Identity, err)
	}
}

func TestObjectiveChangeKeepsItsSetupAndClearingRemovesIt(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "web"), ProjectID: ptr("web")}); err != nil {
		t.Fatal(err)
	}
	set := func(in project.SetIdentityInput) domain.OrchestratorIdentity {
		t.Helper()
		if _, err := f.mgr.SetIdentity(ctx, "web", in); err != nil {
			t.Fatal(err)
		}
		row, _, err := f.store.GetProject(ctx, "web")
		if err != nil {
			t.Fatal(err)
		}
		return *row.Config.Identity
	}
	if got := set(project.SetIdentityInput{Objective: ptr("A"), ObjectiveRules: ptr("- a"), PRWatch: new(true), MorningBrief: new(true)}); got.ObjectiveRules != "- a" {
		t.Fatalf("saved together = %+v", got)
	}
	set(project.SetIdentityInput{Objective: ptr("A"), MorningBrief: new(true)})
	row, _, err := f.store.GetProject(ctx, "web")
	if err != nil || len(row.Config.Routines) != 1 || !row.Config.Routines[0].ObjectiveManaged {
		t.Fatalf("brief = %+v, %v", row.Config.Routines, err)
	}
	// General's settings, read before the objective changes and saved after.
	stale := row.Config
	told := 0
	f.mgr.OnObjectiveChange(func() { told++ })
	if got := set(project.SetIdentityInput{Objective: ptr("B")}); !got.PRWatch || got.ObjectiveRules != "- a" || got.ObjectiveRulesFor != "A" || told != 1 {
		t.Fatalf("after an objective edit = %+v, told %d times", got, told)
	}
	view, _, err := f.mgr.Identity(ctx, "web")
	if err != nil || !view.ObjectiveRulesStale {
		t.Fatalf("view after an objective edit = %+v, %v", view, err)
	}
	if got := set(project.SetIdentityInput{Objective: ptr("")}); got.PRWatch || got.ObjectiveRules != "" || told != 1 {
		t.Fatalf("after the objective was cleared = %+v, told %d times", got, told)
	}
	row, _, err = f.store.GetProject(ctx, "web")
	if err != nil || len(row.Config.Routines) != 0 {
		t.Fatalf("brief after clearing = %+v, %v", row.Config.Routines, err)
	}
	if _, err := f.mgr.UpdateSettings(ctx, "web", project.UpdateSettingsInput{DisplayName: row.DisplayName, Config: stale}); err != nil {
		t.Fatal(err)
	}
	row, _, err = f.store.GetProject(ctx, "web")
	if err != nil || len(row.Config.Routines) != 0 {
		t.Fatalf("a settings save prepared before the objective was cleared brought back = %+v, %v", row.Config.Routines, err)
	}
	if got := set(project.SetIdentityInput{Objective: ptr("B"), ObjectiveRules: ptr("- b")}); got.ObjectiveRules != "- b" {
		t.Fatalf("after the rules were rewritten = %+v", got)
	}
	if got := set(project.SetIdentityInput{Objective: ptr("")}); got.ObjectiveRules != "" {
		t.Fatalf("after the objective was cleared = %+v", got)
	}
}

func TestAPRWatchLimitFromAnOlderClientIsIgnored(t *testing.T) {
	ctx := context.Background()
	f := newRepoFixture(t)
	if _, err := f.mgr.Add(ctx, project.AddInput{Path: f.repo(t, "web"), ProjectID: ptr("web"), Name: ptr("Web")}); err != nil {
		t.Fatal(err)
	}
	for _, limit := range []int{-1, 12, 51} {
		p, err := f.mgr.SetIdentity(ctx, "web", project.SetIdentityInput{Objective: ptr("Test my PRs."), PRWatch: new(true), PRWatchLimit: &limit})
		if err != nil || !p.Identity.PRWatch || p.Identity.PRWatchLimit != 0 {
			t.Fatalf("limit %d: %+v, %v", limit, p.Identity, err)
		}
	}
}

func TestEmptyCloneWorkspaceBeforeAndAfterFirstCommit(t *testing.T) {
	ctx := t.Context()
	f := newRepoFixture(t)
	gitIn(t, f.src, "init", "--bare", "-b", "trunk", "empty.git")
	gitIn(t, f.src, "clone", "empty.git", "child")
	child := filepath.Join(f.src, "child")
	gitIn(t, child, "symbolic-ref", "HEAD", "refs/heads/trunk")
	p, err := f.mgr.Add(ctx, project.AddInput{Name: ptr("Demo"), Repos: []project.AddRepoInput{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.mgr.AddRepo(ctx, p.ID, project.AddRepoInput{Path: child}); err != nil {
		t.Fatal(err)
	}
	repos, err := f.store.ListWorkspaceRepos(ctx, string(p.ID))
	if err != nil || len(repos) != 1 || repos[0].DefaultBranch != "trunk" {
		t.Fatalf("registered repos = %+v, %v", repos, err)
	}
	ws, err := gitworktree.New(gitworktree.Options{ManagedRoot: t.TempDir(), RepoResolver: gitworktree.StaticRepoResolver{p.ID: p.Path}})
	if err != nil {
		t.Fatal(err)
	}
	spawn := func(id string) ports.WorkspaceProjectInfo {
		t.Helper()
		base, err := ws.ResolveDefaultBranch(ctx, child, repos[0].DefaultBranch)
		if err != nil {
			t.Fatal(err)
		}
		info, err := ws.CreateWorkspaceProject(ctx, ports.WorkspaceProjectConfig{
			ProjectID: p.ID, SessionID: domain.SessionID(id), Kind: domain.KindWorker, Branch: "ao/" + id, RootRepoPath: p.Path, FreshBranch: true,
			Repos: []ports.WorkspaceProjectRepoConfig{{Name: "child", RelativePath: "child", RepoPath: child, BaseRef: base.BaseRef}},
		})
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	first := spawn("first")
	wt := first.Worktrees[1]
	if wt.BaseSHA != "" || wt.CreationSHA != ports.UnbornCreationSHA || strings.TrimSpace(gitIn(t, wt.Path, "symbolic-ref", "HEAD")) != "refs/heads/ao/first" {
		t.Fatalf("empty worktree = %+v", wt)
	}
	if spawn("first").Worktrees[1].Path != wt.Path || gitIn(t, child, "for-each-ref") != "" || strings.TrimSpace(gitIn(t, child, "symbolic-ref", "HEAD")) != "refs/heads/trunk" {
		t.Fatal("reopening changed the empty checkout")
	}
	restore := func(row ports.WorkspaceRepoInfo) {
		t.Helper()
		_, err := ws.Restore(ctx, ports.WorkspaceConfig{
			ProjectID: p.ID, SessionID: row.SessionID, Branch: row.Branch, RepoPath: child, Path: row.Path, RestoreUnborn: row.CreationSHA == ports.UnbornCreationSHA,
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	gitIn(t, child, "worktree", "remove", wt.Path)
	restore(wt)
	if gitIn(t, child, "for-each-ref") != "" || strings.TrimSpace(gitIn(t, wt.Path, "symbolic-ref", "HEAD")) != "refs/heads/ao/first" {
		t.Fatal("restoring an empty worktree changed its branch or created a ref")
	}
	commitFile := func(dir, file string) string {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, file), []byte(file), 0o600); err != nil {
			t.Fatal(err)
		}
		gitIn(t, dir, "add", file)
		gitIn(t, dir, "commit", "-m", "Add "+file)
		return strings.TrimSpace(gitIn(t, dir, "rev-parse", "HEAD"))
	}
	commit := commitFile(wt.Path, "session.txt")
	if err := ws.ForceDestroy(ctx, ports.WorkspaceInfo{RepoPath: child, Path: wt.Path, Branch: wt.Branch, SessionID: wt.SessionID, ProjectID: p.ID}); err != nil {
		t.Fatal(err)
	}
	independent := spawn("independent").Worktrees[1]
	restore(wt)
	if independent.BaseSHA != "" || strings.TrimSpace(gitIn(t, child, "for-each-ref", "--format=%(refname)")) != "refs/heads/ao/first" || gitIn(t, wt.Path, "show", "HEAD:session.txt") != "session.txt" {
		t.Fatalf("new workspace reused or changed another session's history: %+v", independent)
	}
	gitIn(t, child, "worktree", "remove", independent.Path)
	source := commitFile(child, "source.txt")
	restore(independent)
	if strings.TrimSpace(gitIn(t, independent.Path, "symbolic-ref", "HEAD")) != "refs/heads/ao/independent" || gitIn(t, independent.Path, "ls-files") != "" || gitIn(t, child, "for-each-ref", "refs/heads/ao/independent") != "" {
		t.Fatal("restoring an empty session took the later source commit")
	}
	if next := spawn("second").Worktrees[1]; next.BaseSHA != source || gitIn(t, next.Path, "show", "HEAD:source.txt") != "source.txt" || strings.TrimSpace(gitIn(t, wt.Path, "rev-parse", "HEAD")) != commit {
		t.Fatalf("new workspace missed the user's first commit or changed session history: %+v", next)
	}
	gitIn(t, child, "worktree", "remove", wt.Path)
	gitIn(t, child, "remote", "add", "upstream", "../empty.git")
	gitIn(t, child, "config", "checkout.defaultRemote", "upstream")
	gitIn(t, child, "update-ref", "refs/remotes/upstream/ao/first", commit)
	gitIn(t, child, "branch", "-D", wt.Branch)
	restore(wt)
	if strings.TrimSpace(gitIn(t, wt.Path, "rev-parse", "HEAD")) != commit {
		t.Fatal("restore missed the session's tracking ref")
	}
	if gitIn(t, filepath.Join(f.src, "empty.git"), "for-each-ref") != "" {
		t.Fatal("remote changed")
	}
}
