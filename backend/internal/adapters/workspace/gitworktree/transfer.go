package gitworktree

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var _ ports.WorkspaceTransfer = (*Workspace)(nil)

// indexSuffix marks the ref that holds what was staged, beside the preserved ref.
const indexSuffix = "-index"

// movedRef holds the commit a branch was at when its session moved away from here.
func movedRef(branch string) string { return "refs/ao/moved/" + branch }

// unfinishedGit maps git's per-worktree state files to the operation in progress.
var unfinishedGit = []struct{ file, name string }{
	{"rebase-merge", "a rebase"}, {"rebase-apply", "a rebase"}, {"MERGE_HEAD", "a merge"},
	{"CHERRY_PICK_HEAD", "a cherry-pick"}, {"REVERT_HEAD", "a revert"}, {"BISECT_LOG", "a bisect"},
}

// checkMovable refuses work that a commit and the preserved tree cannot carry.
func (w *Workspace) checkMovable(ctx context.Context, path string) error {
	out, err := w.run(ctx, w.binary, "-C", path, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return err
	}
	gitDir := strings.TrimSpace(string(out))
	for _, each := range unfinishedGit {
		if _, err := os.Stat(filepath.Join(gitDir, each.file)); err == nil {
			return errors.Errorf("%w: %s", ports.ErrTransferGitBusy, each.name)
		}
	}
	unmerged, err := w.run(ctx, w.binary, "-C", path, "ls-files", "--unmerged", "-z")
	if err != nil {
		return err
	}
	if len(unmerged) > 0 {
		return errors.Errorf("%w: unresolved conflicts", ports.ErrTransferGitBusy)
	}
	status, err := w.run(ctx, w.binary, "-C", path, "status", "--porcelain", "-z", "--untracked-files=all")
	if err != nil {
		return err
	}
	for _, entry := range strings.Split(string(status), "\x00") {
		// git lists untracked files one by one; a name ending in / is a repository it will not enter.
		if dir, ok := strings.CutPrefix(entry, "?? "); ok && strings.HasSuffix(dir, "/") {
			return errors.Errorf("%w: %s", ports.ErrTransferNestedRepo, strings.TrimSuffix(dir, "/"))
		}
	}
	return w.checkSubmodules(ctx, path, gitDir)
}

// checkSubmodules refuses a submodule whose uncommitted changes or commits
// exist only in this checkout: the moved work records no more than its commit.
func (w *Workspace) checkSubmodules(ctx context.Context, path, gitDir string) error {
	if err := w.checkStoredSubmodules(ctx, filepath.Join(gitDir, "modules"), ""); err != nil {
		return err
	}
	entries, err := w.run(ctx, w.binary, "-C", path, "ls-files", "--stage", "-z")
	if err != nil {
		return err
	}
	for _, entry := range strings.Split(string(entries), "\x00") {
		name, ok := strings.CutPrefix(entry, "160000 ")
		if !ok {
			continue
		}
		object, name, _ := strings.Cut(name, "\t")
		staged, _, _ := strings.Cut(object, " ")
		dir := filepath.Join(path, filepath.FromSlash(name))
		link, err := os.Lstat(filepath.Join(dir, ".git"))
		if err != nil {
			// Without its git link, git reports nothing about the files in it.
			if files, err := os.ReadDir(dir); len(files) > 0 || (err != nil && !errors.Is(err, os.ErrNotExist)) {
				return errors.Errorf("%w: %s", ports.ErrTransferSubmodule, name)
			}
			continue // Not checked out.
		}
		status, err := w.run(ctx, w.binary, "-C", dir, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")
		if err != nil {
			return err
		}
		out, err := w.run(ctx, w.binary, "-C", dir, "rev-parse", "--absolute-git-dir")
		if err != nil {
			return err
		}
		subGitDir := strings.TrimSpace(string(out))
		hidden, err := w.hasHiddenEdits(ctx, dir)
		if err != nil {
			return err
		}
		if hidden || len(status) > 0 {
			return errors.Errorf("%w: %s", ports.ErrTransferSubmodule, name)
		}
		var tips []string
		// A staged commit that the submodule does not have was not made here.
		if _, err := w.run(ctx, w.binary, "-C", dir, "cat-file", "-e", staged+"^{commit}"); err == nil {
			tips = append(tips, staged)
		}
		if link.IsDir() {
			tips = append(tips, branchesAndStash...)
		}
		if w.hasUnpushed(ctx, subGitDir, tips...) {
			return errors.Errorf("%w: %s", ports.ErrTransferSubmodule, name)
		}
		if err := w.checkSubmodules(ctx, dir, subGitDir); err != nil {
			return err
		}
	}
	return nil
}

var branchesAndStash = []string{"--branches", "--glob=refs/stas[h]"}

func (w *Workspace) checkStoredSubmodules(ctx context.Context, dir, parent string) error {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name, stored := filepath.ToSlash(filepath.Join(parent, entry.Name())), filepath.Join(dir, entry.Name())
		if !entry.IsDir() {
			return errors.Errorf("%w: %s", ports.ErrTransferSubmodule, name)
		}
		if _, err := os.Lstat(filepath.Join(stored, "HEAD")); err == nil {
			if w.hasUnpushed(ctx, stored, branchesAndStash...) {
				return errors.Errorf("%w: %s", ports.ErrTransferSubmodule, name)
			}
			stored = filepath.Join(stored, "modules")
		}
		if err := w.checkStoredSubmodules(ctx, stored, name); err != nil {
			return err
		}
	}
	return nil
}

