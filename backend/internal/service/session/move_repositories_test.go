package session

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitrun"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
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

// A second export that origin refuses is no part of the move the first one made: nothing is marked
// moved, and finishing the first takes only what origin has. A folder that cannot be put in order
// keeps the session out of the archive until a retry can.
func TestCompletingAMoveTakesOnlyWhatOriginHas(t *testing.T) {
	origins := newOrigins(t)
	c := newComputer(t, origins)
	c.start("ws-1", movedBranch, false)
	api := c.dir("api")
	moveWrite(t, filepath.Join(api, "work.txt"), "exported\n")
	if _, err := c.export(); err != nil {
		t.Fatal(err)
	}
	first := originBranch(t, origins, "api", movedBranch)

	hook := filepath.Join(origins, "api.git", "hooks", "pre-receive")
	if err := os.WriteFile(hook, []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	moveWrite(t, filepath.Join(api, "work.txt"), "written since\n")
	before := moveState(t, api)
	_, err := c.export()
	if got := moveRefusal(t, err); got.Code != "MOVE_PUSH_REJECTED" {
		t.Fatalf("the second export = %s", got.Code)
	}
	if rec := c.st.sessions["ws-1"]; rec.MovedTo != nil || len(c.fc.killed) != 0 || moveState(t, api) != before {
		t.Fatalf("the refused export moved the session to %v, archived %v, or changed its folder", rec.MovedTo, c.fc.killed)
	}

	done := MoveCompleteInput{Destination: domain.SessionMove{MoveID: "m-1", OrgID: "o", SessionID: "cloud-1"}}
	moveGit(t, api, "remote", "set-url", "origin", filepath.Join(origins, "gone.git"))
	_, err = c.svc.CompleteMove(context.Background(), "ws-1", done)
	if got := moveRefusal(t, err); got.Code != "MOVE_NOT_SETTLED" || got.Kind != apierr.KindUnavailable || !strings.Contains(got.Message, "GitHub") || strings.Contains(got.Message, "gone.git") {
		t.Fatalf("completing without origin = %v", err)
	}
	if c.st.sessions["ws-1"].MovedTo == nil || len(c.fc.killed) != 0 || moveState(t, api) != before {
		t.Fatal("lost the move, archived it or changed the folder without checking origin")
	}
	moveGit(t, api, "remote", "set-url", "origin", filepath.Join(origins, "api.git"))

	lock := moveGit(t, api, "rev-parse", "--path-format=absolute", "--git-path", "index.lock")
	if err := os.WriteFile(lock, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = c.svc.CompleteMove(context.Background(), "ws-1", done)
	if got := moveRefusal(t, err); got.Code != "MOVE_FOLDER_BUSY" || got.Kind != apierr.KindUnavailable || !strings.Contains(got.Message, lock) || len(c.fc.killed) != 0 {
		t.Fatalf("completing in a locked folder = %v, archived %v", err, c.fc.killed)
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	c.complete()
	if tip := moveGit(t, api, "rev-parse", "refs/heads/"+movedBranch); tip != first {
		t.Fatalf("the branch here is at %s, want %s, which origin has", tip, first)
	}
	if moveRead(t, filepath.Join(api, "work.txt")) != "written since\n" || moveGit(t, api, "show", ":work.txt") != "exported" || len(c.fc.killed) != 1 {
		t.Fatalf("the later work is not left uncommitted, or archived %v", c.fc.killed)
	}
}

// A repository that left the project can have lost its folder here: there is nothing to settle in it.
func TestCompletingAMoveWithoutARemovedRepositorysFolder(t *testing.T) {
	origins := newOrigins(t)
	c := newComputer(t, origins)
	c.start("ws-1", movedBranch, false)
	api, docs := c.dir("api"), c.dir("docs")
	moveWrite(t, filepath.Join(api, "work.txt"), "exported\n")
	c.repos = slices.DeleteFunc(c.repos, func(repo domain.WorkspaceRepoRecord) bool { return repo.Name == "docs" })
	c.svc = NewWithDeps(Deps{Manager: c.fc, Store: workspaceStore{moveStore{fakeStore: c.st}, c.repos}})
	if err := os.RemoveAll(docs); err != nil {
		t.Fatal(err)
	}
	if _, err := c.export(); err != nil {
		t.Fatal(err)
	}
	c.complete()
	if len(c.fc.killed) != 1 || moveGit(t, api, "rev-parse", "--abbrev-ref", "HEAD") != "HEAD" {
		t.Fatalf("archived %v, api on %s", c.fc.killed, moveGit(t, api, "rev-parse", "--abbrev-ref", "HEAD"))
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
		svc    *Service
		fc     *fakeCommander
		run    func(moveID string) error
		cancel func(moveID string) error
		// complete is the last step of a move to Cloud.
		complete func(moveID string) error
		restore  func()
		// repositories are those shown, the quiet one last and still in phase.
		repositories []string
		phase        gitrun.Phase
		folders      []string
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
			return move{svc: svc, fc: fc, restore: quietPush(t, origin), repositories: []string{"acme/api"}, phase: gitrun.PhaseWritingObjects, folders: []string{wt}, run: func(moveID string) error {
				_, err := svc.ExportMove(context.Background(), "one-1", MoveExportInput{MoveID: moveID})
				return err
			}, cancel: func(moveID string) error { return svc.CancelMove(context.Background(), "one-1", moveID) }, complete: func(moveID string) error {
				_, err := svc.CompleteMove(context.Background(), "one-1", MoveCompleteInput{Destination: domain.SessionMove{MoveID: moveID, OrgID: "o", SessionID: "cloud-1"}})
				return err
			}}
		},
		"to Cloud, several repositories": func(t *testing.T) move {
			origins := newOrigins(t)
			c := newComputer(t, origins)
			c.start("ws-1", movedBranch, false)
			c.makeMovedWork()
			moveWrite(t, filepath.Join(c.dir("api"), "draft.txt"), "uncommitted, in a repository whose push arrives\n")
			return move{svc: c.svc, fc: c.fc, restore: quietPush(t, filepath.Join(origins, "web.git")), repositories: []string{"acme/api", "other/web"}, phase: gitrun.PhaseWritingObjects, folders: []string{c.dir("api"), c.dir("web")}, run: func(moveID string) error {
				_, err := c.svc.ExportMove(context.Background(), c.session, MoveExportInput{MoveID: moveID, SourceLabel: "Mac", Repositories: true})
				return err
			}, cancel: func(moveID string) error { return c.svc.CancelMove(context.Background(), c.session, moveID) }, complete: func(moveID string) error {
				_, err := c.svc.CompleteMove(context.Background(), c.session, MoveCompleteInput{Destination: domain.SessionMove{MoveID: moveID, OrgID: "o", SessionID: "cloud-1"}})
				return err
			}}
		},
		"from Cloud": func(t *testing.T) move {
			repo, tip := pushedBranch(t)
			st, fc := newFakeStore(), &fakeCommander{}
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: repo, RepoOriginURL: "https://github.com/acme/app"}
			svc := NewWithDeps(Deps{Manager: &startingCommander{fakeCommander: fc, st: st}, Store: moveStore{fakeStore: st}})
			return move{svc: svc, fc: fc, restore: quietFetch(t, repo), repositories: []string{"acme/app"}, folders: []string{repo}, run: func(moveID string) error {
				_, err := svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "mer", MoveID: moveID, Manifest: importManifest(tip), HandoffNote: "NOTE"})
				return err
			}, cancel: func(moveID string) error { return svc.CancelMoveHere(context.Background(), moveID) }}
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
			to.svc = NewWithDeps(Deps{Manager: &startingCommander{fakeCommander: to.fc, st: to.st}, Store: workspaceStore{moveStore{fakeStore: to.st}, to.repos}})
			return move{svc: to.svc, fc: to.fc, restore: quietFetch(t, filepath.Join(to.root, "web")), repositories: []string{"acme/api", "acme/docs", "other/web"}, folders: []string{filepath.Join(to.root, "api"), filepath.Join(to.root, "web")}, run: func(moveID string) error {
				_, err := to.svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "ws", MoveID: moveID, Manifest: out.Manifest})
				return err
			}, cancel: func(moveID string) error { return to.svc.CancelMoveHere(context.Background(), moveID) }}
		},
	} {
		t.Run(name, func(t *testing.T) {
			for _, end := range []string{"by itself", "cancelled"} {
				t.Run(end, func(t *testing.T) {
					limit := time.Second
					if end == "cancelled" {
						limit = time.Minute
					}
					gitrun.StallLimit, gitrun.SettleLimit = limit, limit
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
					before := make([]string, len(m.folders))
					for i, folder := range m.folders {
						before[i] = moveState(t, folder)
					}
					unchanged := func(when string) {
						t.Helper()
						for i, folder := range m.folders {
							if after := moveState(t, folder); after != before[i] {
								t.Fatalf("%s, %s changed:\n%s\nwas:\n%s", when, filepath.Base(folder), after, before[i])
							}
						}
					}
					done := make(chan error, 1)
					go func() { done <- m.run("m-1") }()
					shown, waited := false, time.After(30*time.Second)
					for ended := false; !ended; {
						select {
						case err := <-done:
							ended = true
							got := moveRefusal(t, err)
							if end == "cancelled" && got.Code != "MOVE_CANCELLED" {
								t.Fatalf("the cancelled request = %v", err)
							}
							if end != "cancelled" && (got.Code != "MOVE_ORIGIN_STALLED" || (quiet > 0 && !strings.HasPrefix(got.Message, m.repositories[quiet]+": "))) {
								t.Fatalf("refusal %s %q", got.Code, got.Message)
							}
						case <-waited:
							t.Fatal("the move is still waiting")
						case <-time.After(5 * time.Millisecond):
							if !shown && waiting(m.svc.MoveProgress("m-1")) {
								shown = true
								if end == "cancelled" {
									if err := m.cancel("m-1"); err != nil {
										t.Fatalf("cancel: %v", err)
									}
								}
							}
						}
					}
					if !shown {
						t.Fatalf("the progress never showed %s as the one it waits for", m.repositories[quiet])
					}
					if m.fc.spawnCalls != 0 || m.svc.MoveProgress("m-1") != nil {
						t.Fatalf("afterwards: %d sessions started, progress %+v", m.fc.spawnCalls, m.svc.MoveProgress("m-1"))
					}
					unchanged("once it ended")
					m.restore()
					gitrun.StallLimit, gitrun.SettleLimit = time.Minute, time.Minute
					again := "m-1"
					if end == "cancelled" {
						again = "m-2"
						if err := m.cancel("m-1"); err != nil {
							t.Fatalf("cancelled twice: %v", err)
						}
						if err := m.run("m-1"); moveRefusal(t, err).Code != "MOVE_CANCELLED" {
							t.Fatalf("a late request of the cancelled move = %v", err)
						}
						unchanged("after a late request")
					}
					if err := m.run(again); err != nil {
						t.Fatalf("moved again: %v", err)
					}
					if m.complete != nil {
						if err := m.cancel(again); err != nil {
							t.Fatalf("cancelled after the push: %v", err)
						}
						unchanged("cancelled after the push")
						if err := m.complete(again); moveRefusal(t, err).Code != "MOVE_CANCELLED" || len(m.fc.killed) != 0 {
							t.Fatalf("completing the cancelled move = %v, archived %v", err, m.fc.killed)
						}
						again = "m-3"
						if err := errors.Join(m.run(again), m.complete(again)); err != nil {
							t.Fatalf("moved after a cancel: %v", err)
						}
					}
					if err := m.cancel(again); moveRefusal(t, err).Code != "MOVE_TOO_LATE" {
						t.Fatalf("cancelling a finished move = %v", err)
					}
				})
			}
		})
	}
}

