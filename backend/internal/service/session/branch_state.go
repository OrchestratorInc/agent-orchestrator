package session

import (
	"cmp"
	"context"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// branchStateWriter is the narrow store write for observed branch facts.
type branchStateWriter interface {
	SetSessionBranchState(ctx context.Context, id domain.SessionID, state domain.SessionBranchState) (bool, error)
}

// defaultBranchRemote is the remote preferred for a branch's pushed state when
// git names no push remote for it and the branch is on several remotes.
const defaultBranchRemote = "origin"

type branchTarget struct {
	rec       domain.SessionRecord
	commonDir string // the repository's common git dir, keying its remote cache
	branch    string // empty on a detached HEAD
	head      string // detached HEAD commit
	baseRefs  []string
	baseSHA   string
	// pr is the session PR the Files tab compares against, when there is one.
	// Its target branch is the base the provider counts the PR against, so it
	// outranks the session's recorded base, which can be a stale fork's.
	pr    domain.PullRequest
	hasPR bool
	// prRef is the PR target's remote-tracking ref in the PR's own
	// repository, such as "refs/remotes/upstream/main". Empty when no remote
	// of the checkout points at that repository.
	prRef string
	// remotesUnread marks a PR target whose repository's remotes could not be
	// read this pass. Its base is unknown, so the pass leaves its last facts.
	remotesUnread bool
}

// branchRemoteURLs is one worktree's effective remote URLs by remote name,
// kept with the branch it was read on (a conditional include can depend on
// it), every config file git read to answer, included files among them, and
// those files' stats when they were read.
type branchRemoteURLs struct {
	branch string
	files  []string
	stamp  string
	urls   map[string]string
}

// ReconcileBranchStates refreshes every live session's persisted branch facts.
// It runs on the SCM observer's tick: one git for-each-ref per repository reads
// every session's branch, remote, and base tips, and git counts commits only
// for sessions whose tips moved since the last pass.
func (s *Service) ReconcileBranchStates(ctx context.Context) error {
	writer, ok := s.store.(branchStateWriter)
	if !ok {
		return nil
	}
	// Serialized from the record read on, so a pass can never compare with, or
	// persist over, what an overlapping pass on the same session just wrote.
	s.branchStateMu.Lock()
	defer s.branchStateMu.Unlock()
	recs, err := s.store.ListLiveSessions(ctx)
	if err != nil {
		return err
	}
	return s.reconcileBranchStates(ctx, writer, recs, true)
}

// ReconcileSessionBranchState is the single-session pass a workspace watch
// runs when it sees a change.
func (s *Service) ReconcileSessionBranchState(ctx context.Context, id domain.SessionID) error {
	writer, ok := s.store.(branchStateWriter)
	if !ok {
		return nil
	}
	s.branchStateMu.Lock()
	defer s.branchStateMu.Unlock()
	rec, found, err := s.store.GetSession(ctx, id)
	if err != nil || !found {
		return err
	}
	return s.reconcileBranchStates(ctx, writer, []domain.SessionRecord{rec}, false)
}

// reconcileBranchStates runs with branchStateMu held.
func (s *Service) reconcileBranchStates(ctx context.Context, writer branchStateWriter, recs []domain.SessionRecord, full bool) error {
	if s.branchTips == nil {
		s.branchTips = map[domain.SessionID]string{}
	}
	if s.branchMissingBases == nil {
		s.branchMissingBases = map[domain.SessionID]string{}
	}
	if s.branchUnknownMerges == nil {
		s.branchUnknownMerges = map[domain.SessionID]time.Time{}
	}

	type projectLookup struct {
		rec domain.ProjectRecord
		ok  bool
	}
	projects := map[domain.ProjectID]projectLookup{}
	repos := map[string][]branchTarget{}
	live := map[domain.SessionID]bool{}
	for _, rec := range recs {
		if rec.IsTerminated || rec.Kind == domain.KindSubagent || rec.Metadata.WorkspacePath == "" || isStandaloneScratchWorkspace(rec) {
			continue
		}
		live[rec.ID] = true
		project, seen := projects[rec.ProjectID]
		if !seen {
			p, ok, err := s.sessionProject(ctx, rec)
			if err != nil {
				return err
			}
			project = projectLookup{rec: p, ok: ok}
			projects[rec.ProjectID] = project
		}
		if project.ok && project.rec.Kind.WithDefault() == domain.ProjectKindWorkspace {
			continue
		}
		commonDir, _, branch, head, ok := readGitHead(rec.Metadata.WorkspacePath)
		if !ok {
			continue
		}
		defaultBranch := defaultBranchForProject(project.rec, project.ok)
		target := branchTarget{
			rec:       rec,
			commonDir: commonDir,
			branch:    branch,
			head:      head,
			baseRefs:  branchBaseRefs(rec.Metadata.DiffBaseRef, defaultBranch),
			baseSHA:   strings.TrimSpace(rec.Metadata.DiffBaseSHA),
		}
		// A failed PR read leaves this session on its recorded base rather
		// than stopping every other session's refresh.
		if prs, err := s.workspaceComparePRs(ctx, rec.ID); err == nil {
			if pr, ok := selectWorkspaceComparePR(prs, defaultBranch); ok && strings.TrimSpace(pr.TargetBranch) != "" {
				target.pr, target.hasPR = pr, true
			}
		}
		repos[commonDir] = append(repos[commonDir], target)
	}
	if full {
		for id := range s.branchTips {
			if !live[id] {
				delete(s.branchTips, id)
				delete(s.branchMissingBases, id)
			}
		}
		for id := range s.branchUnknownMerges {
			if !live[id] {
				delete(s.branchUnknownMerges, id)
			}
		}
	}

	if s.branchRemotes == nil {
		s.branchRemotes = map[string]branchRemoteURLs{}
	}
	for commonDir, targets := range repos {
		s.attachPRRefs(ctx, commonDir, targets)
		tips, ok := readRefTips(ctx, targets)
		if !ok {
			continue
		}
		for _, target := range targets {
			if target.remotesUnread {
				// A failed read is not "no matching remote": keep the last
				// facts, and leave the fingerprint so the next pass retries.
				continue
			}
			if err := s.reconcileBranchTarget(ctx, writer, target, tips); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Service) reconcileBranchTarget(ctx context.Context, writer branchStateWriter, target branchTarget, tips refTips) error {
	local := target.head
	remote, remoteName, remoteRef := "", "", ""
	if target.branch != "" {
		local = tips.shas["refs/heads/"+target.branch]
		remotes := func() (map[string]string, bool) {
			return s.repoRemoteURLs(ctx, target.commonDir, target.rec.Metadata.WorkspacePath)
		}
		var ok bool
		if remoteName, remoteRef, ok = branchRemoteRef(target.branch, local, tips, remotes); !ok {
			// The remotes could not be read, so which one has the branch is
			// unknown: keep the last facts and leave the fingerprint to retry.
			return nil
		}
		remote = tips.shas[remoteRef]
	}
	if local == "" {
		return nil // unborn branch
	}
	base := target.baseSHA
	baseRef := ""
	for _, ref := range target.baseRefs {
		if sha := tips.shas[ref]; sha != "" {
			base, baseRef = sha, ref
			break
		}
	}
	prTip := ""
	if target.prRef != "" {
		prTip = tips.shas[target.prRef]
	}
	rec := target.rec
	// The PR's facts are part of the fingerprint: a provider base update or a
	// fetch of the PR's target moves the count without any session ref moving.
	fingerprint := target.branch + " " + local + " " + remoteRef + " " + remote + " " + base + " " + baseRef +
		" " + target.pr.TargetBranch + " " + target.pr.BaseSHA + " " + target.prRef + " " + prTip
	root := rec.Metadata.WorkspacePath
	if rec.BranchState != nil && s.branchTips[rec.ID] == fingerprint {
		// A provider snapshot that was not local can arrive without any ref
		// this pass reads moving, such as the PR files view fetching it into
		// refs/ao/pr. Only that one object is rechecked; a snapshot already
		// resolved keeps the idle pass free of git processes.
		// A merge that could not decide is retried at most once per
		// conflictMissRecheck, since a git without merge-tree never decides.
		missing := s.branchMissingBases[rec.ID]
		unknownAt, mergeUnknown := s.branchUnknownMerges[rec.ID]
		recheck := mergeUnknown && s.now().Sub(unknownAt) >= conflictMissRecheck
		if !recheck && missing != "" {
			recheck, _ = gitPRBaseCommitExists(ctx, root, missing)
		}
		if !recheck {
			return nil
		}
	}

	prBaseName, missingSnapshot := "", ""
	if target.hasPR {
		sha, ref, ok, snapshotMissing, known := prBranchBase(ctx, root, target.pr, target.prRef, prTip)
		if !known {
			// Git could not determine the base: write nothing and keep the
			// fingerprint, so the next pass decides again.
			return nil
		}
		if ok {
			base, baseRef = sha, ref
			prBaseName = strings.TrimSpace(target.pr.TargetBranch)
		}
		if snapshotMissing {
			missingSnapshot = strings.TrimSpace(target.pr.BaseSHA)
		}
	}
	state := domain.SessionBranchState{Branch: target.branch, Head: local}
	mergeUnknown := false
	switch {
	case base != "" && baseRef != "":
		// One call counts both sides, so reading how far behind the base the
		// branch is costs no extra git process.
		ahead, behind, ok := gitLeftRightCount(ctx, root, local, base)
		if !ok {
			// A failed read is not evidence that nothing was committed.
			return nil
		}
		state.Commits, state.Behind = ahead, behind
		name, display := branchBaseNames(baseRef)
		state.Base, state.BaseRef = cmp.Or(prBaseName, name), display
		// Both sides must have moved since they split for a merge to conflict.
		// merge-tree needs git 2.38; an older git leaves conflicts unreported
		// rather than dropping the other facts. The tips fingerprint above keeps
		// this to one in-memory merge per new commit on either side.
		if ahead > 0 && behind > 0 {
			files, ok := gitMergeConflictFiles(ctx, root, base, local)
			state.Conflicts = ok && len(files) > 0
			mergeUnknown = !ok
			if mergeUnknown {
				s.branchUnknownMerges[rec.ID] = s.now()
			}
		}
	case base != "":
		// Only a recorded commit: there is no base branch to be behind.
		commits, ok := gitRevListCount(ctx, root, base+".."+local)
		if !ok {
			return nil
		}
		state.Commits = commits
	}
	switch remote {
	case "":
		state.Unpushed = state.Commits
	case local:
		state.RemoteBranch = remoteName + "/" + target.branch
		state.RemoteHead = remote
	default:
		// One call counts both sides: the commits still to push, and the
		// commits the remote branch has that the local one lacks (someone else
		// pushed, or the remote was force-moved), which a plain push would be
		// refused for or would overwrite.
		unpushed, remoteAhead, ok := gitLeftRightCount(ctx, root, local, remote)
		if !ok {
			return nil
		}
		state.RemoteBranch = remoteName + "/" + target.branch
		state.RemoteHead = remote
		state.Unpushed = unpushed
		state.RemoteAhead = remoteAhead
	}
	if rec.BranchState == nil || *rec.BranchState != state {
		if _, err := writer.SetSessionBranchState(ctx, rec.ID, state); err != nil {
			return err
		}
	}
	s.branchTips[rec.ID] = fingerprint
	if missingSnapshot != "" {
		s.branchMissingBases[rec.ID] = missingSnapshot
	} else {
		delete(s.branchMissingBases, rec.ID)
	}
	if !mergeUnknown {
		delete(s.branchUnknownMerges, rec.ID)
	}
	return nil
}

// refTips is one repository's ref tips, read by readRefTips.
type refTips struct {
	// shas maps each listed ref to its commit.
	shas map[string]string
	// pushRemotes maps a local branch ref to the remote git pushes it to, when
	// git config names one (branch.<name>.pushRemote, remote.pushDefault, or
	// branch.<name>.remote).
	pushRemotes map[string]string
}

// readRefTips lists the branch, remote, and base tips of every target in one
// repository with a single git process. A branch's remote-tracking refs are
// read on every remote, not only origin: a session branch can live on any
// remote it was pushed to.
func readRefTips(ctx context.Context, targets []branchTarget) (refTips, bool) {
	args := []string{"for-each-ref", "--format=%(objectname) %(refname) %(push:remotename)"}
	seen := map[string]bool{}
	add := func(ref string) {
		if !seen[ref] {
			seen[ref] = true
			args = append(args, ref)
		}
	}
	for _, target := range targets {
		if target.branch != "" {
			add("refs/heads/" + target.branch)
			// The branch on every remote, at any depth: a remote's name can
			// itself contain a slash (team/fork). Which part of a matched ref
			// names the remote is settled against git config in branchRemoteRef.
			add("refs/remotes/**/" + target.branch)
		}
		for _, ref := range target.baseRefs {
			add(ref)
		}
		if target.prRef != "" {
			add(target.prRef)
		}
	}
	out, err := gitWorkspaceOutput(ctx, targets[0].rec.Metadata.WorkspacePath, args...)
	if err != nil {
		return refTips{}, false
	}
	tips := refTips{shas: map[string]string{}, pushRemotes: map[string]string{}}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		tips.shas[fields[1]] = fields[0]
		if len(fields) > 2 && strings.HasPrefix(fields[1], "refs/heads/") {
			tips.pushRemotes[fields[1]] = fields[2]
		}
	}
	return tips, true
}

// branchRemoteRef picks the remote-tracking ref that says how much of branch is
// pushed, and the remote it belongs to. The remote git config names for the
// branch wins when it has the branch. Otherwise, of the configured remotes
// that have the branch, one at the local tip is preferred (it is the one the
// work was pushed to), then origin, then the first by name, so the choice is
// stable. An empty ref means no remote has the branch.
//
// A ref's path alone does not say which remote owns it: for a branch
// fork/topic, refs/remotes/team/fork/topic may be remote team/fork's topic.
// So a fallback candidate counts only when it names a configured remote,
// which also lets a remote whose own name has a slash be found.
// remotes reads them, and is called only when there is a candidate to check;
// ok is false when that read failed.
func branchRemoteRef(branch, local string, tips refTips, remotes func() (map[string]string, bool)) (remote, ref string, ok bool) {
	if configured := tips.pushRemotes["refs/heads/"+branch]; configured != "" {
		if ref := "refs/remotes/" + configured + "/" + branch; tips.shas[ref] != "" {
			return configured, ref, true
		}
	}
	suffix := "/" + branch
	var candidates []string
	for name := range tips.shas {
		rest, isRemote := strings.CutPrefix(name, "refs/remotes/")
		if !isRemote {
			continue
		}
		remote, matches := strings.CutSuffix(rest, suffix)
		if !matches || remote == "" {
			continue
		}
		candidates = append(candidates, remote)
	}
	if len(candidates) == 0 {
		return "", "", true
	}
	configured, read := remotes()
	if !read {
		return "", "", false
	}
	known := candidates[:0]
	for _, remote := range candidates {
		if _, isConfigured := configured[remote]; isConfigured {
			known = append(known, remote)
		}
	}
	candidates = known
	if len(candidates) == 0 {
		return "", "", true
	}
	rank := func(remote string) int {
		switch {
		case local != "" && tips.shas["refs/remotes/"+remote+suffix] == local:
			return 0
		case remote == defaultBranchRemote:
			return 1
		default:
			return 2
		}
	}
	sort.Slice(candidates, func(i, j int) bool {
		if ri, rj := rank(candidates[i]), rank(candidates[j]); ri != rj {
			return ri < rj
		}
		return candidates[i] < candidates[j]
	})
	return candidates[0], "refs/remotes/" + candidates[0] + suffix, true
}

// branchBaseRefs returns the full ref names the session's diff base resolves
// from, in the same preference order the Files tab uses.
func branchBaseRefs(recordedRef, defaultBranch string) []string {
	ref := strings.TrimSpace(recordedRef)
	if ref == "" || ref == "HEAD" {
		ref = defaultBranch
	}
	candidates := workspaceBaseRefCandidates(ref)
	refs := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		switch {
		case strings.HasPrefix(candidate, "refs/"):
		case strings.HasPrefix(candidate, "origin/"):
			candidate = "refs/remotes/" + candidate
		default:
			candidate = "refs/heads/" + candidate
		}
		refs = append(refs, candidate)
	}
	return refs
}

// branchBaseNames splits a full base ref into its short branch name and the
// ref as shown to people: "refs/remotes/origin/main" is "main" read as
// "origin/main", and "refs/heads/main" is "main" read as "main".
func branchBaseNames(ref string) (name, display string) {
	if rest, ok := strings.CutPrefix(ref, "refs/remotes/"); ok {
		if _, branch, ok := strings.Cut(rest, "/"); ok {
			return branch, rest
		}
		return rest, rest
	}
	name = strings.TrimPrefix(ref, "refs/heads/")
	return name, name
}

// attachPRRefs points each PR target at its remote-tracking ref in the PR's
// own repository. A fork checkout keeps that repository on a remote other than
// origin, whose same-named branch can lag it by thousands of commits.
func (s *Service) attachPRRefs(ctx context.Context, commonDir string, targets []branchTarget) {
	for i := range targets {
		if !targets[i].hasPR {
			continue
		}
		// Each worktree reads its own effective config: linked worktrees can
		// set remotes in config.worktree or through on-branch includes.
		remotes, readOK := s.repoRemoteURLs(ctx, commonDir, targets[i].rec.Metadata.WorkspacePath)
		if !readOK {
			targets[i].remotesUnread = true
			continue
		}
		if name := prRemote(remotes, targets[i].pr); name != "" {
			targets[i].prRef = "refs/remotes/" + name + "/" + strings.TrimSpace(targets[i].pr.TargetBranch)
		}
	}
}

// prRemote names the remote whose URL is the PR's repository, preferring
// origin when several are. Only the exact repository name matches: a recorded
// rename can be stale once another repository reuses the old name, and its
// main would then move the branch counts.
func prRemote(remotes map[string]string, pr domain.PullRequest) string {
	if remoteURLMatchesPR(remotes[defaultBranchRemote], pr, nil) {
		return defaultBranchRemote
	}
	names := make([]string, 0, len(remotes))
	for name := range remotes {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if remoteURLMatchesPR(remotes[name], pr, nil) {
			return name
		}
	}
	return ""
}

// repoRemoteURLs reads a worktree's remote URLs, reusing the last read while
// its branch and config files are unchanged, so an idle pass starts no git
// process for it. ok is false when git failed; an empty map with ok true means
// no remotes.
func (s *Service) repoRemoteURLs(ctx context.Context, commonDir, root string) (urls map[string]string, ok bool) {
	_, gitDir, branch, _, headOK := readGitHead(root)
	if !headOK {
		return nil, false
	}
	if cached, hit := s.branchRemotes[gitDir]; hit && cached.branch == branch && cached.stamp == configFilesStamp(cached.files) {
		return cached.urls, true
	}
	urls, files, ok := readRemoteURLs(ctx, root)
	if !ok {
		// A failed read is not "no remotes": leave it uncached so the next
		// pass asks again.
		return nil, false
	}
	// Watch both files even when they do not exist or supply no entries yet,
	// so a remote or include added to either later is noticed.
	for _, path := range []string{filepath.Join(commonDir, "config"), filepath.Join(gitDir, "config.worktree")} {
		if path = filepath.Clean(path); !slices.Contains(files, path) {
			files = append(files, path)
		}
	}
	sort.Strings(files)
	s.branchRemotes[gitDir] = branchRemoteURLs{branch: branch, files: files, stamp: configFilesStamp(files), urls: urls}
	return urls, true
}

// configFilesStamp summarizes config files' stats; it changes when any file
// is edited, created, or removed.
func configFilesStamp(files []string) string {
	var b strings.Builder
	for _, file := range files {
		b.WriteString(file)
		if info, err := os.Stat(file); err == nil {
			b.WriteString(" " + info.ModTime().String() + " " + strconv.FormatInt(info.Size(), 10))
		} else {
			b.WriteString(" absent")
		}
		b.WriteByte('\n')
	}
	return b.String()
}

// readRemoteURLs lists a repository's remote URLs by remote name, with every
// config file git read for them, included files among them. ok is false when
// git failed.
func readRemoteURLs(ctx context.Context, root string) (urls map[string]string, files []string, ok bool) {
	// Run directly rather than through gitWorkspaceOutput, whose failures are
	// reported as workspace read errors; this one just retries next pass.
	out, err := workspaceGitCommand(ctx, root, "config", "--list", "--show-origin", "-z").Output()
	if err != nil {
		return nil, nil, false
	}
	urls = map[string]string{}
	seen := map[string]bool{}
	// Entries alternate: "file:<path>", then "<key>\n<value>".
	fields := strings.Split(string(out), "\x00")
	for i := 0; i+1 < len(fields); i += 2 {
		if path, isFile := strings.CutPrefix(fields[i], "file:"); isFile && path != "" {
			if !filepath.IsAbs(path) {
				path = filepath.Join(root, path)
			}
			if path = filepath.Clean(path); !seen[path] {
				seen[path] = true
				files = append(files, path)
			}
		}
		key, value, _ := strings.Cut(fields[i+1], "\n")
		if name, isURL := strings.CutSuffix(strings.TrimPrefix(key, "remote."), ".url"); isURL && strings.HasPrefix(key, "remote.") && name != "" {
			urls[name] = strings.TrimSpace(value)
		}
	}
	return urls, files, true
}

// prBranchBase is the tip of the PR's target branch: the provider's base
// snapshot or the PR repository's tracking ref, whichever is further along.
// When they diverge, the target was rewritten and the provider's word wins.
// The ref names the base for people; without a tracking ref it is the bare
// target branch. ok is false when neither commit is available locally, which
// leaves the session's recorded base in place. snapshotMissing reports a
// provider snapshot whose commit is not local yet, so it can be rechecked.
// known is false when a lookup or ancestry check could not answer.
func prBranchBase(ctx context.Context, root string, pr domain.PullRequest, prRef, prTip string) (sha, ref string, ok, snapshotMissing, known bool) {
	ref = prRef
	if ref == "" {
		ref = "refs/heads/" + strings.TrimSpace(pr.TargetBranch)
	}
	sha = prTip
	if snapshot := strings.TrimSpace(pr.BaseSHA); snapshot != "" && snapshot != sha {
		exists, answered := gitPRBaseCommitExists(ctx, root, snapshot)
		switch {
		case !answered:
			return "", "", false, false, false
		case !exists:
			snapshotMissing = true
		case sha == "":
			sha = snapshot
		default:
			behindTip, answered := gitAncestry(ctx, root, snapshot, sha)
			if !answered {
				return "", "", false, false, false
			}
			if !behindTip {
				sha = snapshot
			}
		}
	}
	return sha, ref, sha != "", snapshotMissing, true
}

// gitPRBaseCommitExists uses the batch protocol, where a missing commit is
// reported on stdout without a command failure. Diagnostics or any other
// unexpected response leave the lookup unanswered.
func gitPRBaseCommitExists(ctx context.Context, root, snapshot string) (exists, answered bool) {
	revision := snapshot + "^{commit}"
	cmd := offlineGitCommand(ctx, root, "cat-file", "--batch-check=%(objecttype)")
	cmd.Stdin = strings.NewReader(revision + "\n")
	out, err := cmd.Output()
	if err != nil {
		return false, false
	}
	switch string(out) {
	case "commit\n":
		return true, true
	case revision + " missing\n":
		return false, true
	default:
		return false, false
	}
}

// gitAncestry reports whether ancestor is reachable from descendant. Unlike
// gitIsAncestor, a failed query is unanswered rather than a "no": git answers
// "no" with exit status 1 and nothing else.
func gitAncestry(ctx context.Context, root, ancestor, descendant string) (isAncestor, answered bool) {
	cmd := workspaceGitCommand(ctx, root, "merge-base", "--is-ancestor", ancestor, descendant)
	err := cmd.Run()
	switch {
	case err == nil:
		return true, true
	case cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 1:
		return false, true
	default:
		return false, false
	}
}

// readGitHead reads a worktree's common git dir and HEAD from the files git
// itself reads, so finding them costs no git process.
func readGitHead(root string) (commonDir, gitDir, branch, head string, ok bool) {
	gitDir = filepath.Join(root, ".git")
	info, err := os.Stat(gitDir)
	if err != nil {
		return "", "", "", "", false
	}
	if !info.IsDir() {
		raw, err := os.ReadFile(gitDir)
		if err != nil {
			return "", "", "", "", false
		}
		path, found := strings.CutPrefix(strings.TrimSpace(string(raw)), "gitdir:")
		if !found {
			return "", "", "", "", false
		}
		gitDir = filepath.FromSlash(strings.TrimSpace(path))
		if !filepath.IsAbs(gitDir) {
			gitDir = filepath.Join(root, gitDir)
		}
	}
	commonDir = gitDir
	if raw, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		commonDir = filepath.FromSlash(strings.TrimSpace(string(raw)))
		if !filepath.IsAbs(commonDir) {
			commonDir = filepath.Join(gitDir, commonDir)
		}
	}
	raw, err := os.ReadFile(filepath.Join(gitDir, "HEAD"))
	if err != nil {
		return "", "", "", "", false
	}
	text := strings.TrimSpace(string(raw))
	if ref, symbolic := strings.CutPrefix(text, "ref: "); symbolic {
		branch, ok = strings.CutPrefix(ref, "refs/heads/")
		return filepath.Clean(commonDir), filepath.Clean(gitDir), branch, "", ok
	}
	return filepath.Clean(commonDir), filepath.Clean(gitDir), "", text, text != ""
}

func gitRevListCount(ctx context.Context, root, rangeSpec string) (int, bool) {
	out, err := gitWorkspaceOutput(ctx, root, "rev-list", "--count", rangeSpec)
	if err != nil {
		return 0, false
	}
	count, err := strconv.Atoi(strings.TrimSpace(out))
	return count, err == nil
}

// gitLeftRightCount counts the commits on head that base lacks and the commits
// on base that head lacks.
func gitLeftRightCount(ctx context.Context, root, head, base string) (ahead, behind int, ok bool) {
	out, err := gitWorkspaceOutput(ctx, root, "rev-list", "--left-right", "--count", head+"..."+base)
	if err != nil {
		return 0, 0, false
	}
	fields := strings.Fields(out)
	if len(fields) != 2 {
		return 0, 0, false
	}
	ahead, aheadErr := strconv.Atoi(fields[0])
	behind, behindErr := strconv.Atoi(fields[1])
	return ahead, behind, aheadErr == nil && behindErr == nil
}
