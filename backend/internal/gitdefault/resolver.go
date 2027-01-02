// Package gitdefault resolves the branch a repository advertises as its
// default without consulting the currently checked-out branch.
package gitdefault

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"sort"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

const (
	defaultGitBinary             = "git"
	legacyDefaultBranch          = "main"
	legacyInitialCommitSubject   = "initial commit"
	legacyWorkspaceCommitSubject = "chore: initialize AO workspace root"
	// ManagedDefaultConfigKey records the branch AO selected when it initialized
	// a repository itself. It is intentionally repo-local and is only consulted
	// when the repository has no remote branches yet.
	ManagedDefaultConfigKey = "ao.defaultBranch"
)

// ErrUnresolved means Git exposes no authoritative default branch. Callers
// should ask the user to configure one rather than guessing from HEAD.
var ErrUnresolved = errors.New("git default branch is unresolved")

// Source describes the repository-level signal used for a resolution.
type Source string

const (
	// SourceLiveRemoteHead means the branch came from a live symbolic remote HEAD.
	SourceLiveRemoteHead Source = "live_remote_head"
	// SourceCachedRemoteHead means the branch came from the selected remote's cached HEAD.
	SourceCachedRemoteHead Source = "cached_remote_head"
	// SourceFallbackRemoteBranch means the remote HEAD was unavailable and the
	// branch came from the selected remote's fetched tracking refs (a single
	// tracking branch, or an unambiguous main/master tracking branch).
	SourceFallbackRemoteBranch Source = "fallback_remote_branch"
	// SourceAOInitialized means AO recorded the branch when it initialized the repository.
	SourceAOInitialized Source = "ao_initialized"
)

// Resolution is an authoritative branch plus the ref that can safely seed a
// new worktree. Remote is empty only for repositories initialized by AO.
type Resolution struct {
	Branch string
	Remote string
	Ref    string
	Source Source
}

// Runner executes Git. Supplying one keeps the resolver testable at the
// workspace boundary; nil uses a non-interactive OS command runner.
type Runner func(ctx context.Context, binary string, args ...string) ([]byte, error)

// Resolver owns remote selection, live remote-HEAD lookup, exact fetching, and
// cached fallback. Callers only choose the repository and time budget.
type Resolver struct {
	binary   string
	run      Runner
	lookPath func(string) (string, error)
}

// New returns a default-branch resolver. An empty binary uses git from PATH.
func New(binary string, run Runner) *Resolver {
	if strings.TrimSpace(binary) == "" {
		binary = defaultGitBinary
	}
	if run == nil {
		run = runCommand
	}
	return &Resolver{binary: binary, run: run, lookPath: exec.LookPath}
}

// UnbornCloneBranch returns an unborn source branch when only other worktrees or AO sessions have history.
func (r *Resolver) UnbornCloneBranch(ctx context.Context, repo string) string {
	head, err := r.run(ctx, r.binary, "-C", repo, "symbolic-ref", "--quiet", "HEAD")
	ref := strings.TrimSpace(string(head))
	branch, ok := strings.CutPrefix(ref, "refs/heads/")
	if err != nil || !ok || branch == "" || r.refExists(ctx, repo, ref) {
		return ""
	}
	refs, err := r.run(ctx, r.binary, "-C", repo, "for-each-ref", "--format=%(refname)%09%(worktreepath)")
	if err != nil {
		return ""
	}
	for _, line := range nonEmptyLines(string(refs)) {
		name, path, _ := strings.Cut(line, "\t")
		if strings.HasPrefix(name, "refs/ao/preserved/") {
			continue
		}
		local, ok := strings.CutPrefix(name, "refs/heads/")
		prefix, _, namespaced := strings.Cut(local, "/")
		sessionBranch := namespaced && contains(domain.SessionBranchPrefixes, prefix)
		if name == ref || !ok || (path == "" && !sessionBranch) {
			return ""
		}
	}
	origin, err := r.run(ctx, r.binary, "-C", repo, "remote", "get-url", "origin")
	if err != nil || strings.TrimSpace(string(origin)) == "" {
		return ""
	}
	return branch
}

