// Package botrepos lays out a bot session's folder: bots/<bot>/<session>,
// with one git worktree per repo the session uses, at
// bots/<bot>/<session>/<repo>. It is the bot sessions' own workspace and
// shares nothing with project workspaces: one repo and several repos take the
// same path, and nothing here knows about projects.
//
// A worker's worktree is on its own branch. A home session's worktrees are
// read-only copies: detached at the repo's default branch, never on a branch
// of their own.
package botrepos

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// ErrDirty reports a worktree with uncommitted changes that a non-forced
// remove refused to throw away.
var ErrDirty = errors.New("worktree has uncommitted changes")

// Repo is one repo a bot session works in.
type Repo struct {
	// Name is the folder inside the session folder.
	Name string
	// Path is the local clone the worktree is cut from.
	Path string
	// Ref is where the worktree starts: the default branch, or a caller's
	// branch. Empty starts from the clone's HEAD.
	Ref string
	// Branch is the worker's own branch. Empty makes a detached, read-only
	// copy (the home session's).
	Branch string
}

// Placed is a repo's worktree once it exists.
type Placed struct {
	Repo
	// Dir is the worktree: <session folder>/<name>.
	Dir string
	// Created reports a worktree this call made, as opposed to one already
	// there. A new worker worktree still needs its repo's setup.
	Created bool
}

// Workspace manages bot session folders under one root, <data>/bots.
type Workspace struct {
	root string
	git  string
}

// New returns a Workspace rooted at root, the folder that holds every bot's
// folder.
func New(root string) *Workspace {
	return &Workspace{root: filepath.Clean(root), git: "git"}
}

// Root is the folder that holds every bot's folder.
func (w *Workspace) Root() string { return w.root }

// BotDir is one bot's folder.
func (w *Workspace) BotDir(bot string) (string, error) {
	if err := checkName(bot); err != nil {
		return "", errors.Errorf("bot id: %w", err)
	}
	return filepath.Join(w.root, bot), nil
}

// SessionDir is one bot session's folder.
func (w *Workspace) SessionDir(bot, session string) (string, error) {
	dir, err := w.BotDir(bot)
	if err != nil {
		return "", err
	}
	if err := checkName(session); err != nil {
		return "", errors.Errorf("session id: %w", err)
	}
	return filepath.Join(dir, session), nil
}

// Ensure creates folder and a worktree per repo inside it. A worktree that is
// already there is kept as it is, so Ensure also restores a session whose
// folder or some of whose worktrees went missing.
func (w *Workspace) Ensure(ctx context.Context, folder string, repos []Repo) ([]Placed, error) {
	if err := w.inside(folder); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(folder, 0o750); err != nil {
		return nil, errors.Errorf("create session folder: %w", err)
	}
	placed := make([]Placed, 0, len(repos))
	for _, repo := range repos {
		dir, created, err := w.ensureRepo(ctx, folder, repo)
		if err != nil {
			return placed, errors.Errorf("repo %s: %w", repo.Name, err)
		}
		placed = append(placed, Placed{Repo: repo, Dir: dir, Created: created})
		if err := updateOwned(folder, func(o *owned) { o.Repos[repo.Name] = true }); err != nil {
			return placed, err
		}
	}
	return placed, nil
}