// startingCommander starts a session in the manager's order: BeforeStart ahead
// of the agent, and no session when it refuses.
type startingCommander struct {
	*fakeCommander
	st         *fakeStore
	settingUp  func()
	rolledBack []domain.SessionID
	// agentRuns is an agent an earlier daemon started; stopErr is why it cannot be stopped.
	agentRuns domain.SessionID
	stopErr   error
	// rollbackErr is why the session an import left cannot be removed.
	rollbackErr error
}

func (c *startingCommander) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	if c.settingUp != nil {
		c.settingUp()
	}
	if err := cfg.BeforeStart(ctx, domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID}); err != nil {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", err)
	}
	rec, prompt, attachments, err := c.fakeCommander.Spawn(ctx, cfg)
	if err != nil {
		return rec, prompt, attachments, err
	}
	rec.ClientRequestID, rec.ClientRequestHash, rec.ClientRequestCommitted = cfg.ClientRequestID, cfg.ClientRequestHash, true
	c.st.sessions[rec.ID] = rec
	return rec, prompt, attachments, err
}

func (c *startingCommander) RollbackSpawn(_ context.Context, id domain.SessionID) (bool, bool, error) {
	if c.rollbackErr != nil {
		return false, false, c.rollbackErr
	}
	c.rolledBack = append(c.rolledBack, id)
	delete(c.st.sessions, id)
	return true, false, nil
}

