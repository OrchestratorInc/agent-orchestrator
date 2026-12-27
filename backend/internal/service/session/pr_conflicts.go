package session

import (
	"bytes"
	"context"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// maxConflictFiles caps the files named for one PR; the view lists a few and
// the banner says where to look, so a huge conflict does not flood the summary.
const maxConflictFiles = 50

// maxConflictProbes bounds each probe map; entries of PRs that moved on are
// never asked for again, so dropping them all at the bound is enough.
const maxConflictProbes = 256

// conflictMissRecheck bounds how long a head that was not found locally is
// believed missing. Linked worktrees share one object store, so a fetch in
// another worktree can bring the commit without moving any ref this one
// watches.
const conflictMissRecheck = 30 * time.Second

// conflictCache remembers conflict files by the two commits they were computed
// from. Both are immutable SHAs, so an entry never goes stale; a new push or a
// moved base is a new key.
//
// It also caches the two git lookups each read needs first, because the board
// reads every card's PRs at once: whether the head commit is local, and which
// commit the base branch names. A base, or a head not found, is kept only while
// the ref files git would read are unchanged, so a fetch or push that moves the
// base is seen on the next read.
type conflictCache struct {
	mu      sync.Mutex
	files   map[string][]string
	commits map[string]bool       // root \x00 sha: known to exist locally
	probes  map[string]probedBase // root \x00 target branch
	now     func() time.Time      // nil means time.Now
}

func (c *conflictCache) clock() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

// probedBase is what one read learned about a PR's base, valid while the
// repository's refs carry the same stamp.
type probedBase struct {
	stamp      string
	resolved   bool                 // the candidate refs were looked up under stamp
	sha        string               // what they named; "" when none resolved
	missingSHA map[string]time.Time // head commits git found missing under stamp, and when
}

func (c *conflictCache) get(key string) ([]string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	files, ok := c.files[key]
	return files, ok
}

func (c *conflictCache) put(key string, files []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.files == nil {
		c.files = map[string][]string{}
	}
	// A bounded memory is enough: the keys of PRs that moved on are never asked for again.
	if len(c.files) >= 256 {
		c.files = map[string][]string{}
	}
	c.files[key] = files
}

// headExists reports whether sha is a commit in root's repository. A found
// commit is cached for good; a miss under stamp for at most conflictMissRecheck.
func (c *conflictCache) headExists(ctx context.Context, root, target, stamp string, stamped bool, sha string) bool {
	commitKey := root + "\x00" + sha
	probeKey := root + "\x00" + target
	now := c.clock()
	c.mu.Lock()
	known := c.commits[commitKey]
	p, ok := c.probes[probeKey]
	checkedAt, seen := p.missingSHA[sha]
	missing := stamped && ok && p.stamp == stamp && seen && now.Sub(checkedAt) < conflictMissRecheck
	c.mu.Unlock()
	if known {
		return true
	}
	if missing {
		return false
	}
	exists, answered := probeCommit(ctx, root, sha)
	c.mu.Lock()
	defer c.mu.Unlock()
	if exists {
		if c.commits == nil || len(c.commits) >= maxConflictProbes {
			c.commits = map[string]bool{}
		}
		c.commits[commitKey] = true
		return true
	}
	if stamped && answered {
		p := c.probeLocked(probeKey, stamp)
		if p.missingSHA == nil {
			p.missingSHA = map[string]time.Time{}
		}
		p.missingSHA[sha] = now
		c.probes[probeKey] = p
	}
	return false
}

// baseSHA resolves the first candidate ref that names a commit, reusing the
// answer while root's refs carry the same stamp.
func (c *conflictCache) baseSHA(ctx context.Context, root, target, stamp string, stamped bool, candidates []string) string {
	probeKey := root + "\x00" + target
	if stamped {
		c.mu.Lock()
		p, ok := c.probes[probeKey]
		c.mu.Unlock()
		if ok && p.stamp == stamp && p.resolved {
			return p.sha
		}
	}
	sha := ""
	answered := true
	for _, candidate := range candidates {
		found, ok := probeRef(ctx, root, candidate)
		answered = answered && ok
		if found != "" {
			sha = found
			break
		}
	}
	if stamped && answered {
		c.mu.Lock()
		p := c.probeLocked(probeKey, stamp)
		p.resolved, p.sha = true, sha
		c.probes[probeKey] = p
		c.mu.Unlock()
	}
	return sha
}

// probeCommit reports whether rev names a commit in root's repository, and
// whether git answered at all. It asks `rev-parse --verify --quiet`, which
// exits 1 only when the name resolves to no commit; `cat-file -e` exits 128
// for a missing object and for a fatal error (a broken config) alike.
func probeCommit(ctx context.Context, root, rev string) (exists, answered bool) {
	sha, answered := probeRef(ctx, root, rev)
	return sha != "", answered
}

// probeRef resolves rev to a commit SHA, "" when git answers that it names
// none. Only exit status 1 is that answer; a failed start, a fatal error
// (exit 128) or a canceled read leaves answered false.
func probeRef(ctx context.Context, root, rev string) (sha string, answered bool) {
	cmd := offlineGitCommand(ctx, root, "rev-parse", "--verify", "--quiet", rev+"^{commit}")
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	err := cmd.Run()
	var exitErr *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return "", false
	case err == nil:
		return strings.TrimSpace(stdout.String()), true
	case errors.As(err, &exitErr) && exitErr.ExitCode() == 1:
		return "", true
	default:
		return "", false
	}
}