func (w *Workspace) hasUnpushed(ctx context.Context, gitDir string, tips ...string) bool {
	// A shallow clone lists the commits it fetched, which no remote branch here may hold.
	shallow, _ := os.ReadFile(filepath.Join(gitDir, "shallow"))
	var fetched bytes.Buffer
	for _, commit := range strings.Fields(string(shallow)) {
		fetched.WriteString("^" + commit + "\n")
	}
	args := append([]string{"-C", gitDir, "--git-dir=.", "--work-tree=.", "rev-list", "--max-count=1", "--stdin", "HEAD"}, tips...)
	unpushed, err := w.runInput(ctx, fetched.Bytes(), append(args, "--not", "--remotes", "--")...)
	return err != nil || len(unpushed) > 0
}

// stagedCommit records the index as a commit when it differs from HEAD, or "".
func (w *Workspace) stagedCommit(ctx context.Context, path, head string) (string, error) {
	tree, err := w.run(ctx, w.binary, "-C", path, "write-tree")
	if err != nil {
		return "", err
	}
	if headTree, err := w.revParse(ctx, path, head+"^{tree}"); err != nil || headTree == strings.TrimSpace(string(tree)) {
		return "", err
	}
	return w.commitTree(ctx, path, strings.TrimSpace(string(tree)), head, "staged changes")
}

func (w *Workspace) commitTree(ctx context.Context, path, tree, parent, message string) (string, error) {
	out, err := w.run(ctx, w.binary, "-C", path, "-c", "user.name=Orchestrator", "-c", "user.email=orchestrator@localhost",
		"commit-tree", tree, "-p", parent, "-m", message)
	return strings.TrimSpace(string(out)), err
}

var gitCredentials = regexp.MustCompile(`://[^/\s@]+@`)

// gitSaid is the end of a git command's output, without credentials in URLs.
func gitSaid(out []byte) string {
	lines := strings.Split(strings.TrimSpace(gitCredentials.ReplaceAllString(string(out), "://")), "\n")
	if len(lines) > 4 {
		lines = lines[len(lines)-4:]
	}
	text := strings.Join(lines, " ")
	if len(text) > 400 {
		text = text[:400]
	}
	return text
}

// CheckTransfer refuses a worktree a move cannot carry and names its checked-out branch.
func (w *Workspace) CheckTransfer(ctx context.Context, info ports.WorkspaceInfo) (string, error) {
	path, err := w.validateManagedPath(info.Path)
	if err != nil {
		return "", err
	}
	if err := w.checkMovable(ctx, path); err != nil {
		return "", err
	}
	out, err := w.run(ctx, w.binary, "-C", path, "symbolic-ref", "--quiet", "HEAD")
	branch, onBranch := strings.CutPrefix(strings.TrimSpace(string(out)), "refs/heads/")
	if err != nil || !onBranch || branch == "" {
		return "", ports.ErrDetachedHead
	}
	return branch, nil
}