func (c *startingCommander) StopUnrecordedAgent(_ context.Context, id domain.SessionID) error {
	if c.stopErr != nil {
		return c.stopErr
	}
	if c.agentRuns == id {
		c.agentRuns = ""
	}
	return nil
}

// Two imports stopped halfway, the second on top of the first: cancelled in either order, the branch is gone again.
func TestCancellingTwoInterruptedMovesPutsTheBranchBack(t *testing.T) {
	ctx := context.Background()
	for _, order := range [][]string{{"m-1", "m-2"}, {"m-2", "m-1"}} {
		repo, tip := pushedBranch(t)
		first, branch := moveGit(t, repo, "rev-parse", tip+"^"), importManifest(tip).Branch
		for i, at := range []string{first, tip} {
			if err := sessionmove.PlaceBranch(ctx, fmt.Sprintf("m-%d", i+1), repo, branch, at, func(string) error { return nil }); err != nil {
				t.Fatal(err)
			}
		}
		st := newFakeStore()
		st.movePlacements = map[string][]domain.MovePlacement{
			"m-1": {{MoveID: "m-1", Repo: repo, Branch: branch, Tip: first}},
			"m-2": {{MoveID: "m-2", Repo: repo, Branch: branch, Tip: tip, Was: first}},
		}
		svc := NewWithDeps(Deps{Manager: &startingCommander{fakeCommander: &fakeCommander{}, st: st}, Store: moveStore{fakeStore: st}})
		for _, moveID := range order {
			if err := svc.CancelMoveHere(ctx, moveID); err != nil {
				t.Fatal(err)
			}
		}
		if left := moveGit(t, repo, "for-each-ref", "refs/heads/"+branch); left != "" {
			t.Fatalf("cancelled in the order %v, left %s", order, left)
		}
	}
}