// Reconcile removes the worktrees Orchestrator placed in folder that repos no
// longer describe: a name that was dropped, or a name confirmed to point at
// another clone. Worktrees it did not place are left alone. A
// copy whose identity cannot be read is kept. It never forces: a copy with
// uncommitted changes is kept and reported. It is for a home session's
// copies, so Ensure can then lay out the current repos. Folders that are not
// worktrees are left alone. A missing folder has nothing to reconcile.
func (w *Workspace) Reconcile(ctx context.Context, folder string, repos []Repo) error {
	if err := w.inside(folder); err != nil {
		return err
	}
	entries, err := os.ReadDir(folder)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	ledger, err := readOwned(folder)
	if err != nil {
		return err
	}
	source := make(map[string]string, len(repos))
	for _, repo := range repos {
		source[repo.Name] = repo.Path
	}
	var errs []error
	for _, entry := range entries {
		dir := filepath.Join(folder, entry.Name())
		// Only copies Orchestrator placed: a worktree the agent made is its own.
		if !ledger.Repos[entry.Name()] || !entry.IsDir() || !isWorktreeDir(dir) {
			continue
		}
		if path, ok := source[entry.Name()]; ok {
			same, err := w.sameRepo(ctx, dir, path)
			if err != nil || same {
				// A copy whose identity cannot be read now is kept: it may
				// be fine once its source is back.
				continue
			}
		}
		if err := w.removeWorktree(ctx, dir, false); err != nil {
			errs = append(errs, errors.Errorf("repo %s: %w", entry.Name(), err))
			continue
		}
		if err := updateOwned(folder, func(o *owned) { delete(o.Repos, entry.Name()) }); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (w *Workspace) ensureRepo(ctx context.Context, folder string, repo Repo) (string, bool, error) {
	if err := checkName(repo.Name); err != nil {
		return "", false, errors.Errorf("repo name: %w", err)
	}
	if !filepath.IsAbs(repo.Path) {
		return "", false, errors.New("repo path must be absolute")
	}
	dir := filepath.Join(folder, repo.Name)
	if _, err := os.Stat(dir); err == nil {
		same, err := w.sameRepo(ctx, dir, repo.Path)
		if err != nil {
			return "", false, err
		}
		if !same {
			return "", false, errors.Errorf("%s is in the way: it is not a worktree of %s", dir, repo.Path)
		}
		return dir, false, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", false, err
	}
	// A worktree folder deleted by hand leaves its registration behind,
	// which would refuse a new worktree at the same path.
	_, _ = w.run(ctx, repo.Path, "worktree", "prune")
	args := []string{"worktree", "add"}
	exists := false
	if repo.Branch != "" {
		var err error
		if exists, err = w.branchExists(ctx, repo.Path, repo.Branch); err != nil {
			return "", false, err
		}
	}
	switch {
	case repo.Branch == "":
		args = append(args, "--detach", dir)
		if repo.Ref != "" {
			args = append(args, repo.Ref)
		}
	case exists:
		// Restoring a worker: its branch outlived its worktree.
		args = append(args, dir, repo.Branch)
	default:
		args = append(args, "-b", repo.Branch, dir)
		if repo.Ref != "" {
			args = append(args, repo.Ref)
		}
	}
	if _, err := w.run(ctx, repo.Path, args...); err != nil {
		return "", false, err
	}
	return dir, true, nil
}

// Refresh moves read-only copies to their repo's Ref, so a home session reads
// current code. Worktrees on a branch of their own are left alone. It never
// forces: a copy with uncommitted changes stays where it is and is reported
// with ErrDirty. It uses local refs only and never contacts a remote.
func (w *Workspace) Refresh(ctx context.Context, folder string, repos []Repo) error {
	if err := w.inside(folder); err != nil {
		return err
	}
	var errs []error
	for _, repo := range repos {
		if repo.Branch != "" || repo.Ref == "" {
			continue
		}
		dir := filepath.Join(folder, repo.Name)
		status, err := w.run(ctx, dir, "status", "--porcelain")
		if err != nil {
			errs = append(errs, errors.Errorf("repo %s: %w", repo.Name, err))
			continue
		}
		if strings.TrimSpace(status) != "" {
			errs = append(errs, errors.Errorf("repo %s: %w", repo.Name, ErrDirty))
			continue
		}
		if _, err := w.run(ctx, dir, "checkout", "--detach", repo.Ref); err != nil {
			errs = append(errs, errors.Errorf("repo %s: %w", repo.Name, err))
		}
	}
	return errors.Join(errs...)
}

// RemoveRepo removes one repo's worktree from a session folder. Without force
// a worktree with uncommitted changes is kept and ErrDirty returned. A
// missing worktree is not an error.
func (w *Workspace) RemoveRepo(ctx context.Context, folder string, repo Repo, force bool) error {
	if err := w.inside(folder); err != nil {
		return err
	}
	if err := checkName(repo.Name); err != nil {
		return errors.Errorf("repo name: %w", err)
	}
	dir := filepath.Join(folder, repo.Name)
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		_, _ = w.run(ctx, repo.Path, "worktree", "prune")
		return nil
	}
	return w.removeWorktree(ctx, dir, force)
}

// Destroy removes a session folder: each worktree in it, then the folder.
//
// Without force it removes only what Orchestrator put there: the worktrees
// Ensure placed, the files recorded by Track, the setup markers and REPOS.md. The
// session's agent works in the folder, so anything else in it (a file, a repo
// it cloned or made, a placed worktree that is no longer one) is the agent's
// work: Destroy keeps the folder and returns ErrDirty, as it does for a
// worktree with uncommitted changes. It checks everything before removing
// anything, so a kept folder is left whole.
//
// With force (only a failed spawn's rollback) it removes the folder whatever
// is in it.
func (w *Workspace) Destroy(ctx context.Context, folder string, force bool) error {
	if err := w.inside(folder); err != nil {
		return err
	}
	entries, err := os.ReadDir(folder)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if force {
		var errs []error
		for _, entry := range entries {
			dir := filepath.Join(folder, entry.Name())
			if entry.IsDir() && isWorktreeDir(dir) {
				if err := w.removeWorktree(ctx, dir, true); err != nil {
					errs = append(errs, err)
				}
			}
		}
		if err := errors.Join(errs...); err != nil {
			return err
		}
		return os.RemoveAll(folder)
	}
	worktrees, err := w.ownedWorktrees(ctx, folder, entries)
	if err != nil {
		return err
	}
	for _, dir := range worktrees {
		if err := w.removeWorktree(ctx, dir, false); err != nil {
			return err
		}
	}
	return os.RemoveAll(folder)
}

// ownedWorktrees checks that every entry of folder is Orchestrator's and that
// every worktree in it is clean, and returns the worktrees. Anything else
// returns ErrDirty.
func (w *Workspace) ownedWorktrees(ctx context.Context, folder string, entries []os.DirEntry) ([]string, error) {
	owned, err := readOwned(folder)
	if err != nil {
		return nil, err
	}
	var worktrees []string
	for _, entry := range entries {
		name := entry.Name()
		dir := filepath.Join(folder, name)
		switch {
		case owned.isBookkeeping(entry):
		case owned.Repos[name]:
			if !entry.IsDir() || !isWorktreeDir(dir) {
				return nil, errors.Errorf("%s is no longer the worktree Orchestrator placed: %w", dir, ErrDirty)
			}
			worktrees = append(worktrees, dir)
		case owned.Files[name] || name == attachmentsTop:
			// Everything below an entry Orchestrator made must be its too:
			// the agent may have written its own files inside it. The
			// attachments folder is Orchestrator's, the rest of its parent
			// only if recorded.
			if stray, err := owned.stray(folder, name); err != nil {
				return nil, err
			} else if stray != "" {
				return nil, errors.Errorf("%s was not put there by Orchestrator: %w", filepath.Join(folder, stray), ErrDirty)
			}
		default:
			return nil, errors.Errorf("%s was not put there by Orchestrator: %w", dir, ErrDirty)
		}
	}
	for _, dir := range worktrees {
		status, err := w.run(ctx, dir, "status", "--porcelain")
		if err != nil {
			return nil, errors.Errorf("%s: %w", dir, err)
		}
		if strings.TrimSpace(status) != "" {
			return nil, errors.Errorf("%s: %w", dir, ErrDirty)
		}
	}
	return worktrees, nil
}

// WriteReposFile writes content as folder's REPOS.md, replacing what is there
// in one step. See writeHomeFile.
func (w *Workspace) WriteReposFile(folder string, content []byte) error {
	return w.writeHomeFile(folder, ReposFile, reposFileTemp, content,
		func(o owned) bool { return o.ReposFile }, func(o *owned) { o.ReposFile = true })
}

// WriteObjectiveFile writes content as folder's OBJECTIVE.md, replacing what
// is there in one step. See writeHomeFile.
func (w *Workspace) WriteObjectiveFile(folder string, content []byte) error {
	return w.writeHomeFile(folder, ObjectiveFile, objectiveFileTemp, content,
		func(o owned) bool { return o.ObjectiveFile }, func(o *owned) { o.ObjectiveFile = true })
}

// writeHomeFile writes content as the file name in folder, replacing what is
// there in one step: it is written to a temporary file beside it (its name
// starting with temp), then renamed over it, so a reader never sees half a
// file. The folder is created if missing.
//
// Once the new file is in place, the folder's record notes that Orchestrator
// wrote it (mark), which is what makes Destroy treat it as Orchestrator's.
// The note is only ever set, after a write that succeeded, and never cleared:
// a write that fails or is cut short leaves it as it was, and concurrent
// writes can only add it. A stop between the rename and the note errs on the
// safe side: Destroy keeps the folder until the next write records it.
func (w *Workspace) writeHomeFile(folder, name, temp string, content []byte, marked func(owned) bool, mark func(*owned)) error {
	if err := w.inside(folder); err != nil {
		return err
	}
	if err := os.MkdirAll(folder, 0o750); err != nil {
		return errors.Errorf("create session folder: %w", err)
	}
	tmp, err := os.CreateTemp(folder, temp+"*")
	if err != nil {
		return errors.Errorf("write %s: %w", name, err)
	}
	tmpPath := tmp.Name()
	_, writeErr := tmp.Write(content)
	closeErr := tmp.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		_ = os.Remove(tmpPath)
		return errors.Errorf("write %s: %w", name, err)
	}
	if err := os.Rename(tmpPath, filepath.Join(folder, name)); err != nil {
		_ = os.Remove(tmpPath)
		return errors.Errorf("write %s: %w", name, err)
	}
	ledger, err := readOwned(folder)
	if err != nil {
		return err
	}
	if marked(ledger) {
		return nil
	}
	return updateOwned(folder, mark)
}