// BundleTransfer writes to bundlePath what origin may not have of the
// worktree's work: the branch's unpushed commits and, at remotePreservedRef,
// the uncommitted work (preservedRef) with what is staged beside it. Nothing is
// written when origin has it all. It returns the branch head, and whether there
// was uncommitted work and a bundle.
func (w *Workspace) BundleTransfer(ctx context.Context, info ports.WorkspaceInfo, preservedRef, remotePreservedRef, bundlePath string) (head string, uncommitted, bundled bool, err error) {
	path, err := w.validateManagedPath(info.Path)
	if err != nil {
		return "", false, false, err
	}
	if !strings.HasPrefix(remotePreservedRef, "refs/ao/preserved/") {
		return "", false, false, errors.Errorf("gitworktree: invalid preserved ref %q", remotePreservedRef)
	}
	if branch, err := w.CheckTransfer(ctx, info); err != nil {
		return "", false, false, err
	} else if branch != info.Branch {
		return "", false, false, errors.Errorf("gitworktree: the folder switched from %s to %s during the move", info.Branch, branch)
	}
	if head, err = w.revParse(ctx, path, "HEAD"); err != nil {
		return "", false, false, err
	}
	staged, err := w.stagedCommit(ctx, path, head)
	if err != nil {
		return "", false, false, err
	}
	if preservedRef == "" && staged != "" {
		// A staged edit undone on disk: the files match HEAD, only the index differs.
		if preservedRef, err = w.commitTree(ctx, path, head+"^{tree}", head, "ao preserved"); err != nil {
			return "", false, false, err
		}
	}
	tips := []string{"refs/heads/" + info.Branch}
	defer func() {
		for _, ref := range tips[1:] {
			_, _ = w.run(ctx, w.binary, "-C", path, "update-ref", "-d", ref)
		}
	}()
	for ref, target := range map[string]string{remotePreservedRef: preservedRef, remotePreservedRef + indexSuffix: staged} {
		if target == "" {
			continue
		}
		if _, err := w.run(ctx, w.binary, "-C", path, "update-ref", ref, target); err != nil {
			return "", false, false, err
		}
		tips = append(tips, ref)
	}
	uncommitted = preservedRef != ""
	unpushed, err := w.run(ctx, w.binary, append(append([]string{"-C", path, "rev-list", "--count"}, tips...), "--not", "--remotes")...)
	if err != nil {
		return "", false, false, err
	}
	if strings.TrimSpace(string(unpushed)) == "0" {
		return head, uncommitted, false, nil
	}
	if err := w.refuseLFSFiles(ctx, path, tips); err != nil {
		return "", false, false, err
	}
	if out, err := w.run(ctx, w.binary, append(append([]string{"-C", path, "bundle", "create", "--quiet", bundlePath}, tips...), "--not", "--remotes")...); err != nil {
		return "", false, false, errors.Errorf("gitworktree: bundle: %w: %s", err, gitSaid(out))
	}
	return head, uncommitted, true, nil
}

// lfsPointer starts every Git LFS pointer file. A bundle carries the pointer
// and not the file, which the destination could not check out.
var lfsPointer = []byte("version https://git-lfs.github.com/spec/v1")

// refuseLFSFiles refuses work whose new files include Git LFS pointers.
func (w *Workspace) refuseLFSFiles(ctx context.Context, path string, tips []string) error {
	// Pointers are small; larger blobs are left out of the listing.
	objects, err := w.run(ctx, w.binary, append(append([]string{"-C", path, "rev-list", "--objects", "--no-object-names", "--filter=blob:limit=1024"}, tips...), "--not", "--remotes")...)
	if err != nil || len(objects) == 0 {
		return err
	}
	types, err := w.runInput(ctx, objects, "-C", path, "cat-file", "--batch-check=%(objecttype) %(objectname)")
	if err != nil {
		return err
	}
	var blobs bytes.Buffer
	for _, line := range strings.Split(string(types), "\n") {
		if name, ok := strings.CutPrefix(line, "blob "); ok {
			blobs.WriteString(name + "\n")
		}
	}
	if blobs.Len() == 0 {
		return nil
	}
	contents, err := w.runInput(ctx, blobs.Bytes(), "-C", path, "cat-file", "--batch")
	if err != nil {
		return err
	}
	if bytes.Contains(contents, lfsPointer) {
		return ports.ErrTransferLFS
	}
	return nil
}