// The first import's checkout is gone, and another one is at its path. That one had the branch before the second import.
func TestCancellingAMoveLeavesTheCheckoutThatReplacedItsOwn(t *testing.T) {
	ctx := context.Background()
	repo, tip := pushedBranch(t)
	first, branch := moveGit(t, repo, "rev-parse", tip+"^"), importManifest(tip).Branch
	moveGit(t, repo, "branch", branch, first)
	if err := sessionmove.PlaceBranch(ctx, "m-2", repo, branch, tip, func(string) error { return nil }); err != nil {
		t.Fatal(err)
	}
	st := newFakeStore()
	st.movePlacements = map[string][]domain.MovePlacement{
		"m-1": {{MoveID: "m-1", Repo: repo, Branch: branch, Tip: first}},
		"m-2": {{MoveID: "m-2", Repo: repo, Branch: branch, Tip: tip, Was: first}},
	}
	svc := NewWithDeps(Deps{Manager: &startingCommander{fakeCommander: &fakeCommander{}, st: st}, Store: moveStore{fakeStore: st}})
	for _, moveID := range []string{"m-1", "m-2"} {
		if err := svc.CancelMoveHere(ctx, moveID); err != nil {
			t.Fatal(err)
		}
	}
	if at := moveGit(t, repo, "rev-parse", "refs/heads/"+branch); at != first {
		t.Fatalf("the branch is at %s, want %s, where the second import found it", at, first)
	}
}