// Kept is a session folder DestroyBot left in place, and why.
type Kept struct {
	Folder string
	Err    error
}

// DestroyBot removes a bot's folder: every session folder in it, with their
// worktrees unregistered from the repos they came from. Like archiving a
// session it never forces: a session folder holding uncommitted changes, or
// one it cannot tear down cleanly, is kept and returned, and so is the bot
// folder around it. Committed work stays on each worker's branch.
func (w *Workspace) DestroyBot(ctx context.Context, bot string) ([]Kept, error) {
	dir, err := w.BotDir(bot)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var kept []Kept
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		folder := filepath.Join(dir, entry.Name())
		if err := w.Destroy(ctx, folder, false); err != nil {
			kept = append(kept, Kept{Folder: folder, Err: err})
		}
	}
	if len(kept) > 0 {
		return kept, nil
	}
	return nil, os.RemoveAll(dir)
}

// removeWorktree unregisters a worktree from its repo and deletes it. A
// worktree whose repo is gone is deleted from disk all the same.
func (w *Workspace) removeWorktree(ctx context.Context, dir string, force bool) error {
	repo, err := w.repoOf(ctx, dir)
	if err != nil {
		// The repo it came from is gone; there is nothing to unregister.
		if !force {
			return errors.Errorf("%s: %w", dir, err)
		}
		return os.RemoveAll(dir)
	}
	if !force {
		status, err := w.run(ctx, dir, "status", "--porcelain")
		if err != nil {
			return err
		}
		if strings.TrimSpace(status) != "" {
			return errors.Errorf("%s: %w", dir, ErrDirty)
		}
	}
	args := []string{"worktree", "remove", dir}
	if force {
		args = []string{"worktree", "remove", "--force", "--force", dir}
	}
	if _, err := w.run(ctx, repo, args...); err != nil {
		if !force {
			return err
		}
		if rmErr := os.RemoveAll(dir); rmErr != nil {
			return errors.Join(err, rmErr)
		}
		_, _ = w.run(ctx, repo, "worktree", "prune")
	}
	return nil
}