func (w *Workspace) runInput(ctx context.Context, input []byte, args ...string) ([]byte, error) {
	cmd := aoprocess.CommandContext(ctx, w.binary, args...)
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if err != nil {
		return nil, errors.Errorf("gitworktree: git %s: %w", args[2], err)
	}
	return out, nil
}

// FetchTransfer brings a moved branch's head, and at remotePreservedRef its
// uncommitted work, into the repository: from bundlePath when set, and from
// origin for commits the bundle builds on, or for the head when there is no
// bundle.
func (w *Workspace) FetchTransfer(ctx context.Context, repoPath, branch, head, bundlePath, remotePreservedRef string) error {
	repo, err := physicalAbs(repoPath)
	if err != nil {
		return errors.Errorf("gitworktree: repo path: %w", err)
	}
	if err := w.validateBranch(ctx, repo, branch); err != nil {
		return err
	}
	if remotePreservedRef != "" && !strings.HasPrefix(remotePreservedRef, "refs/ao/preserved/") {
		return errors.Errorf("gitworktree: invalid preserved ref %q", remotePreservedRef)
	}
	fetchOrigin := func(what string) error {
		if out, err := w.run(ctx, w.binary, "-C", repo, "fetch", "--quiet", "origin"); err != nil {
			return errors.Errorf("%w: %s, and fetching origin failed: %s", ports.ErrTransferFetch, what, gitSaid(out))
		}
		return nil
	}
	if bundlePath != "" {
		if _, err := w.run(ctx, w.binary, "-C", repo, "bundle", "verify", "--quiet", bundlePath); err != nil {
			if err := fetchOrigin("the moved work builds on commits this computer does not have"); err != nil {
				return err
			}
			if out, err := w.run(ctx, w.binary, "-C", repo, "bundle", "verify", "--quiet", bundlePath); err != nil {
				return errors.Errorf("%w: neither this computer nor origin has the commits the moved work builds on: %s", ports.ErrTransferFetch, gitSaid(out))
			}
		}
		// The bundle carries the branch only when origin lacks its head. The
		// head lands in FETCH_HEAD; AlignTransferBranch then points the branch at it.
		var refspecs []string
		if heads, err := w.run(ctx, w.binary, "-C", repo, "bundle", "list-heads", bundlePath, "refs/heads/"+branch); err == nil && len(bytes.TrimSpace(heads)) > 0 {
			refspecs = append(refspecs, "refs/heads/"+branch)
		}
		if remotePreservedRef != "" {
			// The trailing * also takes the staged state's ref, which is not always there.
			refspecs = append(refspecs, "+"+remotePreservedRef+"*:"+remotePreservedRef+"*")
		}
		if len(refspecs) > 0 {
			if out, err := w.run(ctx, w.binary, append([]string{"-C", repo, "fetch", "--quiet", bundlePath}, refspecs...)...); err != nil {
				return errors.Errorf("%w: %s", ports.ErrTransferFetch, gitSaid(out))
			}
		}
	}
	if _, err := w.run(ctx, w.binary, "-C", repo, "cat-file", "-e", head+"^{commit}"); err == nil {
		return nil
	}
	if err := fetchOrigin("this computer does not have " + head); err != nil {
		return err
	}
	if _, err := w.run(ctx, w.binary, "-C", repo, "cat-file", "-e", head+"^{commit}"); err != nil {
		return errors.Errorf("%w: origin does not have %s", ports.ErrTransferFetch, head)
	}
	return nil
}