// A move here can be cancelled until its agent starts; from then on the session here is the one that lives.
func TestCancelMoveHereAroundTheAgentsStart(t *testing.T) {
	ctx := context.Background()
	type here struct {
		svc *Service
		fc  *startingCommander
		st  *fakeStore
		run func(moveID string) error
	}
	// The import ends where a killed daemon would leave it: the branches are placed, and nothing puts them back.
	stopDuring := func(t *testing.T, h here) {
		t.Helper()
		h.fc.settingUp = runtime.Goexit
		var stopped sync.WaitGroup
		stopped.Go(func() { _ = h.run("m-1") })
		stopped.Wait()
		h.fc.settingUp = nil
		if len(h.st.movePlacements["m-1"]) == 0 {
			t.Fatal("no branch was placed before the daemon stopped")
		}
	}
	for name, prepare := range map[string]func(t *testing.T) (here, []string){
		"one repository": func(t *testing.T) (here, []string) {
			repo, tip := pushedBranch(t)
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: repo, RepoOriginURL: "https://github.com/acme/app"}
			fc := &startingCommander{fakeCommander: &fakeCommander{}, st: st}
			svc := NewWithDeps(Deps{Manager: fc, Store: moveStore{fakeStore: st}})
			return here{svc: svc, fc: fc, st: st, run: func(moveID string) error {
				_, err := svc.ImportMove(ctx, MoveImportInput{ProjectID: "mer", MoveID: moveID, Manifest: importManifest(tip), HandoffNote: "NOTE"})
				return err
			}}, []string{repo}
		},
		"several repositories": func(t *testing.T) (here, []string) {
			origins := newOrigins(t)
			from, to := newComputer(t, origins), newComputer(t, origins)
			from.start("ws-1", movedBranch, false)
			from.makeMovedWork()
			out, err := from.export()
			if err != nil {
				t.Fatal(err)
			}
			fc := &startingCommander{fakeCommander: to.fc, st: to.st}
			svc := NewWithDeps(Deps{Manager: fc, Store: workspaceStore{moveStore{fakeStore: to.st}, to.repos}})
			return here{svc: svc, fc: fc, st: to.st, run: func(moveID string) error {
				_, err := svc.ImportMove(ctx, MoveImportInput{ProjectID: "ws", MoveID: moveID, Manifest: out.Manifest})
				return err
			}}, []string{filepath.Join(to.root, "api"), filepath.Join(to.root, "docs"), filepath.Join(to.root, "web")}
		},
	} {
		for when, step := range map[string]func(t *testing.T, h here){
			"before its request arrives": func(t *testing.T, h here) {
				if err := h.svc.CancelMoveHere(ctx, "m-1"); err != nil {
					t.Fatal(err)
				}
				if err := h.run("m-1"); moveRefusal(t, err).Code != "MOVE_CANCELLED" {
					t.Fatalf("the late request = %v", err)
				}
			},
			"while the session's folder is set up": func(t *testing.T, h here) {
				cancelled := make(chan error, 1)
				h.fc.settingUp = func() {
					go func() { cancelled <- h.svc.CancelMoveHere(ctx, "m-1") }()
					for recorded := false; !recorded; time.Sleep(time.Millisecond) {
						h.svc.cloudMoves.mu.Lock()
						recorded, _ = h.svc.moveCancelled(ctx, "m-1")
						h.svc.cloudMoves.mu.Unlock()
					}
				}
				if err := h.run("m-1"); moveRefusal(t, err).Code != "MOVE_CANCELLED" {
					t.Fatalf("the cancelled request = %v", err)
				}
				if err := <-cancelled; err != nil {
					t.Fatalf("cancel: %v", err)
				}
				h.fc.settingUp = nil
			},
			"after this daemon stopped before it had a session": func(t *testing.T, h here) {
				stopDuring(t, h)
				if err := h.svc.CancelMoveHere(ctx, "m-1"); err != nil {
					t.Fatal(err)
				}
			},
			"after a retry that placed only the rest failed": func(t *testing.T, h here) {
				stopDuring(t, h)
				placed := h.st.movePlacements["m-1"]
				last := placed[len(placed)-1]
				if _, err := sessionmove.UnplaceBranch(ctx, last); err != nil {
					t.Fatal(err)
				}
				h.st.movePlacements["m-1"] = placed[:len(placed)-1]
				h.fc.spawnErr = errors.New("no room for the session")
				if err := h.run("m-1"); err == nil {
					t.Fatal("the retry did not fail")
				}
				h.fc.spawnErr = nil
				if err := h.svc.CancelMoveHere(ctx, "m-1"); err != nil {
					t.Fatal(err)
				}
			},
			"after this daemon stopped during it": func(t *testing.T, h here) {
				stopDuring(t, h)
				h.st.sessions["mer-8"] = domain.SessionRecord{ID: "mer-8", Kind: domain.KindWorker, ClientRequestID: "m-1"}
				h.fc.agentRuns, h.fc.stopErr = "mer-8", errors.New("the agent's host does not answer")
				if err := h.svc.CancelMoveHere(ctx, "m-1"); moveRefusal(t, err).Code != "MOVE_AGENT_RUNNING" {
					t.Fatalf("cancelling while the agent may still run = %v", err)
				}
				if cancelled, _ := h.svc.moveCancelled(ctx, "m-1"); cancelled || len(h.fc.rolledBack) > 0 {
					t.Fatalf("cancelled = %t, removed %v before the agent was gone", cancelled, h.fc.rolledBack)
				}
				h.fc.stopErr, h.fc.rollbackErr = nil, errors.New("the folder is in use")
				if err := h.svc.CancelMoveHere(ctx, "m-1"); moveRefusal(t, err).Code != "MOVE_SESSION_LEFT" {
					t.Fatalf("cancelling while the session cannot be removed = %v", err)
				}
				h.fc.rollbackErr = nil
				if err := h.svc.CancelMoveHere(ctx, "m-1"); err != nil {
					t.Fatal(err)
				}
				if h.fc.agentRuns != "" || !slices.Equal(h.fc.rolledBack, []domain.SessionID{"mer-8"}) {
					t.Fatalf("still running %q, removed %v, want the session the import left", h.fc.agentRuns, h.fc.rolledBack)
				}
			},
		} {
			t.Run(name+", "+when, func(t *testing.T) {
				h, repos := prepare(t)
				var before []string
				for _, repo := range repos {
					before = append(before, moveState(t, repo))
				}
				step(t, h)
				for i, repo := range repos {
					if after := moveState(t, repo); after != before[i] {
						t.Fatalf("%s changed:\n%s\nwas:\n%s", filepath.Base(repo), after, before[i])
					}
				}
				if h.fc.spawnCalls != 0 {
					t.Fatal("the cancelled move started its agent")
				}
				if err := h.run("m-2"); err != nil {
					t.Fatalf("moved after a cancel: %v", err)
				}
				for _, repo := range repos {
					if left := moveGit(t, repo, "for-each-ref", "refs/ao/placed"); left != "" {
						t.Fatalf("the finished move left %s in %s", left, filepath.Base(repo))
					}
				}
			})
		}
		for _, when := range []string{"after", "while", "after a daemon stop and a replay of"} {
			t.Run(name+", "+when+" a newer move taking its branch", func(t *testing.T) {
				h, repos := prepare(t)
				stopDuring(t, h)
				var used []string
				cancelled, atStop := make(chan error, 1), map[string][]domain.MovePlacement{}
				h.fc.settingUp = func() {
					for _, repo := range repos {
						used = append(used, moveGit(t, repo, "for-each-ref", "refs/heads"))
					}
					for of, placed := range h.st.movePlacements {
						atStop[of] = slices.Clone(placed)
					}
					if when == "while" {
						go func() { cancelled <- h.svc.CancelMoveHere(ctx, "m-1") }()
						time.Sleep(100 * time.Millisecond)
					}
				}
				if err := h.run("m-2"); err != nil {
					t.Fatal(err)
				}
				h.fc.settingUp = nil
				if strings.Contains(when, "replay") {
					maps.Copy(h.st.movePlacements, atStop)
					if err := h.run("m-2"); err != nil {
						t.Fatal(err)
					}
				}
				if when != "while" {
					cancelled <- h.svc.CancelMoveHere(ctx, "m-1")
				}
				if err := <-cancelled; err != nil {
					t.Fatal(err)
				}
				for i, repo := range repos {
					if now := moveGit(t, repo, "for-each-ref", "refs/heads"); now != used[i] {
						t.Errorf("cancelling the older move changed %s:\n%s\nwas:\n%s", filepath.Base(repo), now, used[i])
					}
				}
			})
		}
		t.Run(name+", as a newer move takes its branch", func(t *testing.T) {
			h, repos := prepare(t)
			ended, reached, newer := make(chan struct{}), make(chan struct{}), make(chan error, 1)
			var placed []string
			h.fc.settingUp = func() {
				for _, repo := range repos {
					placed = append(placed, moveGit(t, repo, "for-each-ref", "refs/heads"))
				}
				h.fc.settingUp = func() {
					close(reached)
					<-ended
					for i, repo := range repos {
						if now := moveGit(t, repo, "for-each-ref", "refs/heads"); now != placed[i] {
							t.Errorf("the newer move found in %s:\n%s\nwant:\n%s", filepath.Base(repo), now, placed[i])
						}
					}
				}
				go func() { newer <- h.run("m-2") }()
				select {
				case <-reached:
				case <-time.After(300 * time.Millisecond):
				}
				if err := h.svc.recordMoveHereCancelled(ctx, moveStore{fakeStore: h.st}, "m-1"); err != nil {
					t.Error(err)
				}
			}
			if err := h.run("m-1"); err == nil {
				t.Error("the cancelled move went on")
			}
			close(ended)
			if err := <-newer; err != nil {
				t.Fatalf("the newer move: %v", err)
			}
		})
		t.Run(name+", as it starts", func(t *testing.T) {
			h, repos := prepare(t)
			h.fc.spawnHook = func(context.Context) {
				var placed []string
				for _, repo := range repos {
					placed = append(placed, moveState(t, repo))
				}
				projects := h.st.projects
				h.st.projects = nil
				if err := h.run("m-1"); err == nil {
					t.Error("the retry ran beside its first request")
				}
				h.st.projects = projects
				for i, repo := range repos {
					if moveState(t, repo) != placed[i] {
						t.Errorf("a failed retry changed %s", filepath.Base(repo))
					}
				}
				if err := h.svc.CancelMoveHere(ctx, "m-1"); moveRefusal(t, err).Code != "MOVE_TOO_LATE" {
					t.Errorf("cancelling once the agent starts = %v", err)
				}
			}
			if err := h.run("m-1"); err != nil {
				t.Fatalf("the move went on with %v", err)
			}
		})
	}
}

