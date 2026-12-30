package integration

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	prsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/pr"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type gitStack struct {
	git, repo string
	store     *sqlite.Store
	manager   *sessionmanager.Manager
	prs       *prsvc.Manager
}

// newGitStack wires the session manager, lifecycle and PR service over a real
// git repository and the real worktree adapter.
func newGitStack(t *testing.T) gitStack {
	t.Helper()
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not available")
	}
	tmp := t.TempDir()
	repo := seedOriginClone(t, git, tmp)
	workspace, err := gitworktree.New(gitworktree.Options{
		Binary:       git,
		ManagedRoot:  filepath.Join(tmp, "managed"),
		RepoResolver: gitworktree.StaticRepoResolver{"mer": repo},
	})
	if err != nil {
		t.Fatal(err)
	}
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.UpsertProject(context.Background(), domain.ProjectRecord{
		ID: "mer", Path: repo, RegisteredAt: time.Now(),
		Config: domain.ProjectConfig{
			Worker:       domain.RoleOverride{Harness: domain.HarnessClaudeCode},
			Orchestrator: domain.RoleOverride{Harness: domain.HarnessClaudeCode},
		},
	}); err != nil {
		t.Fatal(err)
	}
	messenger := &captureMessenger{}
	lcm := lifecycle.New(store, messenger)
	manager := sessionmanager.New(sessionmanager.Deps{
		Runtime: &stubRuntime{}, Agents: stubAgents{}, Workspace: workspace, Store: store,
		Messenger: messenger, Lifecycle: lcm,
		LookPath: func(string) (string, error) { return "/usr/bin/true", nil },
	})
	lcm.SetCompletionTerminator(manager)
	return gitStack{git: git, repo: repo, store: store, manager: manager, prs: prsvc.New(prsvc.Deps{Writer: store, Lifecycle: lcm})}
}

// spawnWorker starts a worker and returns its record with the worktree path and branch.
func (s gitStack) spawnWorker(t *testing.T, branch string) domain.SessionRecord {
	t.Helper()
	ctx := context.Background()
	sess, _, _, err := s.manager.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Prompt: "do it", Branch: branch})
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	rec, _, err := s.store.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if rec.Metadata.WorkspacePath == "" || rec.Metadata.Branch == "" {
		t.Fatalf("spawned worker has no worktree or branch: %+v", rec.Metadata)
	}
	return rec
}

// commit writes name in the worktree and commits it on the session branch,
// without pushing, and returns the commit.
func (s gitStack) commit(t *testing.T, worktree, name, content string) string {
	t.Helper()
	writeFile(t, filepath.Join(worktree, name), content)
	runGit(t, s.git, worktree, "add", name)
	runGit(t, s.git, worktree, "commit", "-m", "add "+name)
	return gitOutput(t, s.git, worktree, "rev-parse", "HEAD")
}

// requireBranchAt fails unless the repository's branch still points at sha.
func (s gitStack) requireBranchAt(t *testing.T, branch, sha string) {
	t.Helper()
	if got := gitOutput(t, s.git, s.repo, "rev-parse", "refs/heads/"+branch); got != sha {
		t.Fatalf("branch %s = %s, want %s", branch, got, sha)
	}
}