// CheckUnbornClone verifies that Git can create a worktree before registration.
func (r *Resolver) CheckUnbornClone(ctx context.Context, repo string) error {
	refs, err := r.run(ctx, r.binary, "-C", repo, "for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes")
	if err != nil {
		return err
	}
	if len(refs) != 0 {
		remote, _, err := r.selectRemote(ctx, repo)
		if err != nil {
			return err
		}
		if _, ok := r.cachedRemoteHead(ctx, repo, remote); ok {
			return nil
		}
		if _, ok := r.fallbackRemoteBranch(ctx, repo, remote); ok {
			return nil
		}
		return errors.New("cannot resolve the default branch from the fetched branches")
	}
	if r.UnbornCloneBranch(ctx, repo) == "" {
		return errors.New("cannot resolve a starting branch for this checkout")
	}
	help, _ := r.run(ctx, r.binary, "-C", repo, "worktree", "add", "-h")
	if !strings.Contains(string(help), "--orphan") && !strings.Contains(string(help), "--[no-]orphan") {
		return errors.New("empty clones need Git with worktree add --orphan support (Git 2.42 or newer) on this machine")
	}
	return nil
}

// RecordInitialBranch records the branch AO is about to give its first commit.
// Call only while initializing an unborn repository; ordinary default-branch
// resolution must never infer a default from the current checkout.
func (r *Resolver) RecordInitialBranch(ctx context.Context, repo string) error {
	out, err := r.run(ctx, r.binary, "-C", repo, "symbolic-ref", "--quiet", "--short", "HEAD")
	if err != nil {
		return errors.Errorf("determine initial branch: %w", err)
	}
	branch := strings.TrimSpace(string(out))
	if branch == "" {
		return errors.New("determine initial branch: empty symbolic HEAD")
	}
	if _, err := r.run(ctx, r.binary, "-C", repo, "config", "--local", ManagedDefaultConfigKey, branch); err != nil {
		return errors.Errorf("record initial branch: %w", err)
	}
	return nil
}

// Inspect resolves from local, durable repository metadata only. It never
// contacts a remote, so it is suitable for project read models and registration.
func (r *Resolver) Inspect(ctx context.Context, repo string) (Resolution, error) {
	remote, remotes, err := r.selectRemote(ctx, repo)
	if err != nil {
		return Resolution{}, err
	}
	if len(remotes) == 0 {
		return r.resolveAOInitialized(ctx, repo)
	}
	if cached, ok := r.cachedRemoteHead(ctx, repo, remote); ok {
		return cached, nil
	}
	if initialized, ok := r.initializedBeforeFirstPush(ctx, repo, remote); ok {
		return initialized, nil
	}
	return Resolution{}, unresolvedf(
		"remote %q in repository %q has no cached HEAD", remote, repo,
	)
}

// FindCachedRemoteBranch returns a fetched branch from the repository's
// selected primary remote. It does not require that remote to advertise a
// symbolic HEAD, so callers can resume an explicitly requested remote branch
// even when the repository default itself is unavailable.
func (r *Resolver) FindCachedRemoteBranch(ctx context.Context, repo, branch string) (remote, ref string, ok bool, err error) {
	if err := r.validateBranch(ctx, repo, branch); err != nil {
		return "", "", false, err
	}
	remote, remotes, err := r.selectRemote(ctx, repo)
	if err != nil {
		return "", "", false, err
	}
	if len(remotes) == 0 {
		return "", "", false, nil
	}
	ref = remoteBranchRef(remote, branch)
	if !r.refExists(ctx, repo, ref) {
		return remote, ref, false, nil
	}
	return remote, ref, true, nil
}

