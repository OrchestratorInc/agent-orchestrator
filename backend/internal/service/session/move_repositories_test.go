package session

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitrun"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

var movedRepos = map[string]string{
	"api":  "https://github.com/acme/api",
	"docs": "https://github.com/acme/docs",
	"web":  "git@github.com:other/web.git",
}

const movedBranch = "ao/work"

type workspaceStore struct {
	moveStore
	repos []domain.WorkspaceRepoRecord
}

func (w workspaceStore) ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error) {
	return w.repos, nil
}

func (w workspaceStore) ListProjects(context.Context) ([]domain.ProjectRecord, error) {
	return slices.Collect(maps.Values(w.projects)), nil
}

type computer struct {
	t       *testing.T
	root    string
	st      *fakeStore
	fc      *fakeCommander
	svc     *Service
	ws      *gitworktree.Workspace
	repos   []domain.WorkspaceRepoRecord
	session domain.SessionID
}

func isolateMoveGit(t *testing.T) {
	t.Helper()
	config := filepath.Join(t.TempDir(), "gitconfig")
	if err := os.WriteFile(config, []byte("[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", config)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
}

func moveGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func moveWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func moveRead(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func newOrigins(t *testing.T) string {
	t.Helper()
	isolateMoveGit(t)
	origins := t.TempDir()
	for name := range movedRepos {
		moveGit(t, origins, "init", "-q", "--bare", "-b", "main", name+".git")
		seed := filepath.Join(t.TempDir(), name)
		moveGit(t, origins, "clone", "-q", name+".git", seed)
		moveWrite(t, filepath.Join(seed, "README.md"), name+"\n")
		moveGit(t, seed, "add", "-A")
		moveGit(t, seed, "commit", "-q", "-m", "seed")
		moveGit(t, seed, "push", "-q", "origin", "HEAD:main")
	}
	return origins
}

func newComputer(t *testing.T, origins string) *computer {
	t.Helper()
	c := &computer{t: t, root: t.TempDir(), st: newFakeStore(), fc: &fakeCommander{}}
	moveGit(t, c.root, "init", "-q", "-b", "main")
	moveWrite(t, filepath.Join(c.root, ".gitignore"), "/api/\n/docs/\n/web/\n/notes/\n")
	moveGit(t, c.root, "add", "-A")
	moveGit(t, c.root, "commit", "-q", "-m", "root")
	for _, name := range slices.Sorted(maps.Keys(movedRepos)) {
		moveGit(t, c.root, "clone", "-q", filepath.Join(origins, name+".git"), name)
		c.repos = append(c.repos, domain.WorkspaceRepoRecord{ProjectID: "ws", Name: name, RelativePath: name, RepoOriginURL: movedRepos[name], GitStatus: domain.GitStatusReady})
	}
	c.repos = append(c.repos, domain.WorkspaceRepoRecord{ProjectID: "ws", Name: "notes", RelativePath: "notes", GitStatus: domain.GitStatusNeedsInit})
	c.st.projects["ws"] = domain.ProjectRecord{ID: "ws", Path: c.root, Kind: domain.ProjectKindWorkspace}
	ws, err := gitworktree.New(gitworktree.Options{ManagedRoot: t.TempDir(), RepoResolver: gitworktree.StaticRepoResolver{"ws": c.root}})
	if err != nil {
		t.Fatal(err)
	}
	c.ws = ws
	c.fc.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord { return c.start("ws-9", cfg.Branch, cfg.MovedHere) }
	c.svc = NewWithDeps(Deps{Manager: c.fc, Store: workspaceStore{moveStore{fakeStore: c.st}, c.repos}})
	return c
}

func (c *computer) start(id domain.SessionID, branch string, reuse bool) domain.SessionRecord {
	c.t.Helper()
	cfg := ports.WorkspaceProjectConfig{ProjectID: "ws", SessionID: id, Kind: domain.KindWorker, Branch: branch, ReuseBranch: reuse, RootRepoPath: c.root}
	for _, repo := range c.repos {
		if repo.GitStatus == domain.GitStatusReady {
			cfg.Repos = append(cfg.Repos, ports.WorkspaceProjectRepoConfig{Name: repo.Name, RelativePath: repo.RelativePath, RepoPath: filepath.Join(c.root, repo.RelativePath)})
		}
	}
	info, err := c.ws.CreateWorkspaceProject(context.Background(), cfg)
	if err != nil {
		c.t.Fatalf("create the session's worktrees: %v", err)
	}
	for _, wt := range info.Worktrees {
		c.st.worktrees[id] = append(c.st.worktrees[id], domain.SessionWorktreeRecord{SessionID: id, RepoName: wt.RepoName, Branch: wt.Branch, BaseSHA: wt.BaseSHA, WorktreePath: wt.Path, RepoPath: wt.RepoPath})
	}
	c.session = id
	rec := domain.SessionRecord{
		ID: id, ProjectID: "ws", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Activity: domain.Activity{State: domain.ActivityExited},
		Metadata: domain.SessionMetadata{WorkspacePath: info.Root.Path, Branch: info.Root.Branch},
	}
	c.st.sessions[id] = rec
	return rec
}

func (c *computer) dir(repo string) string {
	return filepath.Join(c.st.sessions[c.session].Metadata.WorkspacePath, repo)
}

func (c *computer) export() (MoveExport, error) {
	return c.svc.ExportMove(context.Background(), c.session, MoveExportInput{MoveID: "m-1", SourceLabel: "Mac", Repositories: true})
}

func (c *computer) complete() {
	c.t.Helper()
	if _, err := c.svc.CompleteMove(context.Background(), c.session, MoveCompleteInput{Destination: domain.SessionMove{MoveID: "m-1", OrgID: "o", SessionID: "cloud-1"}}); err != nil {
		c.t.Fatal(err)
	}
}

func moveRefusal(t *testing.T, err error) *apierr.Error {
	t.Helper()
	var refusal *apierr.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a refusal", err)
	}
	return refusal
}

func originBranch(t *testing.T, origins, repo, branch string) string {
	t.Helper()
	out, _ := exec.Command("git", "-C", filepath.Join(origins, repo+".git"), "rev-parse", "-q", "--verify", "refs/heads/"+branch).Output()
	return strings.TrimSpace(string(out))
}

func (c *computer) makeMovedWork() {
	c.t.Helper()
	moveWrite(c.t, filepath.Join(c.dir("api"), "api.txt"), "committed\n")
	moveGit(c.t, c.dir("api"), "add", "-A")
	moveGit(c.t, c.dir("api"), "commit", "-q", "-m", "api work")
	moveWrite(c.t, filepath.Join(c.dir("web"), "README.md"), "edited\n")
	moveWrite(c.t, filepath.Join(c.dir("web"), "new.txt"), "untracked\n")
}

func commitMoved(c *computer, repo string) {
	c.t.Helper()
	moveWrite(c.t, filepath.Join(c.dir(repo), "left.txt"), "not pushed\n")
	moveGit(c.t, c.dir(repo), "add", "-A")
	moveGit(c.t, c.dir(repo), "commit", "-q", "-m", "not pushed")
}

func (c *computer) pushTopic(repo, branch string) {
	c.t.Helper()
	moveGit(c.t, c.dir(repo), "switch", "-q", "-c", branch)
	commitMoved(c, repo)
	moveGit(c.t, c.dir(repo), "push", "-q", "origin", branch)
}

func moveOnDefaultOfDocs(c *computer, origins string) {
	c.t.Helper()
	docs := filepath.Join(origins, "docs.git")
	moveGit(c.t, docs, "branch", "develop", "main")
	moveGit(c.t, docs, "symbolic-ref", "HEAD", "refs/heads/develop")
	moveGit(c.t, c.dir("web"), "stash", "-q", "-u")
	c.pushTopic("api", "develop")
}

func (c *computer) dropRepo(name string) {
	c.repos = slices.DeleteFunc(slices.Clone(c.repos), func(repo domain.WorkspaceRepoRecord) bool { return repo.Name == name })
	c.svc = NewWithDeps(Deps{Manager: c.fc, Store: workspaceStore{moveStore{fakeStore: c.st}, c.repos}})
}

func TestMoveCarriesEveryRepositoryBothWays(t *testing.T) {
	origins := newOrigins(t)
	from, to := newComputer(t, origins), newComputer(t, origins)
	from.start("ws-1", movedBranch, false)
	from.makeMovedWork()

	preview, err := from.svc.PreviewMove(context.Background(), "ws-1", true)
	if err != nil {
		t.Fatal(err)
	}
	changed := map[string]bool{}
	for _, repo := range preview.Repositories {
		changed[repo.Directory] = repo.Changed
	}
	if preview.Branch != movedBranch || !maps.Equal(changed, map[string]bool{"api": true, "docs": false, "web": true}) {
		t.Fatalf("preview branch %q, changed %v", preview.Branch, changed)
	}

	out, err := from.export()
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Manifest.Repositories) != 3 || out.Manifest.Branch != movedBranch || out.Changes != 2 {
		t.Fatalf("manifest %+v, %d changes", out.Manifest, out.Changes)
	}
	for _, repo := range out.Manifest.Repositories {
		want := repo.Tip
		if repo.Directory == "docs" {
			want = ""
		}
		if got := originBranch(t, origins, repo.Directory, movedBranch); got != want || repo.WIP != (repo.Directory == "web") {
			t.Fatalf("%s: origin has %q, want %q; %+v", repo.Directory, got, want, repo)
		}
	}
	from.complete()
	for _, name := range []string{"", "api", "docs", "web"} {
		if out, err := exec.Command("git", "-C", from.dir(name), "symbolic-ref", "-q", "HEAD").Output(); err == nil {
			t.Fatalf("%q still has %s checked out", name, out)
		}
	}

	out.Manifest.SourceSessionID, out.Manifest.SourceLabel = "cloud-1", "Orchestrator Cloud"
	if _, err := to.svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "ws", MoveID: "m-2", Manifest: out.Manifest, HandoffNote: "NOTE"}); err != nil {
		t.Fatal(err)
	}
	for _, repo := range out.Manifest.Repositories {
		if got := moveGit(t, to.dir(repo.Directory), "rev-parse", "HEAD"); got != repo.Tip {
			t.Fatalf("%s is at %s, want %s", repo.Directory, got, repo.Tip)
		}
		if got := moveGit(t, to.dir(repo.Directory), "branch", "--show-current"); got != movedBranch {
			t.Fatalf("%s is on %q", repo.Directory, got)
		}
		if !strings.Contains(to.fc.spawnedCfg.Prompt, "folder "+repo.Directory) || !strings.Contains(to.fc.spawnedCfg.Prompt, repo.Tip) {
			t.Fatalf("the prompt does not name %s:\n%s", repo.Directory, to.fc.spawnedCfg.Prompt)
		}
	}
	if got := moveRead(t, filepath.Join(to.dir("web"), "README.md")) + moveRead(t, filepath.Join(to.dir("web"), "new.txt")) + moveRead(t, filepath.Join(to.dir("api"), "api.txt")); got != "edited\nuntracked\ncommitted\n" {
		t.Fatalf("files = %q", got)
	}

	moveWrite(t, filepath.Join(to.dir("docs"), "docs.txt"), "written there\n")
	moveWrite(t, filepath.Join(to.dir("web"), "new.txt"), "changed there\n")
	back, err := to.export()
	if err != nil {
		t.Fatal(err)
	}
	from.st.sessions["ws-1"] = domain.SessionRecord{ID: "ws-1", ProjectID: "ws", IsTerminated: true}
	if _, err := from.svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "ws", MoveID: "m-3", Manifest: back.Manifest, HandoffNote: "NOTE"}); err != nil {
		t.Fatal(err)
	}
	if got := moveRead(t, filepath.Join(from.dir("docs"), "docs.txt")) + moveRead(t, filepath.Join(from.dir("web"), "new.txt")); got != "written there\nchanged there\n" {
		t.Fatalf("files after moving back = %q", got)
	}
}