// AlignTransferBranch points the local branch at head when it is missing or
// behind head, or still at the commit its session moved away with. A local
// branch with other commits head lacks is left alone and returns
// ErrTransferBranchDiverged.
func (w *Workspace) AlignTransferBranch(ctx context.Context, repoPath, branch, head string) error {
	repo, err := physicalAbs(repoPath)
	if err != nil {
		return errors.Errorf("gitworktree: repo path: %w", err)
	}
	if err := w.validateBranch(ctx, repo, branch); err != nil {
		return err
	}
	unlock, err := repoTeardownLock(repo)
	if err != nil {
		return err
	}
	defer unlock()
	local := "refs/heads/" + branch
	exists, err := w.refExists(ctx, repo, local)
	if err != nil {
		return err
	}
	if !exists {
		_, err := w.run(ctx, w.binary, "-C", repo, "branch", "--no-track", branch, head)
		return err
	}
	current, err := w.revParse(ctx, repo, local)
	if err != nil || current == head {
		return err
	}
	if _, err := w.run(ctx, w.binary, "-C", repo, "merge-base", "--is-ancestor", current, head); err != nil {
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 {
			return err
		}
		// History rewritten elsewhere replaces the branch only if nothing was committed here since it left.
		if moved, err := w.revParse(ctx, repo, movedRef(branch)); err != nil || moved != current {
			return errors.Errorf("%w: %s", ports.ErrTransferBranchDiverged, branch)
		}
	}
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return err
	}
	if conflict, ok := findWorktreeByBranch(records, branch); ok {
		return errors.Errorf("%w: %q is checked out at %q", ErrBranchCheckedOutElsewhere, branch, conflict.Path)
	}
	if _, err = w.run(ctx, w.binary, "-C", repo, "update-ref", local, head, current); err != nil {
		return errors.Errorf("%w: %s: %w", ports.ErrTransferBranchDiverged, branch, err)
	}
	return nil
}

// RevParse resolves a ref in the repository.
func (w *Workspace) RevParse(ctx context.Context, repoPath, ref string) (string, error) {
	repo, err := physicalAbs(repoPath)
	if err != nil {
		return "", errors.Errorf("gitworktree: repo path: %w", err)
	}
	return w.revParse(ctx, repo, ref)
}

// ReleaseTransferBranch records the branch's commit at movedRef, then detaches
// HEAD in the worktree when it is still there, keeping its files.
func (w *Workspace) ReleaseTransferBranch(ctx context.Context, info ports.WorkspaceInfo, departure string) error {
	repo, err := w.repoPathForInfo(info)
	if err != nil {
		return err
	}
	if departure != "" {
		if out, err := w.run(ctx, w.binary, "-C", repo, "update-ref", movedRef(info.Branch), departure); err != nil {
			return errors.Errorf("gitworktree: record moved %s: %w: %s", info.Branch, err, strings.TrimSpace(string(out)))
		}
	}
	if _, err := os.Stat(info.Path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	path, err := w.validateManagedPath(info.Path)
	if err != nil {
		return err
	}
	if out, err := w.run(ctx, w.binary, "-C", path, "switch", "--detach"); err != nil {
		return errors.Errorf("gitworktree: detach %s: %w: %s", info.Branch, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// RestoreTransferIndex puts the index back as it was on the source, which
// ApplyPreserved leaves fully staged: to the staged state that came along, or
// to nothing staged.
func (w *Workspace) RestoreTransferIndex(ctx context.Context, info ports.WorkspaceInfo, remotePreservedRef string) error {
	path, err := w.validateManagedPath(info.Path)
	if err != nil {
		return err
	}
	staged := remotePreservedRef + indexSuffix
	exists, err := w.refExists(ctx, path, staged)
	if err != nil {
		return err
	}
	if !exists {
		if out, err := w.run(ctx, w.binary, "-C", path, "reset", "-q"); err != nil {
			return errors.Errorf("gitworktree: unstage moved work: %w: %s", err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	if out, err := w.run(ctx, w.binary, "-C", path, "read-tree", staged); err != nil {
		return errors.Errorf("gitworktree: restore staged work: %w: %s", err, strings.TrimSpace(string(out)))
	}
	_, _ = w.run(ctx, w.binary, "-C", path, "update-ref", "-d", staged)
	// Refresh the cached file stats; files that differ from the index report as such.
	_, _ = w.run(ctx, w.binary, "-C", path, "update-index", "-q", "--refresh")
	return nil
}