// Resolve asks the selected remote for its symbolic HEAD, fetches that exact
// branch, and records the symbolic remote HEAD locally. If the live lookup or
// fetch is unavailable, it falls back to the same remote's cached HEAD. The
// remoteCtx bounds network work independently of local Git operations.
// An explicit followRemoteHEAD of never, create, or warn keeps an existing
// cached HEAD and skips that lookup.
func (r *Resolver) Resolve(ctx, remoteCtx context.Context, repo string) (Resolution, error) {
	remote, remotes, err := r.selectRemote(ctx, repo)
	if err != nil {
		return Resolution{}, err
	}
	if len(remotes) == 0 {
		return r.resolveAOInitialized(ctx, repo)
	}
	if remoteCtx == nil {
		remoteCtx = ctx
	}

	mode := r.remoteHeadMode(ctx, repo, remote)
	if mode != remoteHeadUpdate {
		if cached, ok := r.cachedRemoteHead(ctx, repo, remote); ok {
			return cached, nil
		}
	}

	branch, authArgs, liveErr := r.liveRemoteHeadWithAuth(ctx, remoteCtx, repo, remote)
	if liveErr == nil {
		if err := r.validateBranch(ctx, repo, branch); err != nil {
			liveErr = err
		} else {
			ref := remoteBranchRef(remote, branch)
			_, fetchErr := r.run(remoteCtx, r.binary, fetchBranchArgs(repo, remote, branch, authArgs...)...)
			if fetchErr == nil {
				if err := r.rememberRemoteHead(ctx, repo, remote, branch, mode); err != nil {
					return Resolution{}, err
				}
				return Resolution{Branch: branch, Remote: remote, Ref: ref, Source: SourceLiveRemoteHead}, nil
			}
			liveErr = errors.Errorf("fetch remote default %q from %q: %w", branch, remote, fetchErr)
			// The live lookup still authoritatively named the branch. If that
			// remote-tracking ref already exists, it is the best offline cache.
			if r.refExists(ctx, repo, ref) {
				if err := r.rememberRemoteHead(ctx, repo, remote, branch, mode); err != nil {
					return Resolution{}, err
				}
				return Resolution{Branch: branch, Remote: remote, Ref: ref, Source: SourceCachedRemoteHead}, nil
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return Resolution{}, err
	}
	if cached, ok := r.cachedRemoteHead(ctx, repo, remote); ok {
		return cached, nil
	}
	// A known live default must not be replaced by a local fallback merely
	// because fetching it failed.
	if branch == "" {
		if fallback, ok := r.fallbackRemoteBranch(ctx, repo, remote); ok {
			return fallback, nil
		}
		if initialized, ok := r.initializedBeforeFirstPush(ctx, repo, remote); ok {
			return initialized, nil
		}
	}
	if liveErr == nil {
		liveErr = errors.New("remote did not advertise a symbolic HEAD")
	}
	return Resolution{}, unresolvedf(
		"could not resolve remote %q HEAD for repository %q (%v)", remote, repo, liveErr,
	)
}

// RefreshRemoteHead asks the selected remote for its HEAD and records it as
// the cached remote HEAD that Inspect reads. It fetches that branch only when
// the cached HEAD names a different one (or none), which happens after the
// remote changes its default: a remote-tracking ref left from earlier may be
// stale. When the cached HEAD already names it, the caller refreshes the
// branch's commits itself, so the common case never downloads here.
// When followRemoteHEAD leaves an existing remote HEAD alone, this returns
// without fetching another branch or writing the ref.
func (r *Resolver) RefreshRemoteHead(ctx, remoteCtx context.Context, repo string) error {
	remote, remotes, err := r.selectRemote(ctx, repo)
	if err != nil {
		return err
	}
	if len(remotes) == 0 {
		return nil
	}
	if remoteCtx == nil {
		remoteCtx = ctx
	}
	mode := r.remoteHeadMode(ctx, repo, remote)
	if mode == remoteHeadNever {
		return nil
	}
	if mode == remoteHeadLeave && r.remoteHeadSymrefExists(ctx, repo, remote) {
		return nil
	}
	branch, authArgs, err := r.liveRemoteHeadWithAuth(ctx, remoteCtx, repo, remote)
	if err != nil {
		return err
	}
	if err := r.validateBranch(ctx, repo, branch); err != nil {
		return err
	}
	if cached, ok := r.cachedRemoteHead(ctx, repo, remote); !ok || cached.Branch != branch {
		if _, err := r.run(remoteCtx, r.binary, fetchBranchArgs(repo, remote, branch, authArgs...)...); err != nil {
			return errors.Errorf("fetch remote default %q from %q: %w", branch, remote, err)
		}
	}
	return r.rememberRemoteHead(ctx, repo, remote, branch, mode)
}

// An empty clone can have an AO-created initial commit before its first push.
// Keep remote HEAD authoritative once available, and never use this fallback
// when the selected remote already has fetched branches.
func (r *Resolver) initializedBeforeFirstPush(ctx context.Context, repo, remote string) (Resolution, bool) {
	out, err := r.run(ctx, r.binary, "-C", repo, "for-each-ref", "--format=%(refname)", "refs/remotes/"+remote+"/")
	if err != nil || strings.TrimSpace(string(out)) != "" {
		return Resolution{}, false
	}
	resolved, err := r.resolveAOInitialized(ctx, repo)
	return resolved, err == nil
}

func (r *Resolver) selectRemote(ctx context.Context, repo string) (string, []string, error) {
	out, err := r.run(ctx, r.binary, "-C", repo, "remote")
	if err != nil {
		return "", nil, errors.Errorf("list remotes for repository %q: %w", repo, err)
	}
	remotes := nonEmptyLines(string(out))
	sort.Strings(remotes)
	if len(remotes) == 0 {
		return "", remotes, nil
	}

	if out, err := r.run(ctx, r.binary, "-C", repo, "config", "--get", "checkout.defaultRemote"); err == nil {
		configured := strings.TrimSpace(string(out))
		if configured != "" {
			if contains(remotes, configured) {
				return configured, remotes, nil
			}
			return "", remotes, unresolvedf(
				"repository %q configures checkout.defaultRemote=%q, but available remotes are %s",
				repo, configured, strings.Join(remotes, ", "),
			)
		}
	}
	if contains(remotes, "origin") {
		return "origin", remotes, nil
	}
	if len(remotes) == 1 {
		return remotes[0], remotes, nil
	}
	return "", remotes, unresolvedf(
		"repository %q has multiple remotes (%s) and no primary remote; set checkout.defaultRemote or configure defaultBranch explicitly",
		repo, strings.Join(remotes, ", "),
	)
}

func (r *Resolver) liveRemoteHead(ctx context.Context, repo, remote string, extraGitArgs ...string) (string, error) {
	args := make([]string, 0, len(extraGitArgs)+7)
	args = append(args, "-C", repo)
	args = append(args, extraGitArgs...)
	args = append(args, "ls-remote", "--symref", "--", remote, "HEAD")
	out, err := r.run(ctx, r.binary, args...)
	if err != nil {
		return "", err
	}
	branch, err := parseRemoteHEAD(string(out))
	if err != nil {
		return "", err
	}
	return branch, nil
}

// liveRemoteHeadWithAuth queries the remote's symbolic HEAD. When a GitHub HTTPS
// remote fails due to missing non-interactive credentials (common on Linux where
// Git ships without a default credential helper) and `gh` is available on PATH,
// it retries once using `gh auth git-credential` and returns those git config
// args so a subsequent fetch uses the same helper.
func (r *Resolver) liveRemoteHeadWithAuth(ctx, remoteCtx context.Context, repo, remote string) (string, []string, error) {
	branch, err := r.liveRemoteHead(remoteCtx, repo, remote)
	if err == nil {
		return branch, nil, nil
	}
	if remoteCtx.Err() != nil || !gitAuthFailed(err) {
		return "", nil, err
	}
	if !r.isGitHubHTTPSRemote(ctx, repo, remote) || !r.hasGH() {
		return "", nil, err
	}
	authArgs := ghCredentialArgs()
	if retryBranch, retryErr := r.liveRemoteHead(remoteCtx, repo, remote, authArgs...); retryErr == nil {
		return retryBranch, authArgs, nil
	}
	return "", nil, err
}

func (r *Resolver) isGitHubHTTPSRemote(ctx context.Context, repo, remote string) bool {
	out, err := r.run(ctx, r.binary, "-C", repo, "remote", "get-url", "--", remote)
	if err != nil {
		return false
	}
	u, err := url.Parse(strings.TrimSpace(string(out)))
	if err != nil {
		return false
	}
	return strings.EqualFold(u.Scheme, "https") && strings.EqualFold(u.Hostname(), "github.com")
}

func (r *Resolver) hasGH() bool {
	if r.lookPath == nil {
		return false
	}
	_, err := r.lookPath("gh")
	return err == nil
}

func ghCredentialArgs() []string {
	return []string{"-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"}
}

// fallbackRemoteBranch resolves from already-fetched tracking refs under
// refs/remotes/<remote>/ when the live remote HEAD lookup failed and no cached
// remote HEAD exists. It returns a branch only when unambiguous:
//   - the remote has a single fetched tracking branch, or
//   - exactly one of main or master exists among the remote's tracking refs.
//
// It never reads the checked-out branch and never writes refs/remotes/<remote>/HEAD,
// so the next reachable live lookup still caches the remote's authoritative HEAD.
func (r *Resolver) fallbackRemoteBranch(ctx context.Context, repo, remote string) (Resolution, bool) {
	prefix := "refs/remotes/" + remote + "/"
	out, err := r.run(ctx, r.binary, "-C", repo, "for-each-ref", "--format=%(objecttype)\t%(*objecttype)\t%(refname)", prefix)
	if err != nil {
		return Resolution{}, false
	}
	headRef := remoteHeadRef(remote)
	var branches []string
	for _, line := range nonEmptyLines(string(out)) {
		parts := strings.SplitN(line, "\t", 3)
		if len(parts) != 3 {
			continue
		}
		objType, peeledType, ref := parts[0], parts[1], parts[2]
		if ref == headRef || (objType != "commit" && peeledType != "commit") {
			continue
		}
		branch := strings.TrimPrefix(ref, prefix)
		if branch == ref || strings.TrimSpace(branch) == "" {
			continue
		}
		branches = append(branches, branch)
	}
	var chosen string
	switch {
	case len(branches) == 1:
		chosen = branches[0]
	case len(branches) > 1:
		hasMain := contains(branches, "main")
		hasMaster := contains(branches, "master")
		if hasMain != hasMaster {
			if hasMain {
				chosen = "main"
			} else {
				chosen = "master"
			}
		}
	}
	if chosen == "" {
		return Resolution{}, false
	}
	ref := remoteBranchRef(remote, chosen)
	if err := r.validateBranch(ctx, repo, chosen); err != nil || !r.refExists(ctx, repo, ref) {
		return Resolution{}, false
	}
	return Resolution{Branch: chosen, Remote: remote, Ref: ref, Source: SourceFallbackRemoteBranch}, true
}

func (r *Resolver) cachedRemoteHead(ctx context.Context, repo, remote string) (Resolution, bool) {
	headRef := remoteHeadRef(remote)
	out, err := r.run(ctx, r.binary, "-C", repo, "symbolic-ref", "--quiet", headRef)
	if err != nil {
		return Resolution{}, false
	}
	target := strings.TrimSpace(string(out))
	prefix := "refs/remotes/" + remote + "/"
	branch := strings.TrimPrefix(target, prefix)
	if branch == target || strings.TrimSpace(branch) == "" {
		return Resolution{}, false
	}
	if err := r.validateBranch(ctx, repo, branch); err != nil || !r.refExists(ctx, repo, target) {
		return Resolution{}, false
	}
	return Resolution{Branch: branch, Remote: remote, Ref: target, Source: SourceCachedRemoteHead}, true
}

func (r *Resolver) resolveAOInitialized(ctx context.Context, repo string) (Resolution, error) {
	out, err := r.run(ctx, r.binary, "-C", repo, "config", "--local", "--get", ManagedDefaultConfigKey)
	branch := strings.TrimSpace(string(out))
	if err != nil || branch == "" {
		var ok bool
		branch, ok = r.legacyAOInitializedBranch(ctx, repo)
		if !ok {
			return Resolution{}, unresolvedf(
				"repository %q has no remote or Orchestrator-recorded default", repo,
			)
		}
		if _, err := r.run(ctx, r.binary, "-C", repo, "config", "--local", ManagedDefaultConfigKey, branch); err != nil {
			return Resolution{}, errors.Errorf("backfill %s for repository %q: %w", ManagedDefaultConfigKey, repo, err)
		}
	}
	if err := r.validateBranch(ctx, repo, branch); err != nil {
		return Resolution{}, unresolvedf("repository %q has invalid %s=%q", repo, ManagedDefaultConfigKey, branch)
	}
	ref := "refs/heads/" + branch
	if !r.refExists(ctx, repo, ref) {
		return Resolution{}, unresolvedf(
			"repository %q records %s=%q, but that local branch does not exist", repo, ManagedDefaultConfigKey, branch,
		)
	}
	return Resolution{Branch: branch, Ref: ref, Source: SourceAOInitialized}, nil
}

// legacyAOInitializedBranch recognizes the two initial commits written by AO
// before ManagedDefaultConfigKey existed. Both legacy creation paths selected
// main explicitly, so this is a compatibility backfill rather than a branch
// guess. User-created remoteless repositories remain unresolved.
func (r *Resolver) legacyAOInitializedBranch(ctx context.Context, repo string) (string, bool) {
	ref := "refs/heads/" + legacyDefaultBranch
	if !r.refExists(ctx, repo, ref) {
		return "", false
	}
	out, err := r.run(
		ctx,
		r.binary,
		"-C", repo,
		"log", "--max-parents=0", "--format=%an%x00%ae%x00%s", ref,
	)
	if err != nil {
		return "", false
	}
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Split(line, "\x00")
		if len(fields) != 3 {
			continue
		}
		name := strings.TrimSpace(fields[0])
		email := strings.TrimSpace(fields[1])
		subject := strings.TrimSpace(fields[2])
		if subject == legacyWorkspaceCommitSubject ||
			(subject == legacyInitialCommitSubject && name == "Agent Orchestrator" && email == "ao@example.com") {
			return legacyDefaultBranch, true
		}
	}
	return "", false
}

func (r *Resolver) validateBranch(ctx context.Context, repo, branch string) error {
	if _, err := r.run(ctx, r.binary, "-C", repo, "check-ref-format", "--branch", branch); err != nil {
		return errors.Errorf("invalid default branch %q: %w", branch, err)
	}
	return nil
}

func (r *Resolver) refExists(ctx context.Context, repo, ref string) bool {
	_, err := r.run(ctx, r.binary, "-C", repo, "rev-parse", "--verify", "--quiet", ref+"^{commit}")
	return err == nil
}

func (r *Resolver) setCachedRemoteHead(ctx context.Context, repo, remote, branch string) error {
	if _, err := r.run(ctx, r.binary, "-C", repo, "symbolic-ref", remoteHeadRef(remote), remoteBranchRef(remote, branch)); err != nil {
		return errors.Errorf("cache remote %q HEAD for repository %q: %w", remote, repo, err)
	}
	return nil
}

const (
	// remoteHeadUpdate records the server default. It is also the mode when
	// followRemoteHEAD is unset, so a repository that has not configured Git
	// still tracks that default.
	remoteHeadUpdate = "update"
	// remoteHeadLeave keeps an existing remote HEAD symref, including a
	// dangling one, and records a HEAD only when that symref is absent.
	// create, warn, and warn-if-not-* do this.
	remoteHeadLeave = "leave"
	// remoteHeadNever does not create or change the cached remote HEAD.
	remoteHeadNever = "never"
)

// remoteHeadMode reads remote.<name>.followRemoteHEAD, then
// fetch.followRemoteHEAD. Git's own default is create, which leaves an
// existing ref alone. An unset key is not that opt-out: Orchestrator still
// records the server default unless the repository says not to.
func (r *Resolver) remoteHeadMode(ctx context.Context, repo, remote string) string {
	value, ok := r.gitConfig(ctx, repo, "remote."+remote+".followRemoteHEAD")
	if !ok {
		value, ok = r.gitConfig(ctx, repo, "fetch.followRemoteHEAD")
	}
	if !ok {
		return remoteHeadUpdate
	}
	switch strings.ToLower(value) {
	case "never":
		return remoteHeadNever
	case "create", "warn":
		return remoteHeadLeave
	case "always":
		return remoteHeadUpdate
	default:
		if strings.HasPrefix(strings.ToLower(value), "warn-if-not-") {
			return remoteHeadLeave
		}
		return remoteHeadUpdate
	}
}

func (r *Resolver) gitConfig(ctx context.Context, repo, key string) (string, bool) {
	out, err := r.run(ctx, r.binary, "-C", repo, "config", "--get", key)
	if err != nil {
		return "", false
	}
	value := strings.TrimSuffix(string(out), "\n")
	return strings.TrimSuffix(value, "\r"), true
}

func (r *Resolver) remoteHeadSymrefExists(ctx context.Context, repo, remote string) bool {
	_, err := r.run(ctx, r.binary, "-C", repo, "symbolic-ref", "--quiet", remoteHeadRef(remote))
	return err == nil
}

func (r *Resolver) rememberRemoteHead(ctx context.Context, repo, remote, branch, mode string) error {
	switch mode {
	case remoteHeadNever:
		return nil
	case remoteHeadLeave:
		if r.remoteHeadSymrefExists(ctx, repo, remote) {
			return nil
		}
	}
	return r.setCachedRemoteHead(ctx, repo, remote, branch)
}

func parseRemoteHEAD(output string) (string, error) {
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[0] == "ref:" && fields[2] == "HEAD" {
			branch := strings.TrimPrefix(fields[1], "refs/heads/")
			if branch != fields[1] && branch != "" {
				return branch, nil
			}
		}
	}
	return "", errors.New("remote did not advertise a symbolic HEAD")
}