func gitOutput(t *testing.T, git, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command(git, args...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func requireGone(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s after archive: %v, want it removed", path, err)
	}
}

func (s gitStack) requireCleanupSkips(t *testing.T, id domain.SessionID, reason string) {
	t.Helper()
	res, err := s.manager.Cleanup(context.Background(), "mer")
	if err != nil || len(res.Skipped) != 1 || res.Skipped[0].SessionID != id || res.Skipped[0].Reason != reason {
		t.Fatalf("Cleanup = %+v, %v; want %s skipped because %q", res, err, id, reason)
	}
}

func TestKillKeepsUntrackedFilesHiddenByGitConfig(t *testing.T) {
	for _, moveBlocked := range []bool{false, true} {
		t.Run("move blocked="+strconv.FormatBool(moveBlocked), func(t *testing.T) {
			s := newGitStack(t)
			runGit(t, s.git, s.repo, "config", "status.showUntrackedFiles", "no")
			rec := s.spawnWorker(t, "")
			work := filepath.Join(rec.Metadata.WorkspacePath, "new.go")
			writeFile(t, work, "package x\n")
			if moveBlocked {
				writeFile(t, filepath.Join(filepath.Dir(s.repo), "managed", ".discarded"), "")
			}

			if freed, err := s.manager.Kill(context.Background(), rec.ID); err != nil || freed {
				t.Fatalf("Kill = freed %v, err %v; want the worktree kept", freed, err)
			}
			if _, err := os.Stat(work); err != nil {
				t.Fatalf("uncommitted file after Kill: %v, want it kept", err)
			}
		})
	}
}

func TestKillKeepsSubmoduleWorkHiddenByGitSettings(t *testing.T) {
	for _, work := range []string{"", "new file", "nested edit", "missing git link", "unpushed commit"} {
		t.Run("work="+work, func(t *testing.T) {
			s := newGitStack(t)
			globalConfig := filepath.Join(t.TempDir(), "gitconfig")
			writeFile(t, globalConfig, "[user]\n\tname = Ao\n\temail = ao@example.com\n[protocol \"file\"]\n\tallow = always\n[status]\n\tshowUntrackedFiles = no\n")
			t.Setenv("GIT_CONFIG_GLOBAL", globalConfig)
			addSubmodule := func(dir, source, name string) {
				runGit(t, s.git, dir, "submodule", "add", "-q", source, name)
				runGit(t, s.git, dir, "config", "-f", ".gitmodules", "submodule."+name+".ignore", "all")
				runGit(t, s.git, dir, "add", ".gitmodules")
				runGit(t, s.git, dir, "commit", "-qm", "add "+name)
			}
			library := filepath.Join(t.TempDir(), "library")
			runGit(t, s.git, s.repo, "clone", "-q", s.repo, library)
			writeFile(t, filepath.Join(library, "lib.go"), "package lib\n")
			runGit(t, s.git, library, "add", ".")
			runGit(t, s.git, library, "commit", "-qm", "library")
			outer := filepath.Join(t.TempDir(), "outer")
			runGit(t, s.git, s.repo, "clone", "-q", s.repo, outer)
			addSubmodule(outer, library, "inner")
			rec := s.spawnWorker(t, "")
			worktree := rec.Metadata.WorkspacePath
			addSubmodule(worktree, outer, "lib")
			runGit(t, s.git, worktree, "submodule", "update", "-q", "--init", "--recursive")

			changed := filepath.Join(worktree, "lib", "new.go")
			if work == "nested edit" {
				changed = filepath.Join(worktree, "lib", "inner", "lib.go")
			}
			if work != "" {
				writeFile(t, changed, "package changed\n")
			}
			if work == "missing git link" {
				if err := os.Remove(filepath.Join(worktree, "lib", ".git")); err != nil {
					t.Fatal(err)
				}
			}
			if work == "unpushed commit" {
				runGit(t, s.git, filepath.Dir(changed), "add", ".")
				runGit(t, s.git, filepath.Dir(changed), "commit", "-qm", "local")
				runGit(t, s.git, worktree, "add", "-f", "lib")
				runGit(t, s.git, worktree, "commit", "-qm", "use it")
			}

			if freed, err := s.manager.Kill(context.Background(), rec.ID); err != nil || freed != (work == "") {
				t.Fatalf("Kill = freed %v, err %v; want freed %v", freed, err, work == "")
			}
			if work == "" {
				requireGone(t, worktree)
			} else if _, err := os.Stat(changed); err != nil {
				t.Fatalf("submodule work after Kill: %v, want it kept", err)
			}
		})
	}
}

func TestKillKeepsSubmoduleWorkOutsideItsCheckout(t *testing.T) {
	for work, kept := range map[string]bool{
		"stash": true, "other branch": true, "hidden edit": true, "deinitialized": true,
		"pushed branch": false, "deinitialized and pushed": false,
	} {
		t.Run(work, func(t *testing.T) {
			s := newGitStack(t)
			globalConfig := filepath.Join(t.TempDir(), "gitconfig")
			writeFile(t, globalConfig, "[user]\n\tname = Ao\n\temail = ao@example.com\n[protocol \"file\"]\n\tallow = always\n")
			t.Setenv("GIT_CONFIG_GLOBAL", globalConfig)
			library := filepath.Join(t.TempDir(), "library.git")
			runGit(t, s.git, s.repo, "clone", "-q", "--bare", filepath.Join(filepath.Dir(s.repo), "origin.git"), library)
			rec := s.spawnWorker(t, "")
			worktree := rec.Metadata.WorkspacePath
			runGit(t, s.git, worktree, "submodule", "add", "-q", library, "libs/core")
			if !strings.HasPrefix(work, "deinitialized") {
				runGit(t, s.git, worktree, "config", "-f", ".gitmodules", "submodule.libs/core.ignore", "all")
			}
			runGit(t, s.git, worktree, "add", ".gitmodules")
			runGit(t, s.git, worktree, "commit", "-qm", "add submodule")
			sub := filepath.Join(worktree, "libs", "core")
			store := gitOutput(t, s.git, sub, "rev-parse", "--absolute-git-dir")
			pinned := gitOutput(t, s.git, sub, "rev-parse", "HEAD")

			writeFile(t, filepath.Join(sub, "README.md"), "only copy\n")
			var saved string
			switch work {
			case "stash":
				runGit(t, s.git, sub, "stash")
				saved = "refs/stash"
			case "hidden edit":
				runGit(t, s.git, sub, "update-index", "--assume-unchanged", "README.md")
			default:
				runGit(t, s.git, sub, "checkout", "-qb", "side")
				runGit(t, s.git, sub, "commit", "-qam", "local")
				saved = "refs/heads/side"
				if strings.Contains(work, "pushed") {
					runGit(t, s.git, sub, "push", "-q", "origin", "side")
				}
				if strings.HasPrefix(work, "deinitialized") {
					runGit(t, s.git, worktree, "submodule", "--quiet", "deinit", "-f", "libs/core")
				} else {
					runGit(t, s.git, sub, "checkout", "-q", pinned)
				}
			}

			if freed, err := s.manager.Kill(context.Background(), rec.ID); err != nil || freed == kept {
				t.Fatalf("Kill = freed %v, err %v; want freed %v", freed, err, !kept)
			}
			if !kept {
				requireGone(t, worktree)
				return
			}
			s.requireCleanupSkips(t, rec.ID, "a submodule has work that is not pushed")
			if work == "hidden edit" {
				if got, err := os.ReadFile(filepath.Join(sub, "README.md")); err != nil || string(got) != "only copy\n" {
					t.Fatalf("submodule edit after Kill = %q, %v", got, err)
				}
				return
			}
			runGit(t, s.git, t.TempDir(), "--git-dir="+store, "--work-tree=.", "cat-file", "-e", saved)
		})
	}
}

func TestKillKeepsEditsToFilesMarkedUnchanged(t *testing.T) {
	for _, flag := range []string{"assume-unchanged", "skip-worktree"} {
		for _, state := range []string{"edited", "edited, move blocked", "edited, core.ignoreStat set", "rewritten with the same content", "absent"} {
			if flag == "assume-unchanged" && state == "absent" {
				continue
			}
			t.Run(flag+" "+state, func(t *testing.T) {
				s := newGitStack(t)
				rec := s.spawnWorker(t, "")
				worktree := rec.Metadata.WorkspacePath
				file := filepath.Join(worktree, "README.md")
				original, err := os.ReadFile(file)
				if err != nil {
					t.Fatal(err)
				}
				writeFile(t, file, string(original))
				runGit(t, s.git, worktree, "add", "README.md")
				runGit(t, s.git, worktree, "update-index", "--"+flag, "README.md")
				if strings.HasSuffix(state, "core.ignoreStat set") {
					runGit(t, s.git, s.repo, "config", "core.ignoreStat", "true")
				}
				edited := strings.HasPrefix(state, "edited")
				switch {
				case edited:
					writeFile(t, file, "work\n")
					if state == "edited" {
						time.Sleep(1100 * time.Millisecond)
						runGit(t, s.git, worktree, "status")
					}
				case state == "absent":
					if err := os.Remove(file); err != nil {
						t.Fatal(err)
					}
				default:
					writeFile(t, file, string(original))
					later := time.Now().Add(time.Hour)
					if err := os.Chtimes(file, later, later); err != nil {
						t.Fatal(err)
					}
				}
				if strings.HasSuffix(state, "move blocked") {
					writeFile(t, filepath.Join(filepath.Dir(s.repo), "managed", ".discarded"), "")
				}

				if freed, err := s.manager.Kill(context.Background(), rec.ID); err != nil || freed == edited {
					t.Fatalf("Kill = freed %v, err %v; want freed %v", freed, err, !edited)
				}
				if !edited {
					requireGone(t, worktree)
					return
				}
				s.requireCleanupSkips(t, rec.ID, "workspace has uncommitted changes")
				if got, err := os.ReadFile(file); err != nil || string(got) != "work\n" {
					t.Fatalf("edit after Kill and Cleanup = %q, %v", got, err)
				}
			})
		}
	}
}

// Archiving removes the worktree, never the session branch: commits that were
// never pushed stay reachable in the project repository.
func TestKillKeepsTheSessionBranchAndItsUnpushedCommits(t *testing.T) {
	s := newGitStack(t)
	rec := s.spawnWorker(t, "")
	sha := s.commit(t, rec.Metadata.WorkspacePath, "work.txt", "unpushed\n")

	freed, err := s.manager.Kill(context.Background(), rec.ID)
	if err != nil || !freed {
		t.Fatalf("Kill = freed %v, err %v; want the clean worktree freed", freed, err)
	}
	requireGone(t, rec.Metadata.WorkspacePath)
	s.requireBranchAt(t, rec.Metadata.Branch, sha)
	if remote := gitOutput(t, s.git, s.repo, "branch", "-r", "--contains", sha); remote != "" {
		t.Fatalf("commit %s is on %q, want it unpushed", sha, remote)
	}
}

// Archive on merge against real git: a clean worktree is removed with its
// ignored files, a dirty one is kept and recorded as preserved, and both
// session branches keep their commits.
func TestArchiveOnMergeAgainstRealGit(t *testing.T) {
	ctx := context.Background()
	s := newGitStack(t)

	clean := s.spawnWorker(t, "")
	cleanSHA := s.commit(t, clean.Metadata.WorkspacePath, ".gitignore", ".env\n")
	envFile := filepath.Join(clean.Metadata.WorkspacePath, ".env")
	writeFile(t, envFile, "TOKEN=local-only\n")
	if status := gitOutput(t, s.git, clean.Metadata.WorkspacePath, "status", "--porcelain"); status != "" {
		t.Fatalf("clean worktree status = %q, want clean with .env ignored", status)
	}

	dirty := s.spawnWorker(t, "")
	dirtySHA := s.commit(t, dirty.Metadata.WorkspacePath, "done.txt", "merged work\n")
	notes := filepath.Join(dirty.Metadata.WorkspacePath, "notes.txt")
	writeFile(t, notes, "not committed\n")

	for i, rec := range []domain.SessionRecord{clean, dirty} {
		if !rec.TerminateOnPRMerge {
			t.Fatalf("worker %s spawned without archive on merge", rec.ID)
		}
		url := "https://github.com/o/r/pull/" + strconv.Itoa(i+1)
		if err := s.prs.ApplyObservation(ctx, rec.ID, ports.PRObservation{Fetched: true, URL: url, Number: i + 1, Merged: true}); err != nil {
			t.Fatalf("merge observation for %s: %v", rec.ID, err)
		}
	}

	for _, rec := range []domain.SessionRecord{clean, dirty} {
		if got, _, _ := s.store.GetSession(ctx, rec.ID); !got.IsTerminated {
			t.Fatalf("session %s not archived after its PR merged", rec.ID)
		}
	}

	requireGone(t, envFile)
	requireGone(t, clean.Metadata.WorkspacePath)
	s.requireBranchAt(t, clean.Metadata.Branch, cleanSHA)

	if _, err := os.Stat(notes); err != nil {
		t.Fatalf("uncommitted file in the dirty worktree: %v, want it kept", err)
	}
	facts, err := s.store.ListSessionCleanupFactsForSessions(ctx, []domain.SessionID{dirty.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got := facts[dirty.ID].WorkspaceDisposition; got != domain.DispositionPreservedDirty {
		t.Fatalf("dirty worktree disposition = %q, want %q", got, domain.DispositionPreservedDirty)
	}
	s.requireBranchAt(t, dirty.Metadata.Branch, dirtySHA)
}

func TestRestoreAfterMergeAgainstRealGit(t *testing.T) {
	for name, tc := range map[string]struct {
		branch                                 string
		unmerged, elsewhere, setupFails, fresh bool
	}{
		"merged":                     {fresh: true},
		"setup fails once":           {setupFails: true, fresh: true},
		"branch the user chose":      {branch: "feature/root"},
		"more work on the branch":    {unmerged: true},
		"merged into another branch": {elsewhere: true},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			s := newGitStack(t)
			rec := s.spawnWorker(t, tc.branch)
			worktree := rec.Metadata.WorkspacePath
			head := s.commit(t, worktree, "README.md", "first change\n")
			if tc.unmerged {
				s.commit(t, worktree, "later.txt", "not in the pull request\n")
			}
			tip := gitOutput(t, s.git, worktree, "rev-parse", "HEAD")

			writeFile(t, filepath.Join(s.repo, "README.md"), "first change\n")
			target := "main"
			if tc.elsewhere {
				target = "parent"
			}
			runGit(t, s.git, s.repo, "commit", "-am", "squashed")
			runGit(t, s.git, s.repo, "push", "origin", "HEAD:"+target)
			squashed := gitOutput(t, s.git, s.repo, "rev-parse", "HEAD")
			merge := func(number int, sha string, at time.Time) {
				t.Helper()
				url := "https://github.com/o/r/pull/" + strconv.Itoa(number)
				if err := s.store.WriteSCMObservation(ctx, domain.PullRequest{
					URL: url, SessionID: rec.ID, Number: number, Merged: true, HeadSHA: sha, MergeCommitSHA: squashed, MergedAtProvider: at, UpdatedAt: at,
				}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
					t.Fatal(err)
				}
				if err := s.prs.ApplyObservation(ctx, rec.ID, ports.PRObservation{Fetched: true, URL: url, Number: number, Merged: true}); err != nil {
					t.Fatal(err)
				}
			}
			merge(1, head, time.Now())
			requireGone(t, worktree)

			if tc.setupFails {
				project, _, err := s.store.GetProject(ctx, "mer")
				if err != nil {
					t.Fatal(err)
				}
				project.Config.PostCreate = []string{"false"}
				if err := s.store.UpsertProject(ctx, project); err != nil {
					t.Fatal(err)
				}
				if _, err := s.manager.RestoreWithMode(ctx, rec.ID); err == nil {
					t.Fatal("restore succeeded, want its setup to fail")
				}
				project.Config.PostCreate = nil
				if err := s.store.UpsertProject(ctx, project); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := s.manager.RestoreWithMode(ctx, rec.ID); err != nil {
				t.Fatal(err)
			}
			branch := gitOutput(t, s.git, worktree, "branch", "--show-current")
			if !tc.fresh {
				if got := gitOutput(t, s.git, worktree, "rev-parse", "HEAD"); branch != rec.Metadata.Branch || got != tip {
					t.Fatalf("restored on %s at %s, want %s at %s", branch, got, rec.Metadata.Branch, tip)
				}
				return
			}
			if got := gitOutput(t, s.git, worktree, "rev-parse", "HEAD"); branch != rec.Metadata.Branch+"-2" || got != squashed {
				t.Fatalf("restored on %s at %s, want %s-2 at %s", branch, got, rec.Metadata.Branch, squashed)
			}
			restored, _, err := s.store.GetSession(ctx, rec.ID)
			if err != nil || restored.IsTerminated || restored.Metadata.Branch != rec.Metadata.Branch || restored.Metadata.DiffBaseSHA != squashed {
				t.Fatalf("restored record: err=%v terminated=%v branch=%s base=%s", err, restored.IsTerminated, restored.Metadata.Branch, restored.Metadata.DiffBaseSHA)
			}

			second := s.commit(t, worktree, "README.md", "second change\n")
			merge(2, second, time.Now())
			requireGone(t, worktree)
		})
	}
}