func TestMoveOfSeveralRepositoriesIsAllOrNothing(t *testing.T) {
	for name, tc := range map[string]struct {
		breakIt func(c *computer, origins string)
		code    string
		names   string
	}{
		"no access": {func(c *computer, origins string) {
			moveGit(c.t, filepath.Join(c.root, "docs"), "remote", "set-url", "origin", filepath.Join(origins, "gone.git"))
		}, "MOVE_ORIGIN_UNREACHABLE", "acme/docs"},
		"uncommitted work on the default branch": {func(c *computer, _ string) {
			moveGit(c.t, filepath.Join(c.root, "web"), "switch", "-q", "--detach")
			moveGit(c.t, c.dir("web"), "switch", "-q", "main")
		}, "MOVE_DEFAULT_BRANCH", "other/web"},
		"uncommitted work on origin's new default branch": {func(c *computer, origins string) {
			web := filepath.Join(origins, "web.git")
			moveGit(c.t, web, "branch", movedBranch, "main")
			moveGit(c.t, web, "symbolic-ref", "HEAD", "refs/heads/"+movedBranch)
		}, "MOVE_DEFAULT_BRANCH", "other/web"},
		"uncommitted work on no branch": {func(c *computer, _ string) {
			moveGit(c.t, c.dir("web"), "switch", "-q", "--detach")
		}, "MOVE_DETACHED_HEAD", "other/web"},
		"work on two branches": {func(c *computer, _ string) {
			moveGit(c.t, c.dir("web"), "switch", "-q", "-c", "elsewhere")
		}, "MOVE_BRANCHES_DIFFER", "other/web is on elsewhere"},
		"commits left on the session's branch, on another branch": {func(c *computer, _ string) {
			commitMoved(c, "docs")
			moveGit(c.t, filepath.Join(c.root, "docs"), "switch", "-q", "--detach")
			moveGit(c.t, c.dir("docs"), "switch", "-q", "main")
		}, "MOVE_WRONG_BRANCH", "acme/docs: The branch ao/work"},
		"commits left on the session's branch, detached": {func(c *computer, _ string) {
			commitMoved(c, "docs")
			moveGit(c.t, c.dir("docs"), "switch", "-q", "--detach", "origin/main")
		}, "MOVE_WRONG_BRANCH", "acme/docs: The branch ao/work"},
		"commits left on the main repository's session branch": {func(c *computer, _ string) {
			moveGit(c.t, c.dir("api"), "switch", "-q", "--detach", "origin/main")
		}, "MOVE_WRONG_BRANCH", "acme/api: The branch ao/work"},
		"commits left in a repository the project no longer has": {func(c *computer, _ string) {
			commitMoved(c, "web")
			moveGit(c.t, c.dir("web"), "switch", "-q", "--detach", "origin/main")
			c.dropRepo("web")
		}, "MOVE_REPOSITORY_REMOVED", "web has work"},
		"commits left on the workspace folder's session branch": {func(c *computer, _ string) {
			base := moveGit(c.t, c.dir(""), "rev-parse", "HEAD")
			commitMoved(c, "")
			moveGit(c.t, c.dir(""), "switch", "-q", "--detach", base)
		}, "MOVE_WORKSPACE_ROOT_CHANGES", "committed files"},
		"pushed on two pull request branches": {func(c *computer, _ string) {
			c.pushTopic("api", "fix/api")
			moveGit(c.t, c.dir("web"), "stash", "-q", "-u")
			c.pushTopic("web", "fix/web")
		}, "MOVE_BRANCHES_DIFFER", "acme/api is on fix/api and other/web is on fix/web"},
		"pushed on a pull request branch, work elsewhere": {func(c *computer, _ string) {
			c.pushTopic("api", "fix/api")
		}, "MOVE_BRANCHES_DIFFER", "acme/api is on fix/api and other/web is on ao/work"},
		"origin's branch is not in an unchanged repository's checkout": {func(c *computer, _ string) {
			commitMoved(c, "docs")
			moveGit(c.t, c.dir("docs"), "push", "-q", "origin", movedBranch)
			moveGit(c.t, c.dir("docs"), "switch", "-q", "--detach", "origin/main")
		}, "MOVE_REMOTE_AHEAD", "acme/docs"},
		"commits left on the branch another repository moves on": {func(c *computer, _ string) {
			moveGit(c.t, c.dir("web"), "switch", "-q", "-c", "fix/login")
			commitMoved(c, "web")
			moveGit(c.t, c.dir("web"), "switch", "-q", movedBranch)
			c.pushTopic("api", "fix/login")
		}, "MOVE_WRONG_BRANCH", "other/web: The branch fix/login"},
		"another repository moves on this one's default branch": {func(c *computer, origins string) {
			moveOnDefaultOfDocs(c, origins)
		}, "MOVE_DEFAULT_BRANCH", "acme/docs: "},
		"another repository moves on the default branch of one not checked out": {func(c *computer, origins string) {
			moveOnDefaultOfDocs(c, origins)
			c.st.worktrees[c.session] = slices.DeleteFunc(c.st.worktrees[c.session], func(row domain.SessionWorktreeRecord) bool { return row.RepoName == "docs" })
		}, "MOVE_DEFAULT_BRANCH", "acme/docs: "},
		"origin has other commits": {func(c *computer, origins string) {
			web := filepath.Join(origins, "web.git")
			other := moveGit(c.t, web, "commit-tree", "-m", "theirs", "main^{tree}")
			moveGit(c.t, web, "update-ref", "refs/heads/"+movedBranch, other)
		}, "MOVE_REMOTE_AHEAD", "other/web"},
		"files beside the repositories": {func(c *computer, _ string) {
			moveWrite(c.t, filepath.Join(c.dir(""), "plan.md"), "plan\n")
		}, "MOVE_WORKSPACE_ROOT_CHANGES", "plan.md"},
		"work in a repository the project no longer has": {func(c *computer, _ string) {
			c.dropRepo("web")
		}, "MOVE_REPOSITORY_REMOVED", "web has work"},
	} {
		t.Run(name, func(t *testing.T) {
			origins := newOrigins(t)
			c := newComputer(t, origins)
			c.start("ws-1", movedBranch, false)
			c.makeMovedWork()
			tc.breakIt(c, origins)
			head := moveGit(t, c.dir("web"), "rev-parse", "HEAD")
			_, previewErr := c.svc.PreviewMove(context.Background(), "ws-1", true)
			_, exportErr := c.export()
			for _, err := range []error{previewErr, exportErr} {
				if got := moveRefusal(t, err); got.Code != tc.code || !strings.Contains(got.Message, tc.names) {
					t.Fatalf("refusal %s %q, want %s naming %q", got.Code, got.Message, tc.code, tc.names)
				}
			}
			if got := originBranch(t, origins, "api", movedBranch); got != "" {
				t.Fatalf("api was pushed at %s", got)
			}
			if got := moveGit(t, c.dir("web"), "rev-parse", "HEAD"); got != head || c.st.sessions["ws-1"].MoveStarted != "" {
				t.Fatalf("web moved to %s, move started %q", got, c.st.sessions["ws-1"].MoveStarted)
			}
		})
	}
}