func fetchBranchArgs(repo, remote, branch string, extraGitArgs ...string) []string {
	refspec := "+refs/heads/" + branch + ":" + remoteBranchRef(remote, branch)
	args := make([]string, 0, len(extraGitArgs)+8)
	args = append(args, "-C", repo)
	args = append(args, extraGitArgs...)
	args = append(args, "fetch", "--no-tags", "--no-recurse-submodules", "--", remote, refspec)
	return args
}

func remoteHeadRef(remote string) string {
	return "refs/remotes/" + remote + "/HEAD"
}

func remoteBranchRef(remote, branch string) string {
	return "refs/remotes/" + remote + "/" + branch
}

func nonEmptyLines(value string) []string {
	var out []string
	for _, line := range strings.Split(value, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			out = append(out, line)
		}
	}
	return out
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func unresolvedf(format string, args ...any) error {
	return errors.Errorf("%w: %s", ErrUnresolved, fmt.Sprintf(format, args...))
}

func runCommand(ctx context.Context, binary string, args ...string) ([]byte, error) {
	cmd := aoprocess.CommandContext(ctx, binary, args...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=Never")
	out, err := cmd.CombinedOutput()
	if err != nil {
		return out, commandError{command: binary + " " + strings.Join(args, " "), output: strings.TrimSpace(string(out)), err: err}
	}
	return out, nil
}

// commandError is a failed git command. Its text names the command and its
// arguments, so git's own words are kept apart in output.
type commandError struct {
	command, output string
	err             error
}

func (e commandError) Error() string { return fmt.Sprintf("%s: %v: %s", e.command, e.err, e.output) }
func (e commandError) Unwrap() error { return e.err }

// gitAuthFailed reports whether git failed because it had no usable
// credentials and could not ask for them. It reads git's own output only: the
// command line can hold a repository path that looks like a message.
func gitAuthFailed(err error) bool {
	var command commandError
	if !errors.As(err, &command) {
		return false
	}
	text := strings.ToLower(command.output)
	for _, fragment := range []string{
		"authentication failed", "could not read username", "could not read password", "permission denied (publickey)",
		"terminal prompts disabled", "invalid username or password", "host key verification failed",
	} {
		if strings.Contains(text, fragment) {
			return true
		}
	}
	return false
}
