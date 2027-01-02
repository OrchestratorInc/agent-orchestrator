package sessionmove

import (
	"context"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Refusals a caller reports before anything moves.
var (
	ErrOperationInProgress = errors.New("a git operation is in progress")
	ErrDetachedHead        = errors.New("no branch is checked out")
	ErrNoCommits           = errors.New("the branch has no commits")
	ErrDirtySubmodule      = errors.New("a submodule has uncommitted changes")
)

const lfsPointerPrefix = "version https://git-lfs.github.com/spec/v1"

// WIPCommitSubject is the message of the commit a move makes of a worktree's
// uncommitted work. It names no machine, since the commit is pushed to
// origin, and it is fixed so that a retry makes the same commit.
const WIPCommitSubject = "WIP: uncommitted changes from a local session"

// CaptureOptions selects the worktree to capture.
type CaptureOptions struct {
	Worktree string
	// Exclude lists repo-relative paths that stay behind as they are in HEAD,
	// such as AO project symlinks or files the user chose not to move.
	Exclude       []string
	AllowDetached bool
}

// Capture is a session's code state: Base plus, when the worktree has
// uncommitted work, one WIP commit on top of it.
type Capture struct {
	Branch string
	Base   string
	// Commit is the WIP commit, or "" when the worktree matches Base.
	Commit  string
	Changes []Change
	// Submodules lists submodules checked out at a commit other than Base's.
	// The target can check them out only if that commit is on their remote.
	Submodules []string
	// Withheld lists secret environment files (IsSecretEnvFileName) with
	// changes the commit leaves out: an untracked or newly staged one, or local
	// edits to one Base has. They stay in this worktree and never reach origin.
	Withheld []string
}

// Tip is the commit the target's branch ends at.
func (c Capture) Tip() string {
	if c.Commit != "" {
		return c.Commit
	}
	return c.Base
}

// Change is one path the WIP commit changes relative to Base.
type Change struct {
	Path string
	// Status is git's raw diff status: 'A', 'M', 'D' or 'T' (type change).
	Status byte
	// Size is the captured blob's size; 0 for deletions and submodules.
	Size int64
	// Untracked marks an added file git did not track: one the user may not
	// know the move commits and pushes.
	Untracked bool
}

// CaptureWorktree records the worktree's uncommitted work, tracked and
// untracked but not ignored, as a commit on top of HEAD. The worktree, its
// index and its refs are left exactly as they were.
func CaptureWorktree(ctx context.Context, opts CaptureOptions) (Capture, error) {
	wt := opts.Worktree
	if _, err := gitLine(ctx, wt, "rev-parse", "--show-toplevel"); err != nil {
		return Capture{}, errors.Errorf("not a git worktree: %w", err)
	}
	if err := refuseOperation(ctx, wt); err != nil {
		return Capture{}, err
	}
	branch, err := gitLine(ctx, wt, "symbolic-ref", "-q", "--short", "HEAD")
	if err != nil {
		if !opts.AllowDetached {
			return Capture{}, ErrDetachedHead
		}
		branch = ""
	}
	base, err := gitLine(ctx, wt, "rev-parse", "-q", "--verify", "HEAD^{commit}")
	if err != nil {
		return Capture{}, ErrNoCommits
	}
	c := Capture{Branch: branch, Base: base}
	if c.Submodules, err = checkStatus(ctx, wt); err != nil {
		return Capture{}, err
	}
	untracked, err := untrackedPaths(ctx, wt)
	if err != nil {
		return Capture{}, err
	}

	index, cleanup, err := copyIndex(ctx, wt)
	if err != nil {
		return Capture{}, err
	}
	defer cleanup()
	env := []string{"GIT_INDEX_FILE=" + index}
	addArgs := []string{"-c", "core.splitIndex=false", "add", "-A"}
	if len(opts.Exclude) > 0 {
		addArgs = append(addArgs, "--")
		for _, p := range opts.Exclude {
			addArgs = append(addArgs, ":(exclude,literal)"+p)
		}
	}
	if _, err := runGit(ctx, wt, env, nil, addArgs...); err != nil {
		return Capture{}, err
	}
	if err := resetPaths(ctx, wt, env, base, opts.Exclude); err != nil {
		return Capture{}, err
	}
	if c.Withheld, err = withholdSecretEnvFiles(ctx, wt, env, base); err != nil {
		return Capture{}, err
	}
	tree, err := runGit(ctx, wt, env, nil, "write-tree")
	if err != nil {
		return Capture{}, err
	}
	tree = strings.TrimSpace(tree)
	baseTree, err := gitLine(ctx, wt, "rev-parse", base+"^{tree}")
	if err != nil {
		return Capture{}, err
	}
	if tree == baseTree {
		return c, nil
	}

	if c.Commit, err = commitWIP(ctx, wt, tree, base); err != nil {
		return Capture{}, err
	}
	if c.Changes, err = changes(ctx, wt, base, c.Commit); err != nil {
		return Capture{}, err
	}
	for i := range c.Changes {
		c.Changes[i].Untracked = c.Changes[i].Status == 'A' && untracked[c.Changes[i].Path]
	}
	return c, nil
}

// commitWIP commits tree on top of parents. The fixed message and the first parent's date make the
// commit repeatable: a retry after a push that origin took but this side could not confirm pushes the
// same commit again.
func commitWIP(ctx context.Context, wt, tree string, parents ...string) (string, error) {
	date, err := gitLine(ctx, wt, "show", "-s", "--format=%cd", "--date=raw", parents[0])
	if err != nil {
		return "", err
	}
	args := []string{"commit-tree", "-m", WIPCommitSubject}
	for _, parent := range parents {
		args = append(args, "-p", parent)
	}
	env := append(identityEnv(ctx, wt), "GIT_AUTHOR_DATE="+date, "GIT_COMMITTER_DATE="+date)
	commit, err := runGit(ctx, wt, env, nil, append(args, tree)...)
	return strings.TrimSpace(commit), err
}

// CaptureForPush is CaptureWorktree for a push to origin's branch. When an
// earlier move from here pushed the worktree's work and then ended, origin is
// ahead of the branch here by that work alone; the commit then follows it, so
// that origin takes the work as it is now.
func CaptureForPush(ctx context.Context, opts CaptureOptions) (Capture, error) {
	c, err := CaptureWorktree(ctx, opts)
	if err != nil || c.Branch == "" {
		return c, err
	}
	wt := opts.Worktree
	pushed, ok := resolveRef(ctx, wt, pushedRef(c.Branch))
	if !ok {
		return c, ctx.Err()
	}
	remote, err := originTip(ctx, wt, c.Branch)
	if err != nil {
		return Capture{}, err
	}
	if remote == "" || contains(ctx, wt, c.Tip(), remote) || !contains(ctx, wt, pushed, remote) {
		return c, ctx.Err()
	}
	tree, err := gitLine(ctx, wt, "rev-parse", c.Tip()+"^{tree}")
	if err != nil {
		return Capture{}, err
	}
	if on, err := gitLine(ctx, wt, "rev-parse", remote+"^{tree}", remote+"^1"); err == nil && on == tree+"\n"+c.Base {
		c.Commit = remote
		return c, nil
	}
	c.Commit, err = commitWIP(ctx, wt, tree, c.Base, remote)
	return c, err
}

// contains reports whether commit's history has ancestor, a commit that may be missing here.
func contains(ctx context.Context, wt, commit, ancestor string) bool {
	_, err := runGit(ctx, wt, nil, nil, "merge-base", "--is-ancestor", ancestor, commit)
	return err == nil
}

// secretEnvPathspecs select the files IsSecretEnvFileName may name, at any depth.
var secretEnvPathspecs = []string{"--", ":(top,glob)**/.env", ":(top,glob)**/.env.*"}

// withholdSecretEnvFiles takes secret environment files back out of the
// staged temp index, as AO Cloud's worker does for its own moves: one Base
// has returns to Base's entry, so its local edits stay out, and any other is
// removed. It returns those whose staged entry it changed.
func withholdSecretEnvFiles(ctx context.Context, wt string, env []string, base string) ([]string, error) {
	out, err := runGit(ctx, wt, env, nil, append([]string{"ls-files", "--stage", "-z"}, secretEnvPathspecs...)...)
	if err != nil {
		return nil, err
	}
	staged := map[string]string{}
	var paths []string
	for _, record := range strings.Split(out, "\x00") {
		meta, file, ok := strings.Cut(record, "\t")
		fields := strings.Fields(meta)
		if !ok || len(fields) != 3 || !IsSecretEnvFileName(path.Base(file)) {
			continue
		}
		if _, seen := staged[file]; !seen {
			paths = append(paths, file)
		}
		staged[file] = fields[0] + " " + fields[1]
	}
	if len(paths) == 0 {
		return nil, nil
	}
	committed := map[string]string{}
	tree, err := runGit(ctx, wt, nil, nil, append([]string{"ls-tree", "-r", "-z", "--full-tree", base, "--"}, paths...)...)
	if err != nil {
		return nil, err
	}
	for _, entry := range strings.Split(tree, "\x00") {
		// "<mode> blob <object>\t<path>"
		meta, file, ok := strings.Cut(entry, "\t")
		if fields := strings.Fields(meta); ok && len(fields) == 3 {
			committed[file] = fields[0] + " " + fields[2]
		}
	}
	var withheld []string
	for _, file := range paths {
		if committed[file] != staged[file] {
			withheld = append(withheld, file)
		}
	}
	if len(withheld) == 0 {
		return nil, nil
	}
	sort.Strings(withheld)
	return withheld, resetPaths(ctx, wt, env, base, withheld)
}

// IsSecretEnvFileName reports whether a file's base name is a secret
// environment file a move never pushes: .env, or .env.<name> such as
// .env.local or .env.production.local, but not a template ending in
// .example, .sample or .template. It is AO Cloud's rule
// (workerexec.IsSecretEnvFileName), so both directions leave the same files.
func IsSecretEnvFileName(name string) bool {
	suffix, ok := strings.CutPrefix(name, ".env")
	if !ok || strings.IndexFunc(name, func(r rune) bool { return !isSecretNameRune(r) }) >= 0 {
		return false
	}
	if suffix == "" {
		return true
	}
	if suffix[0] != '.' || len(suffix) == 1 {
		return false
	}
	return suffix != ".example" && suffix != ".sample" && suffix != ".template"
}

func isSecretNameRune(r rune) bool {
	return r == '_' || r == '-' || r == '.' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9'
}

// untrackedPaths lists the worktree's untracked files that are not ignored,
// read from the real index without writing it.
func untrackedPaths(ctx context.Context, wt string) (map[string]bool, error) {
	out, err := runGit(ctx, wt, nil, nil, "ls-files", "-z", "--others", "--exclude-standard", "--full-name")
	if err != nil {
		return nil, err
	}
	paths := map[string]bool{}
	for _, p := range strings.Split(out, "\x00") {
		if p != "" {
			paths[p] = true
		}
	}
	return paths, nil
}

// refuseOperation stops a capture in the middle of a merge, rebase,
// cherry-pick or revert: the capture would keep one parent and drop that state.
// Each marker is one Git path. A separate Git directory can contain a newline,
// so the paths cannot be split apart on newlines.
func refuseOperation(ctx context.Context, wt string) error {
	for _, name := range []string{"MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"} {
		out, err := runGit(ctx, wt, nil, nil, "rev-parse", "--git-path", name)
		if err != nil {
			return err
		}
		p := strings.TrimSuffix(strings.TrimSuffix(out, "\n"), "\r")
		if !filepath.IsAbs(p) {
			p = filepath.Join(wt, p)
		}
		if _, err := os.Stat(p); err == nil {
			return errors.Errorf("%w: %s exists", ErrOperationInProgress, name)
		}
	}
	return nil
}

// checkStatus refuses unresolved conflicts and dirty submodules, and returns
// submodules whose checked-out commit moved.
func checkStatus(ctx context.Context, wt string) ([]string, error) {
	out, err := runGit(ctx, wt, nil, nil, "status", "--porcelain=v2", "-z", "--untracked-files=no", "--ignore-submodules=none")
	if err != nil {
		return nil, err
	}
	var moved []string
	fields := strings.Split(out, "\x00")
	for i := 0; i < len(fields); i++ {
		f := fields[i]
		if f == "" {
			continue
		}
		parts := strings.SplitN(f, " ", 9)
		switch f[0] {
		case 'u':
			return nil, errors.Errorf("%w: unresolved conflict in %s", ErrOperationInProgress, lastField(f, 11))
		case '2':
			i++ // a rename record is followed by its original path
			parts = strings.SplitN(f, " ", 10)
		case '1':
		default:
			continue
		}
		if len(parts) < 9 || !strings.HasPrefix(parts[2], "S") || len(parts[2]) != 4 {
			continue
		}
		sub, subPath := parts[2], parts[len(parts)-1]
		if sub[2] == 'M' || sub[3] == 'U' {
			return nil, errors.Errorf("%w: %s", ErrDirtySubmodule, subPath)
		}
		if sub[1] == 'C' {
			moved = append(moved, subPath)
		}
	}
	return moved, nil
}

func lastField(record string, n int) string {
	parts := strings.SplitN(record, " ", n)
	return parts[len(parts)-1]
}

// copyIndex copies the real index to a temp file. Starting from it keeps the
// stat cache (only changed files are re-read) and the skip-worktree bits, so a
// sparse checkout's absent files are not captured as deletions.
func copyIndex(ctx context.Context, wt string) (string, func(), error) {
	indexPath, err := indexFile(ctx, wt)
	if err != nil {
		return "", nil, err
	}
	tmp, err := os.CreateTemp("", "ao-move-index-*")
	if err != nil {
		return "", nil, err
	}
	indexCopy := tmp.Name()
	cleanup := func() { _ = os.Remove(indexCopy) }
	err = copyIndexTo(tmp, indexPath)
	if errors.Is(err, os.ErrNotExist) {
		err = os.Remove(indexCopy) // git creates a missing index
	}
	if err != nil {
		cleanup()
		return "", nil, err
	}
	return indexCopy, cleanup, nil
}

func indexFile(ctx context.Context, wt string) (string, error) {
	index, err := gitLine(ctx, wt, "rev-parse", "--git-path", "index")
	if err == nil && !filepath.IsAbs(index) {
		index = filepath.Join(wt, index)
	}
	return index, err
}

// copyIndexTo writes the index at from to file, which it closes, and keeps its
// time: git rereads only the files changed since then.
func copyIndexTo(file *os.File, from string) error {
	info, err := os.Stat(from)
	if err == nil {
		var data []byte
		if data, err = os.ReadFile(from); err == nil {
			_, err = file.Write(data)
		}
	}
	if cerr := file.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Chtimes(file.Name(), info.ModTime(), info.ModTime())
}

// resetPaths puts excluded paths back to base in the temp index, which also
// drops anything the user had staged for them.
func resetPaths(ctx context.Context, wt string, env []string, base string, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	rm := []string{"rm", "-r", "--cached", "-q", "--ignore-unmatch", "--"}
	for _, p := range paths {
		rm = append(rm, ":(literal)"+p)
	}
	if _, err := runGit(ctx, wt, env, nil, rm...); err != nil {
		return err
	}
	entries, err := runGit(ctx, wt, nil, nil, append([]string{"ls-tree", "-r", "-z", "--full-tree", base, "--"}, paths...)...)
	if err != nil || entries == "" {
		return err
	}
	_, err = runGit(ctx, wt, env, strings.NewReader(entries), "update-index", "-z", "--index-info")
	return err
}

// identityEnv falls back to an AO identity when the repo has none, so a
// machine without user.name and user.email can still move its work.
func identityEnv(ctx context.Context, wt string) []string {
	if _, err := runGit(ctx, wt, nil, nil, "var", "GIT_COMMITTER_IDENT"); err == nil {
		if _, err := runGit(ctx, wt, nil, nil, "var", "GIT_AUTHOR_IDENT"); err == nil {
			return nil
		}
	}
	return []string{
		"GIT_AUTHOR_NAME=AO", "GIT_AUTHOR_EMAIL=ao@localhost",
		"GIT_COMMITTER_NAME=AO", "GIT_COMMITTER_EMAIL=ao@localhost",
	}
}

// changes lists what commit changes relative to base, with blob sizes.
func changes(ctx context.Context, wt, base, commit string) ([]Change, error) {
	out, err := runGit(ctx, wt, nil, nil, "diff-tree", "-r", "-z", "--no-renames", "--raw", base, commit)
	if err != nil {
		return nil, err
	}
	fields := strings.Split(strings.TrimRight(out, "\x00"), "\x00")
	var list []Change
	var ids []string
	var blobIdx []int
	for i := 0; i+1 < len(fields); i += 2 {
		meta := strings.Fields(strings.TrimPrefix(fields[i], ":"))
		if len(meta) != 5 {
			return nil, errors.Errorf("diff-tree record %q", fields[i])
		}
		ch := Change{Path: fields[i+1], Status: meta[4][0]}
		if ch.Status != 'D' && meta[1] != "160000" {
			ids = append(ids, meta[3])
			blobIdx = append(blobIdx, len(list))
		}
		list = append(list, ch)
	}
	sizes, err := objectSizes(ctx, wt, ids)
	if err != nil {
		return nil, err
	}
	for i, idx := range blobIdx {
		list[idx].Size = sizes[i]
	}
	return list, nil
}