func TestMoveRetriesAfterAPushFailedHalfWay(t *testing.T) {
	origins := newOrigins(t)
	c := newComputer(t, origins)
	c.start("ws-1", movedBranch, false)
	c.makeMovedWork()
	moveWrite(t, filepath.Join(c.dir("api"), "dirty.txt"), "uncommitted\n")
	hook := filepath.Join(origins, "web.git", "hooks", "pre-receive")
	if err := os.WriteFile(hook, []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	_, err := c.export()
	if got := moveRefusal(t, err); got.Code != "MOVE_PUSH_REJECTED" || !strings.HasPrefix(got.Message, "other/web: ") {
		t.Fatalf("refusal %s %q", got.Code, got.Message)
	}
	apiTip := originBranch(t, origins, "api", movedBranch)
	if apiTip == "" || moveRead(t, filepath.Join(c.dir("web"), "new.txt")) != "untracked\n" {
		t.Fatalf("api at %q on origin; want it pushed and web's files kept", apiTip)
	}
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	out, err := c.export()
	if err != nil {
		t.Fatal(err)
	}
	for _, repo := range out.Manifest.Repositories {
		if repo.Directory == "api" && (repo.Tip != apiTip || !repo.WIP) {
			t.Fatalf("api = %+v, want the commit pushed before, %s", repo, apiTip)
		}
		if repo.Directory == "web" && originBranch(t, origins, "web", movedBranch) != repo.Tip {
			t.Fatalf("web = %+v is not on origin", repo)
		}
	}
}

func TestMoveOfSeveralRepositoriesRefusesAnOlderApp(t *testing.T) {
	origins := newOrigins(t)
	c := newComputer(t, origins)
	c.start("ws-1", movedBranch, false)
	c.makeMovedWork()
	_, previewErr := c.svc.PreviewMove(context.Background(), "ws-1", false)
	_, exportErr := c.svc.ExportMove(context.Background(), "ws-1", MoveExportInput{MoveID: "m-1"})
	for _, err := range []error{previewErr, exportErr} {
		if got := moveRefusal(t, err); got.Code != "MOVE_UNSUPPORTED_PROJECT" {
			t.Fatalf("refusal %s", got.Code)
		}
	}
	if got := originBranch(t, origins, "api", movedBranch); got != "" {
		t.Fatalf("api was pushed at %s", got)
	}
}

func TestImportMoveOfSeveralRepositoriesIsAllOrNothing(t *testing.T) {
	origins := newOrigins(t)
	from, to := newComputer(t, origins), newComputer(t, origins)
	from.start("ws-1", movedBranch, false)
	from.makeMovedWork()
	out, err := from.export()
	if err != nil {
		t.Fatal(err)
	}
	var keys []string
	for _, repo := range out.Manifest.Repositories {
		keys = append(keys, repo.RepoKey)
	}
	slices.Reverse(keys)
	targets, err := to.svc.MoveTargets(context.Background(), keys, movedBranch)
	if err != nil || len(targets) != 1 || targets[0].Refusal != nil {
		t.Fatalf("targets = %+v, %v; want the workspace", targets, err)
	}
	if targets, err := to.svc.MoveTargets(context.Background(), keys[:2], movedBranch); err != nil || len(targets) != 0 {
		t.Fatalf("targets of two repositories = %+v, %v; want none", targets, err)
	}

	web := filepath.Join(to.root, "web")
	moveGit(t, web, "branch", movedBranch, moveGit(t, web, "commit-tree", "-m", "local", "HEAD^{tree}"))
	targets, err = to.svc.MoveTargets(context.Background(), keys, movedBranch)
	if err != nil || len(targets) != 1 || targets[0].Refusal == nil || !strings.HasPrefix(targets[0].Refusal.Message, "other/web: ") {
		t.Fatalf("targets = %+v, %v; want web's refusal", targets, err)
	}
	_, err = to.svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "ws", MoveID: "m-2", Manifest: out.Manifest})
	if got := moveRefusal(t, err); got.Code != "MOVE_BRANCH_DIVERGED" || !strings.HasPrefix(got.Message, "other/web: ") {
		t.Fatalf("refusal %s %q", got.Code, got.Message)
	}
	if err := sessionmove.CheckPlaceBranch(context.Background(), filepath.Join(to.root, "api"), movedBranch, out.Manifest.Repositories[0].Tip); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "-C", filepath.Join(to.root, "api"), "rev-parse", "-q", "--verify", "refs/heads/"+movedBranch).Output(); err == nil {
		t.Fatalf("api's branch was placed at %s", out)
	}
	neverCheckedOut := out.Manifest
	neverCheckedOut.Repositories = slices.Clone(out.Manifest.Repositories)
	for i, repo := range neverCheckedOut.Repositories {
		if strings.HasSuffix(repo.RepoKey, "/web") {
			neverCheckedOut.Repositories[i].Tip = ""
		}
	}
	_, err = to.svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "ws", MoveID: "m-3", Manifest: neverCheckedOut})
	if got := moveRefusal(t, err); got.Code != "MOVE_BRANCH_DIVERGED" || !strings.HasPrefix(got.Message, "other/web: ") {
		t.Fatalf("a repository without a tip, on another local branch: refusal %s %q", got.Code, got.Message)
	}
	if to.fc.spawnCalls != 0 {
		t.Fatal("the session was started")
	}

	webOrigin := filepath.Join(origins, "web.git")
	trunk := moveGit(t, webOrigin, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit-tree", "-m", "trunk", "HEAD^{tree}")
	moveGit(t, webOrigin, "branch", "trunk", trunk)
	moveGit(t, webOrigin, "symbolic-ref", "HEAD", "refs/heads/trunk")
	if branch, tip, err := sessionmove.OriginDefaultTip(context.Background(), web); err != nil || branch != "trunk" || tip != trunk {
		t.Fatalf("after origin changed its default branch: %s at %s, %v; want trunk at %s", branch, tip, err, trunk)
	}
	moveGit(t, web, "remote", "set-head", "origin", "trunk")
	moveGit(t, webOrigin, "update-ref", "-d", "refs/heads/trunk")
	if branch, tip, err := sessionmove.OriginDefaultTip(context.Background(), web); !errors.Is(err, sessionmove.ErrNoCommits) {
		t.Fatalf("after origin deleted its default branch: %s at %s, %v; want ErrNoCommits", branch, tip, err)
	}
}