// probeLocked returns the entry for key under stamp, a fresh one when the refs
// have moved since it was written. The caller holds mu.
func (c *conflictCache) probeLocked(key, stamp string) probedBase {
	if c.probes == nil {
		c.probes = map[string]probedBase{}
	}
	p, ok := c.probes[key]
	if !ok || p.stamp != stamp {
		if !ok && len(c.probes) >= maxConflictProbes {
			c.probes = map[string]probedBase{}
		}
		p = probedBase{stamp: stamp}
	}
	return p
}

// refStamp fingerprints, without starting git, every file a lookup of the
// candidate refs (or of a commit brought by a fetch) could read: packed-refs,
// FETCH_HEAD and each loose ref the names could resolve to, by size,
// modification time and file identity. It reports false when root's
// repository layout cannot be read this way, such as reftable ref storage, or
// a file's identity cannot be read; then nothing is reused.
func refStamp(root string, candidates []string) (string, bool) {
	gitDir, commonDir, ok := repoGitDirs(root)
	if !ok {
		return "", false
	}
	if _, err := os.Stat(filepath.Join(commonDir, "reftable")); err == nil {
		return "", false
	}
	paths := []string{
		filepath.Join(commonDir, "packed-refs"),
		filepath.Join(commonDir, "FETCH_HEAD"),
		filepath.Join(gitDir, "FETCH_HEAD"),
	}
	for _, name := range candidates {
		// The places `git rev-parse <name>` looks, in gitrevisions(7) order.
		for _, ref := range []string{name, "refs/" + name, "refs/tags/" + name, "refs/heads/" + name, "refs/remotes/" + name, "refs/remotes/" + name + "/HEAD"} {
			paths = append(paths, filepath.Join(commonDir, filepath.FromSlash(ref)))
		}
	}
	var b strings.Builder
	for _, path := range paths {
		info, err := os.Stat(path)
		switch {
		case errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR):
			// ENOTDIR: a loose ref file sits where a deeper name would be a directory.
			b.WriteString("-;")
		case err != nil:
			return "", false
		default:
			id, ok := fileIdentity(path, info)
			if !ok {
				return "", false
			}
			b.WriteString(strconv.FormatInt(info.ModTime().UnixNano(), 36))
			b.WriteByte(':')
			b.WriteString(strconv.FormatInt(info.Size(), 36))
			b.WriteByte(':')
			b.WriteString(id)
			b.WriteByte(';')
		}
	}
	return b.String(), true
}