// A cancel and the last step of the move can meet at any moment: one of them holds, never both or neither.
func TestCancelAndTheLastStepOfAMoveDecideOnce(t *testing.T) {
	ctx := context.Background()
	together := func(t *testing.T, i int, cancel, finish func() error) (cancelled bool) {
		t.Helper()
		result := make(chan error, 1)
		go func() {
			time.Sleep(time.Duration(i) * time.Millisecond)
			result <- cancel()
		}()
		finishErr, cancelErr := finish(), <-result
		switch {
		case cancelErr == nil && moveRefusal(t, finishErr).Code == "MOVE_CANCELLED":
			return true
		case finishErr == nil && moveRefusal(t, cancelErr).Code == "MOVE_TOO_LATE":
			return false
		}
		t.Fatalf("cancel = %v, last step = %v", cancelErr, finishErr)
		return false
	}
	t.Run("to Cloud", func(t *testing.T) {
		st := sqlitetest.MustOpen(t)
		now := time.Now().UTC()
		if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: t.TempDir(), RegisteredAt: now}); err != nil {
			t.Fatal(err)
		}
		fc := &fakeCommander{}
		svc := NewWithDeps(Deps{Manager: fc, Store: st})
		for i := range 30 {
			rec, err := st.CreateSession(ctx, domain.SessionRecord{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
				Activity: domain.Activity{State: domain.ActivityExited, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now})
			if err != nil {
				t.Fatal(err)
			}
			moveID := fmt.Sprintf("m-%d", i)
			if err := svc.recordMoveStarted(ctx, rec.ID, moveID); err != nil {
				t.Fatal(err)
			}
			archived := len(fc.killed)
			cancelled := together(t, i%3, func() error { return svc.CancelMove(ctx, rec.ID, moveID) }, func() error {
				_, err := svc.CompleteMove(ctx, rec.ID, MoveCompleteInput{Destination: domain.SessionMove{MoveID: moveID, OrgID: "o", SessionID: "cloud-1"}})
				return err
			})
			got, _, err := st.GetSession(ctx, rec.ID)
			if err != nil || (got.MovedTo == nil) != cancelled || got.MoveStarted != "" || (len(fc.killed) == archived) != cancelled {
				t.Fatalf("cancelled %v, but moved to %v, in progress %q, archived %v (%v)", cancelled, got.MovedTo, got.MoveStarted, fc.killed[archived:], err)
			}
			if cancelled {
				if err := svc.recordMoveStarted(ctx, rec.ID, moveID); moveRefusal(t, err).Code != "MOVE_CANCELLED" {
					t.Fatalf("the cancelled move started again: %v", err)
				}
				if err := svc.recordMoveStarted(ctx, rec.ID, moveID+"-again"); err != nil {
					t.Fatalf("a new move after a cancel: %v", err)
				}
			}
		}
	})
	t.Run("from Cloud", func(t *testing.T) {
		repo, tip := pushedBranch(t)
		for i := range 20 {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: repo, RepoOriginURL: "https://github.com/acme/app"}
			fc := &startingCommander{fakeCommander: &fakeCommander{}, st: st}
			svc := NewWithDeps(Deps{Manager: fc, Store: moveStore{fakeStore: st}})
			cancelled := together(t, 4*i, func() error { return svc.CancelMoveHere(ctx, "m-1") }, func() error {
				_, err := svc.ImportMove(ctx, MoveImportInput{ProjectID: "mer", MoveID: "m-1", Manifest: importManifest(tip), HandoffNote: "NOTE"})
				return err
			})
			branch := moveGit(t, repo, "for-each-ref", "refs/heads/feat/move")
			if (fc.spawnCalls == 0) != cancelled || (branch == "") != cancelled {
				t.Fatalf("cancelled %v, but %d agents started and the branch is %q", cancelled, fc.spawnCalls, branch)
			}
			if !cancelled {
				moveGit(t, repo, "branch", "-q", "-D", "feat/move")
			}
		}
	})
}