func TestMoveContinuesOnThePushedBranch(t *testing.T) {
	const topic = "fix/login"
	for name, prepare := range map[string]func(c *computer){
		"one repository on it": func(c *computer) {
			c.pushTopic("api", topic)
			moveGit(t, c.dir("docs"), "switch", "-q", "-c", "unused")
		},
		"two repositories on it": func(c *computer) {
			c.pushTopic("api", topic)
			c.pushTopic("web", topic)
		},
		"the session's branch pushed before": func(c *computer) {
			commitMoved(c, "api")
			moveGit(t, c.dir("api"), "push", "-q", "origin", movedBranch)
			moveGit(t, c.dir("api"), "switch", "-q", "--detach", "origin/main")
			c.pushTopic("api", topic)
		},
		"uncommitted work on it": func(c *computer) {
			moveGit(t, c.dir("api"), "switch", "-q", "-c", topic)
			moveWrite(t, filepath.Join(c.dir("api"), "new.txt"), "uncommitted\n")
		},
	} {
		t.Run(name, func(t *testing.T) {
			origins := newOrigins(t)
			from, to := newComputer(t, origins), newComputer(t, origins)
			from.start("ws-1", movedBranch, false)
			prepare(from)
			var out MoveExport
			for range 2 {
				var err error
				if out, err = from.export(); err != nil {
					t.Fatal(err)
				}
				if tip := originBranch(t, origins, "api", topic); out.Manifest.Branch != topic || out.Manifest.Repositories[0].Tip != tip {
					t.Fatalf("branch %q, api at %s; want %s at %s", out.Manifest.Branch, out.Manifest.Repositories[0].Tip, topic, tip)
				}
			}
			if _, err := to.svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "ws", MoveID: "m-2", Manifest: out.Manifest}); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestMoveRefusesASessionOlderThanItsWorkspace(t *testing.T) {
	c := newComputer(t, newOrigins(t))
	rec := c.start("ws-1", movedBranch, false)
	rec.WorkspaceLayout = domain.SessionWorkspaceLayoutSingle
	c.st.sessions["ws-1"], c.st.worktrees["ws-1"] = rec, nil
	if _, err := c.export(); moveRefusal(t, err).Code != "MOVE_UNSUPPORTED_PROJECT" {
		t.Fatalf("refusal %v", err)
	}
}

func TestMoveOfOneRepositoryLeavesNoCommitsOnTheSessionBranch(t *testing.T) {
	for name, tc := range map[string]struct {
		leave   func(wt, origin string)
		refused bool
	}{
		"never pushed":              {func(wt, _ string) { moveGit(t, wt, "switch", "-q", "-c", "elsewhere", "origin/main") }, true},
		"on the new branch as well": {func(wt, _ string) { moveGit(t, wt, "switch", "-q", "-c", "elsewhere") }, false},
		"pushed, merged and deleted on origin": {func(wt, origin string) {
			moveGit(t, wt, "push", "-q", "origin", movedBranch)
			moveGit(t, origin, "branch", "-q", "-D", movedBranch)
			moveGit(t, wt, "switch", "-q", "-c", "elsewhere", "origin/main")
		}, false},
		"squash-merged, deleted on origin and pruned": {func(wt, origin string) {
			moveGit(t, wt, "push", "-q", "origin", movedBranch)
			squashed := moveGit(t, wt, "commit-tree", "-p", "origin/main", "-m", "squashed", movedBranch+"^{tree}")
			moveGit(t, wt, "push", "-q", "origin", squashed+":refs/heads/main")
			moveGit(t, origin, "branch", "-q", "-D", movedBranch)
			moveGit(t, wt, "config", "fetch.prune", "true")
			moveGit(t, wt, "fetch", "-q", "origin")
			moveGit(t, wt, "switch", "-q", "-c", "elsewhere", "origin/main")
		}, false},
	} {
		t.Run(name, func(t *testing.T) {
			origin := filepath.Join(newOrigins(t), "api.git")
			wt := filepath.Join(t.TempDir(), "wt")
			moveGit(t, filepath.Dir(wt), "clone", "-q", origin, wt)
			moveGit(t, wt, "switch", "-q", "-c", movedBranch)
			moveWrite(t, filepath.Join(wt, "work.txt"), "work\n")
			moveGit(t, wt, "add", "-A")
			moveGit(t, wt, "commit", "-q", "-m", "work")
			tc.leave(wt, origin)
			st := newFakeStore()
			st.projects["one"] = domain.ProjectRecord{ID: "one", RepoOriginURL: movedRepos["api"]}
			st.sessions["one-1"] = domain.SessionRecord{
				ID: "one-1", ProjectID: "one", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
				Activity: domain.Activity{State: domain.ActivityExited}, Metadata: domain.SessionMetadata{WorkspacePath: wt, Branch: movedBranch},
			}
			svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: moveStore{fakeStore: st}})
			_, previewErr := svc.PreviewMove(context.Background(), "one-1", false)
			_, exportErr := svc.ExportMove(context.Background(), "one-1", MoveExportInput{MoveID: "m-1"})
			for _, err := range []error{previewErr, exportErr} {
				if !tc.refused {
					if err != nil {
						t.Fatal(err)
					}
				} else if got := moveRefusal(t, err); got.Code != "MOVE_WRONG_BRANCH" || got.Details["branch"] != movedBranch {
					t.Fatalf("refusal %s %v", got.Code, got.Details)
				}
			}
		})
	}
}