// repoOf is the main checkout a worktree belongs to.
func (w *Workspace) repoOf(ctx context.Context, dir string) (string, error) {
	common, err := w.commonDir(ctx, dir)
	if err != nil {
		return "", err
	}
	return filepath.Dir(common), nil
}

// commonDir is the git directory a checkout shares with every worktree of the
// same repository.
func (w *Workspace) commonDir(ctx context.Context, dir string) (string, error) {
	common, err := w.run(ctx, dir, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return "", err
	}
	return filepath.Clean(strings.TrimSpace(common)), nil
}

// isWorktreeOf reports whether dir is a worktree of the repository repo
// belongs to. repo may be the main checkout or one of its linked worktrees, so
// the two are compared by their shared git directory. A folder git cannot
// read is not one.
func (w *Workspace) isWorktreeOf(ctx context.Context, dir, repo string) bool {
	same, err := w.sameRepo(ctx, dir, repo)
	return err == nil && same
}

// sameRepo is isWorktreeOf that tells a confirmed mismatch from an identity it
// could not read: when either side's git directory cannot be resolved (a
// source checkout that is away, a cancelled probe) it returns the error.
func (w *Workspace) sameRepo(ctx context.Context, dir, repo string) (bool, error) {
	if !isWorktreeDir(dir) {
		return false, nil
	}
	owner, err := w.commonDir(ctx, dir)
	if err != nil {
		return false, errors.Errorf("read %s: %w", dir, err)
	}
	source, err := w.commonDir(ctx, repo)
	if err != nil {
		return false, errors.Errorf("read %s: %w", repo, err)
	}
	return samePath(owner, source), nil
}