// moveState is what a move that ended must leave as it was in a repository.
func moveState(t *testing.T, repo string) string {
	t.Helper()
	index, err := os.ReadFile(moveGit(t, repo, "rev-parse", "--path-format=absolute", "--git-path", "index"))
	if err != nil {
		t.Fatal(err)
	}
	state := fmt.Sprintf("HEAD %s\nindex %x\n%s\n%s\n%s", moveGit(t, repo, "rev-parse", "--symbolic-full-name", "HEAD"), sha256.Sum256(index),
		moveGit(t, repo, "for-each-ref", "refs/heads", "refs/ao/placed"), moveGit(t, repo, "worktree", "list", "--porcelain"), moveGit(t, repo, "stash", "list"))
	for _, path := range strings.Split(moveGit(t, repo, "ls-files", "-z", "-co", "--exclude-standard"), "\x00") {
		if data, err := os.ReadFile(filepath.Join(repo, path)); err == nil {
			state += fmt.Sprintf("\n%s %x", path, sha256.Sum256(data))
		}
	}
	return state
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
		select {
		case err := <-finish:
			return projectsvc.Project{ID: "shop"}, err
		case <-ctx.Done():
			return projectsvc.Project{}, ctx.Err()
		}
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
	for svc.MoveProgress("m-2") != nil {
		time.Sleep(time.Millisecond)
	}

	moveCloneAnswer = time.Minute
	for len(calls) > 0 {
		<-calls
	}
	waiting := make(chan error, 2)
	for _, moveID := range []string{"m-3", "m-4"} {
		go func() {
			_, _, err := ask(t.Context(), moveID)
			waiting <- err
		}()
		for svc.MoveProgress(moveID) == nil {
			time.Sleep(time.Millisecond)
		}
	}
	cloning = <-calls
	for _, moveID := range []string{"m-3", "m-4"} {
		if cloning.Err() != nil {
			t.Fatalf("the clone ended while %s still waits for it", moveID)
		}
		if err := svc.CancelMoveHere(t.Context(), moveID); err != nil {
			t.Fatalf("cancel %s: %v", moveID, err)
		}
		if err := <-waiting; moveRefusal(t, err).Code != "MOVE_CANCELLED" {
			t.Fatalf("the cancelled request of %s = %v", moveID, err)
		}
		if _, _, err := ask(t.Context(), moveID); moveRefusal(t, err).Code != "MOVE_CANCELLED" {
			t.Fatalf("a late request of %s = %v", moveID, err)
		}
	}
	if cloning.Err() == nil || svc.MoveProgress("m-4") != nil {
		t.Fatal("the clone runs on although nobody waits for it")
	}
	go func() { finish <- nil }()
	if project, ended, err := ask(t.Context(), "m-5"); !ended || err != nil || project.ID != "shop" {
		t.Fatalf("moved after a cancel = %q, ended %v, %v", project.ID, ended, err)
	}
}