func TestMoveEndsWhenOriginGoesQuiet(t *testing.T) {
	stall, settle := gitrun.StallLimit, gitrun.SettleLimit
	gitrun.StallLimit, gitrun.SettleLimit = time.Second, time.Second
	t.Cleanup(func() { gitrun.StallLimit, gitrun.SettleLimit = stall, settle })
	// quietPush takes the push and never finishes it.
	quietPush := func(t *testing.T, origin string) func() {
		hook := filepath.Join(origin, "hooks", "pre-receive")
		if err := os.WriteFile(hook, []byte("#!/bin/sh\nexec sleep 60\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		return func() { _ = os.Remove(hook) }
	}
	// quietFetch takes the request and never answers it.
	quietFetch := func(t *testing.T, repo string) func() {
		release := make(chan struct{})
		origin := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
			case <-release:
			}
		}))
		t.Cleanup(func() { close(release); origin.CloseClientConnections(); origin.Close() })
		working := moveGit(t, repo, "remote", "get-url", "origin")
		moveGit(t, repo, "remote", "set-url", "origin", origin.URL+"/quiet.git")
		return func() { moveGit(t, repo, "remote", "set-url", "origin", working) }
	}
	type move struct {
		svc     *Service
		fc      *fakeCommander
		run     func() error
		restore func()
		// repositories are those shown, the quiet one last and still in phase.
		repositories []string
		phase        gitrun.Phase
	}
	for name, prepare := range map[string]func(t *testing.T) move{
		"to Cloud": func(t *testing.T) move {
			origin := filepath.Join(newOrigins(t), "api.git")
			wt := filepath.Join(t.TempDir(), "wt")
			moveGit(t, filepath.Dir(wt), "clone", "-q", origin, wt)
			moveGit(t, wt, "switch", "-q", "-c", movedBranch)
			moveWrite(t, filepath.Join(wt, "work.txt"), "work\n")
			st, fc := newFakeStore(), &fakeCommander{}
			st.projects["one"] = domain.ProjectRecord{ID: "one", RepoOriginURL: movedRepos["api"]}
			st.sessions["one-1"] = domain.SessionRecord{
				ID: "one-1", ProjectID: "one", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
				Activity: domain.Activity{State: domain.ActivityExited}, Metadata: domain.SessionMetadata{WorkspacePath: wt, Branch: movedBranch},
			}
			svc := NewWithDeps(Deps{Manager: fc, Store: moveStore{fakeStore: st}})
			return move{svc: svc, fc: fc, restore: quietPush(t, origin), repositories: []string{"acme/api"}, phase: gitrun.PhaseWritingObjects, run: func() error {
				_, err := svc.ExportMove(context.Background(), "one-1", MoveExportInput{MoveID: "m-1"})
				return err
			}}
		},
		"to Cloud, several repositories": func(t *testing.T) move {
			origins := newOrigins(t)
			c := newComputer(t, origins)
			c.start("ws-1", movedBranch, false)
			c.makeMovedWork()
			return move{svc: c.svc, fc: c.fc, restore: quietPush(t, filepath.Join(origins, "web.git")), repositories: []string{"acme/api", "other/web"}, phase: gitrun.PhaseWritingObjects, run: func() error {
				_, err := c.export()
				return err
			}}
		},
		"from Cloud": func(t *testing.T) move {
			repo, tip := pushedBranch(t)
			st, fc := newFakeStore(), &fakeCommander{}
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: repo, RepoOriginURL: "https://github.com/acme/app"}
			svc := NewWithDeps(Deps{Manager: fc, Store: moveStore{fakeStore: st}})
			return move{svc: svc, fc: fc, restore: quietFetch(t, repo), repositories: []string{"acme/app"}, run: func() error {
				_, err := svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "mer", MoveID: "m-1", Manifest: importManifest(tip), HandoffNote: "NOTE"})
				return err
			}}
		},
		"from Cloud, several repositories": func(t *testing.T) move {
			origins := newOrigins(t)
			from, to := newComputer(t, origins), newComputer(t, origins)
			from.start("ws-1", movedBranch, false)
			from.makeMovedWork()
			out, err := from.export()
			if err != nil {
				t.Fatal(err)
			}
			return move{svc: to.svc, fc: to.fc, restore: quietFetch(t, filepath.Join(to.root, "web")), repositories: []string{"acme/api", "acme/docs", "other/web"}, run: func() error {
				_, err := to.svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "ws", MoveID: "m-1", Manifest: out.Manifest})
				return err
			}}
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := prepare(t)
			quiet := len(m.repositories) - 1
			waiting := func(progress []MoveRepositoryProgress) bool {
				if len(progress) != len(m.repositories) {
					return false
				}
				for i, repo := range progress {
					if repo.Repository != m.repositories[i] || repo.Done != (i != quiet) {
						return false
					}
				}
				return progress[quiet].Phase == m.phase
			}
			done := make(chan error, 1)
			go func() { done <- m.run() }()
			shown, limit := false, time.After(30*time.Second)
			for ended := false; !ended; {
				select {
				case err := <-done:
					ended = true
					if got := moveRefusal(t, err); got.Code != "MOVE_ORIGIN_STALLED" || (quiet > 0 && !strings.HasPrefix(got.Message, m.repositories[quiet]+": ")) {
						t.Fatalf("refusal %s %q", got.Code, got.Message)
					}
				case <-limit:
					t.Fatal("the move is still waiting")
				case <-time.After(5 * time.Millisecond):
					shown = shown || waiting(m.svc.MoveProgress("m-1"))
				}
			}
			if !shown {
				t.Fatalf("the progress never showed %s as the one it waits for", m.repositories[quiet])
			}
			if m.fc.spawnCalls != 0 || m.svc.MoveProgress("m-1") != nil {
				t.Fatalf("after the refusal: %d sessions started, progress %+v", m.fc.spawnCalls, m.svc.MoveProgress("m-1"))
			}
			m.restore()
			if err := m.run(); err != nil {
				t.Fatalf("tried again: %v", err)
			}
		})
	}
}