// repoGitDirs finds root's git directory and the common directory its refs
// live in, reading the .git file of a linked worktree instead of running git.
// root must be the top of the worktree.
func repoGitDirs(root string) (gitDir, commonDir string, ok bool) {
	dotGit := filepath.Join(root, ".git")
	info, err := os.Lstat(dotGit)
	if err != nil {
		return "", "", false
	}
	if info.IsDir() {
		return dotGit, dotGit, true
	}
	raw, err := os.ReadFile(dotGit)
	if err != nil {
		return "", "", false
	}
	gitDir, found := strings.CutPrefix(strings.TrimSpace(string(raw)), "gitdir:")
	if !found {
		return "", "", false
	}
	gitDir = strings.TrimSpace(gitDir)
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(root, gitDir)
	}
	commonDir = gitDir
	if raw, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		commonDir = strings.TrimSpace(string(raw))
		if !filepath.IsAbs(commonDir) {
			commonDir = filepath.Join(gitDir, commonDir)
		}
	}
	return filepath.Clean(gitDir), filepath.Clean(commonDir), true
}

// prConflictFiles names the files a PR's head conflicts with its base in, by
// merging the two in memory in the session's own repository. It reads local
// objects only: no provider call, and neither HEAD, the index nor the worktree
// is touched. It reports nothing when either side is not available locally,
// since an unknown answer must not read as "no conflicts".
func (s *Service) prConflictFiles(ctx context.Context, root string, pr domain.PullRequest) []string {
	if root == "" || pr.HeadSHA == "" {
		return nil
	}
	candidates := workspaceBaseRefCandidates(pr.TargetBranch)
	stamp, stamped := refStamp(root, candidates)
	if !s.conflicts.headExists(ctx, root, pr.TargetBranch, stamp, stamped, pr.HeadSHA) {
		return nil
	}
	baseSHA := s.conflicts.baseSHA(ctx, root, pr.TargetBranch, stamp, stamped, candidates)
	if baseSHA == "" {
		return nil
	}
	key := root + "\x00" + baseSHA + "\x00" + pr.HeadSHA
	if files, ok := s.conflicts.get(key); ok {
		return files
	}
	files, ok := gitMergeConflictFiles(ctx, root, baseSHA, pr.HeadSHA)
	if !ok {
		return nil
	}
	s.conflicts.put(key, files)
	return files
}

// gitMergeConflictFiles runs `git merge-tree --write-tree` for two commits. It
// exits 0 for a clean merge and 1 when files conflict, listing them after the
// result tree; anything else (an old git without --write-tree, a bad object) is
// "unknown", not "no conflicts".
func gitMergeConflictFiles(ctx context.Context, root, base, head string) ([]string, bool) {
	cmd := offlineGitCommand(ctx, root, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", base, head)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	err := cmd.Run()
	var exitErr *exec.ExitError
	switch {
	case err == nil:
		return []string{}, true
	case errors.As(err, &exitErr) && exitErr.ExitCode() == 1:
		// <tree>\0<path>\0<path>\0 ...
		parts := strings.Split(stdout.String(), "\x00")
		seen := map[string]bool{}
		files := []string{}
		for _, part := range parts[1:] {
			if part != "" && !seen[part] {
				seen[part] = true
				files = append(files, part)
			}
		}
		sort.Strings(files)
		if len(files) > maxConflictFiles {
			files = files[:maxConflictFiles]
		}
		return files, true
	default:
		return nil, false
	}
}

// offlineGitCommand is workspaceGitCommand that never fetches a partial clone's
// missing objects. GIT_NO_LAZY_FETCH needs git 2.45; older git gets no transport.
func offlineGitCommand(ctx context.Context, root string, args ...string) *exec.Cmd {
	cmd := workspaceGitCommand(ctx, root, args...)
	cmd.Env = append(cmd.Env, "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=none")
	return cmd
}