// HasBranch reports whether repo has a local branch named branch. A worker's
// repos are the bot repos that have its branch. A repo git cannot read (moved,
// unmounted, locked) is an error, never "no branch": that would drop the repo
// from the worker as if it never worked there.
func (w *Workspace) HasBranch(ctx context.Context, repo, branch string) (bool, error) {
	if branch == "" {
		return false, nil
	}
	return w.branchExists(ctx, repo, branch)
}

// branchExists tells a missing branch (rev-parse --verify --quiet exits 1
// and says nothing) from a repo it could not read.
func (w *Workspace) branchExists(ctx context.Context, repo, branch string) (bool, error) {
	_, err := w.run(ctx, repo, "rev-parse", "--verify", "--quiet", "refs/heads/"+branch)
	if err == nil {
		return true, nil
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 {
		return false, nil
	}
	return false, errors.Errorf("check branch %s in %s: %w", branch, repo, err)
}

// CheckFolder refuses a session folder outside the root or reached through a
// symlink below it. Callers that write into a session folder themselves
// check it before their first write.
func (w *Workspace) CheckFolder(folder string) error { return w.inside(folder) }

// inside refuses a folder outside the root, so a bad id can never point
// a removal elsewhere. Agents work in these folders, so a folder (or a folder
// above it, up to the root) replaced by a symlink is refused too: it could
// lead a removal or a new worktree outside the root. The root itself may be
// reached through a symlink.
func (w *Workspace) inside(folder string) error {
	rel, err := filepath.Rel(w.root, filepath.Clean(folder))
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return errors.Errorf("%s is not inside %s", folder, w.root)
	}
	path := w.root
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		path = filepath.Join(path, part)
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.Errorf("%s is a symlink; bot folders must be real folders inside %s", path, w.root)
		}
	}
	return nil
}

func (w *Workspace) run(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := aoprocess.CommandContext(ctx, w.git, append([]string{"-C", dir}, args...)...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return "", errors.Errorf("git %s: %s", args[0], msg)
		}
		return "", errors.Errorf("git %s: %w", args[0], err)
	}
	return string(out), nil
}

// isWorktreeDir reports a linked worktree: its .git is a file, not a folder.
func isWorktreeDir(dir string) bool {
	info, err := os.Lstat(filepath.Join(dir, ".git"))
	return err == nil && info.Mode().IsRegular()
}

func checkName(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) || filepath.Base(name) != name {
		return errors.Errorf("invalid name %q", name)
	}
	return nil
}

// samePath compares two folders after resolving symlinks, so /tmp and
// /private/tmp on macOS match.
func samePath(a, b string) bool {
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	if errA != nil || errB != nil {
		return filepath.Clean(a) == filepath.Clean(b)
	}
	return ra == rb
}