type moveCloner func(ctx context.Context, in projectsvc.CloneInput, onProgress func(int, projectsvc.CloneProgress)) (projectsvc.Project, error)

func (f moveCloner) CloneForMove(ctx context.Context, in projectsvc.CloneInput, onProgress func(int, projectsvc.CloneProgress)) (projectsvc.Project, error) {
	return f(ctx, in, onProgress)
}

func TestCloneForMoveOutlivesItsRequest(t *testing.T) {
	prev := moveCloneAnswer
	moveCloneAnswer = 20 * time.Millisecond
	t.Cleanup(func() { moveCloneAnswer = prev })
	percent := 40
	calls, finish := make(chan context.Context, 8), make(chan error)
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: moveStore{fakeStore: newFakeStore()}})
	svc.SetMoveCloner(moveCloner(func(ctx context.Context, _ projectsvc.CloneInput, onProgress func(int, projectsvc.CloneProgress)) (projectsvc.Project, error) {
		onProgress(1, projectsvc.CloneProgress{Phase: projectsvc.ClonePhaseReceivingObjects, Attempt: 1, Percent: &percent})
		onProgress(0, projectsvc.CloneProgress{Done: true})
		calls <- ctx
		if err := <-finish; err != nil {
			return projectsvc.Project{}, err
		}
		return projectsvc.Project{ID: "shop"}, nil
	}))
	in := projectsvc.CloneInput{RemoteURL: "https://github.com/acme/api", WorkspaceRemoteURLs: []string{"https://github.com/acme/web"}, DestinationParent: "/work"}
	ask := func(ctx context.Context, moveID string) (projectsvc.Project, bool, error) {
		return svc.CloneForMove(ctx, moveID, in)
	}

	dropped, drop := context.WithCancel(t.Context())
	drop()
	if _, _, err := ask(dropped, "m-1"); !errors.Is(err, context.Canceled) {
		t.Fatalf("a dropped request = %v", err)
	}
	cloning := <-calls
	if _, ended, err := ask(t.Context(), "m-2"); ended || err != nil {
		t.Fatalf("while it clones: ended %v, %v", ended, err)
	}
	want := []MoveRepositoryProgress{{Repository: "acme/api", Done: true}, {Repository: "acme/web", Phase: gitrun.PhaseReceivingObjects, Percent: &percent, Attempt: 1}}
	for _, moveID := range []string{"m-1", "m-2"} {
		if got := svc.MoveProgress(moveID); !slices.Equal(got, want) {
			t.Fatalf("progress of %s = %+v, want %+v", moveID, got, want)
		}
	}
	if cloning.Err() != nil || len(calls) != 0 {
		t.Fatalf("the dropped request ended the clone (%v) or a second one started (%d)", cloning.Err(), len(calls))
	}

	moveCloneAnswer = time.Minute
	go func() { finish <- apierr.Unavailable("GIT_CLONE_STALLED", "quiet") }()
	if _, ended, err := ask(t.Context(), "m-2"); !ended || moveRefusal(t, err).Code != "GIT_CLONE_STALLED" {
		t.Fatalf("a failed clone: ended %v, %v", ended, err)
	}
	if got := svc.MoveProgress("m-1"); got != nil {
		t.Fatalf("progress after the clone ended = %+v", got)
	}
	go func() { finish <- nil }()
	if project, ended, err := ask(t.Context(), "m-2"); !ended || err != nil || project.ID != "shop" {
		t.Fatalf("tried again = %q, ended %v, %v", project.ID, ended, err)
	}

	moveCloneAnswer = 20 * time.Millisecond
	if _, ended, err := ask(t.Context(), "m-2"); ended || err != nil {
		t.Fatalf("while it clones: ended %v, %v", ended, err)
	}
	finish <- apierr.Unavailable("GIT_CLONE_STALLED", "quiet")
	for svc.MoveProgress("m-2") != nil {
		time.Sleep(time.Millisecond)
	}
	if _, ended, err := ask(t.Context(), "m-2"); !ended || moveRefusal(t, err).Code != "GIT_CLONE_STALLED" {
		t.Fatalf("a failure between two requests: ended %v, %v", ended, err)
	}
	if _, ended, err := ask(t.Context(), "m-2"); ended || err != nil {
		t.Fatalf("tried again after it: ended %v, %v", ended, err)
	}
	finish <- nil
}
