package lifecycle

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionguard"
)

const (
	ciSteerTrackMax       = 1024
	ciSteerTrackTTL       = 24 * time.Hour
	ciSteerGitReadTimeout = 2 * time.Second
)

type ciCheckRef struct {
	name       string
	commitHash string
	url        string
}

func ciCheckRefsFromObservations(checks []ports.PRCheckObservation) []ciCheckRef {
	if len(checks) == 0 {
		return nil
	}
	out := make([]ciCheckRef, 0, len(checks))
	for _, ch := range checks {
		out = append(out, ciCheckRef{
			name:       ch.Name,
			commitHash: ch.CommitHash,
			url:        ch.URL,
		})
	}
	return out
}

type steeredCICandidate struct {
	clientID string
	prURL    string
	key      string
	sig      string
	msg      string
	checks   []ciCheckRef
	covered  bool
}

type steeredCISnapshot struct {
	prURL        string
	key          string
	sig          string
	msg          string
	checks       []ciCheckRef
	sourceBranch string
	headSHA      string
	preRemoteSHA string
	steeredAt    time.Time
}

type ciSteerState struct {
	mu        sync.Mutex
	pending   map[string]steeredCISnapshot
	retried   map[string]time.Time
	inFlight  map[string]bool
	verifying map[string]bool
	// openChecks holds the head of each watched PR whose last complete read still had running checks.
	openChecks map[string]string
	remoteSHA  func(ctx context.Context, workspacePath, sourceBranch string) string
}

func (m *Manager) readRemoteSHA(ctx context.Context, workspacePath, sourceBranch string) string {
	m.ciSteer.mu.Lock()
	fn := m.ciSteer.remoteSHA
	m.ciSteer.mu.Unlock()
	if fn != nil {
		return fn(ctx, workspacePath, sourceBranch)
	}
	return gitRemoteSHA(ctx, workspacePath, sourceBranch)
}

func (m *Manager) recordPreSteerCISnapshots(ctx context.Context, rec domain.SessionRecord, candidates []steeredCICandidate) {
	if len(candidates) == 0 {
		return
	}
	now := m.clock()
	workspace := rec.Metadata.WorkspacePath
	snaps := make([]struct {
		id   string
		snap steeredCISnapshot
	}, 0, len(candidates))

	for _, c := range candidates {
		if c.clientID == "" || c.prURL == "" {
			continue
		}
		var sourceBranch, headSHA string
		if pr, ok, err := m.store.GetPR(ctx, c.prURL); err == nil && ok {
			sourceBranch, headSHA = pr.SourceBranch, pr.HeadSHA
		}
		preSHA := m.readRemoteSHA(ctx, workspace, sourceBranch)
		if preSHA == "" {
			continue
		}
		snaps = append(snaps, struct {
			id   string
			snap steeredCISnapshot
		}{
			id: c.clientID,
			snap: steeredCISnapshot{
				prURL:        c.prURL,
				key:          c.key,
				sig:          c.sig,
				msg:          c.msg,
				checks:       append([]ciCheckRef(nil), c.checks...),
				sourceBranch: sourceBranch,
				headSHA:      headSHA,
				preRemoteSHA: preSHA,
				steeredAt:    now,
			},
		})
	}
	if len(snaps) == 0 {
		return
	}

	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	if m.ciSteer.pending == nil {
		m.ciSteer.pending = map[string]steeredCISnapshot{}
	}
	if len(m.ciSteer.pending) >= ciSteerTrackMax {
		for id, old := range m.ciSteer.pending {
			if now.Sub(old.steeredAt) > ciSteerTrackTTL {
				delete(m.ciSteer.pending, id)
			}
		}
	}
	for _, s := range snaps {
		if len(m.ciSteer.pending) >= ciSteerTrackMax {
			break
		}
		m.ciSteer.pending[s.id] = s.snap
	}
	for i := range candidates {
		_, candidates[i].covered = m.ciSteer.pending[candidates[i].clientID]
	}
}

// ciStillSteerable re-reads the PR for a claimed CI nudge: only a failure that still stands on the current head is
// steered. Anything else, a failed read included, goes back to the queue.
func (m *Manager) ciStillSteerable(ctx context.Context, id domain.SessionID, c steeredCICandidate) bool {
	stale, _, err := m.QueuedNudgeStale(ctx, id, c.clientID)
	if err != nil || stale {
		return false
	}
	pr, found, err := m.store.GetPR(ctx, c.prURL)
	if err != nil || !found || !pr.AutoInjectCI {
		return false
	}
	for _, check := range c.checks {
		if check.commitHash != "" && pr.HeadSHA != "" && check.commitHash != pr.HeadSHA {
			return false
		}
	}
	store, ok := m.store.(ciCheckStore)
	if !ok {
		return true
	}
	checks, err := store.ListChecks(ctx, c.prURL)
	return err == nil && ciSnapshotMatchesChecks(c.checks, pr.HeadSHA, checks)
}

func (m *Manager) noteOpenChecks(prURL, headSHA string, open bool) {
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	if !open {
		delete(m.ciSteer.openChecks, prURL)
		return
	}
	if m.ciSteer.openChecks == nil {
		m.ciSteer.openChecks = map[string]string{}
	}
	m.ciSteer.openChecks[prURL] = headSHA
}

func (m *Manager) hasOpenChecks(prURL, headSHA string) bool {
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	open, ok := m.ciSteer.openChecks[prURL]
	return ok && open == headSHA
}

// steerUnverified reports whether clientID's steer had an uncertain outcome its turn's end still has to settle.
func (m *Manager) steerUnverified(clientID string, active bool) bool {
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	_, pending := m.ciSteer.pending[clientID]
	return m.ciSteer.verifying[clientID] || active && pending
}

func (m *Manager) dropPreSteerCISnapshots(candidates []steeredCICandidate) {
	if len(candidates) == 0 {
		return
	}
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	for _, c := range candidates {
		delete(m.ciSteer.pending, c.clientID)
	}
}

func (m *Manager) forgetPreSteerCISnapshot(clientMessageID string) {
	if clientMessageID == "" {
		return
	}
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	delete(m.ciSteer.pending, clientMessageID)
}

// setUnverifiedSteer records, or clears, that the CI message with this signature may not have reached the agent.
func (m *Manager) setUnverifiedSteer(ctx context.Context, prURL, key, sig string, unverified bool) {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if unverified == (m.react.unverified[key] == sig) || unverified && m.react.seen[key] != sig {
		return
	}
	if unverified {
		m.react.unverified[key] = sig
	} else {
		delete(m.react.unverified, key)
	}
	if err := m.persistPRSignaturesLocked(context.WithoutCancel(ctx), prURL); err != nil {
		slog.Default().WarnContext(ctx, "lifecycle: record uncertain CI steer", "pr", prURL, "err", err)
	}
}

// AwaitsCIResend reports whether prURL's CI failure is owed to the agent again, so the PR must be observed even if nothing
// on it changed.
func (m *Manager) AwaitsCIResend(ctx context.Context, prURL string) bool {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if !m.react.loaded[prURL] {
		if err := m.loadPRSignaturesLocked(ctx, prURL); err != nil {
			return false
		}
		m.react.loaded[prURL] = true
	}
	return m.react.ciResend[prURL]
}

// clearCIResend forgets an owed CI failure that no longer applies.
func (m *Manager) clearCIResend(ctx context.Context, prURL string) {
	if !m.AwaitsCIResend(ctx, prURL) {
		return
	}
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	delete(m.react.ciResend, prURL)
	if err := m.persistPRSignaturesLocked(context.WithoutCancel(ctx), prURL); err != nil {
		slog.Default().WarnContext(ctx, "lifecycle: clear owed CI failure", "pr", prURL, "err", err)
	}
}

// setCoveredSteersUnverified marks, or clears, the steers that post-turn verification covers. The mark goes on before the
// steer, so a verification that finishes first is never undone by it.
func (m *Manager) setCoveredSteersUnverified(ctx context.Context, candidates []steeredCICandidate, unverified bool) {
	for _, c := range candidates {
		if c.covered {
			m.setUnverifiedSteer(ctx, c.prURL, c.key, c.sig, unverified)
		}
	}
}

func (m *Manager) rearmUncoveredCISteers(ctx context.Context, id domain.SessionID, candidates []steeredCICandidate) {
	for _, c := range candidates {
		if c.clientID != "" && !c.covered {
			m.react.mu.Lock()
			m.react.ciResend[c.prURL] = true
			m.react.mu.Unlock()
			_, _ = m.dropQueuedNudge(ctx, id, c.clientID)
		}
	}
}

// reopenSteer settles a steer whose verification could not finish: one the agent may not have received is sent again.
func (m *Manager) reopenSteer(ctx context.Context, id domain.SessionID, clientID string, snap steeredCISnapshot) {
	m.react.mu.Lock()
	uncertain := m.react.unverified[snap.key] == snap.sig
	m.react.mu.Unlock()
	if !uncertain {
		m.reopenWatch(ctx, id, clientID, snap.prURL)
		return
	}
	if err := m.QueuedNudgeDropped(ctx, id, clientID); err != nil {
		slog.Default().WarnContext(ctx, "lifecycle: re-arm uncertain CI steer", "session", id, "err", err)
	}
}

func (m *Manager) takeSteeredCISnapshots(clientMessageIDs []string) []struct {
	id   string
	snap steeredCISnapshot
} {
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	out := make([]struct {
		id   string
		snap steeredCISnapshot
	}, 0, len(clientMessageIDs))
	for _, id := range clientMessageIDs {
		snap, ok := m.ciSteer.pending[id]
		if !ok {
			continue
		}
		delete(m.ciSteer.pending, id)
		if m.ciSteer.verifying == nil {
			m.ciSteer.verifying = map[string]bool{}
		}
		m.ciSteer.verifying[id] = true
		out = append(out, struct {
			id   string
			snap steeredCISnapshot
		}{id: id, snap: snap})
	}
	return out
}

func ciSteerRetryKey(key, sigTag string) string {
	return key + "\x00" + sigTag
}

func (m *Manager) reserveCISteerFallback(key, sigTag string) bool {
	retryKey := ciSteerRetryKey(key, sigTag)
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	if _, done := m.ciSteer.retried[retryKey]; done {
		return false
	}
	if m.ciSteer.inFlight[retryKey] {
		return false
	}
	if m.ciSteer.inFlight == nil {
		m.ciSteer.inFlight = map[string]bool{}
	}
	m.ciSteer.inFlight[retryKey] = true
	return true
}

func (m *Manager) releaseCISteerFallback(key, sigTag string) {
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	delete(m.ciSteer.inFlight, ciSteerRetryKey(key, sigTag))
}

func (m *Manager) commitCISteerFallback(key, sigTag string) {
	now := m.clock()
	retryKey := ciSteerRetryKey(key, sigTag)
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	delete(m.ciSteer.inFlight, retryKey)
	if m.ciSteer.retried == nil {
		m.ciSteer.retried = map[string]time.Time{}
	}
	if len(m.ciSteer.retried) >= ciSteerTrackMax {
		for k, ts := range m.ciSteer.retried {
			if now.Sub(ts) > ciSteerTrackTTL {
				delete(m.ciSteer.retried, k)
			}
		}
	}
	if len(m.ciSteer.retried) >= ciSteerTrackMax {
		var oldestKey string
		var oldestTime time.Time
		for k, ts := range m.ciSteer.retried {
			if oldestKey == "" || ts.Before(oldestTime) {
				oldestKey, oldestTime = k, ts
			}
		}
		if oldestKey != "" {
			delete(m.ciSteer.retried, oldestKey)
		}
	}
	m.ciSteer.retried[retryKey] = now
}

type ciCheckStore interface {
	ListChecks(ctx context.Context, prURL string) ([]domain.PullRequestCheck, error)
}

func ciSnapshotMatchesChecks(snapChecks []ciCheckRef, prHeadSHA string, checks []domain.PullRequestCheck) bool {
	headSHA := prHeadSHA
	if headSHA == "" {
		for _, sc := range snapChecks {
			if sc.commitHash != "" {
				headSHA = sc.commitHash
				break
			}
		}
	}
	headChecks := make([]domain.PullRequestCheck, 0, len(checks))
	for _, ch := range checks {
		if headSHA != "" && ch.CommitHash != "" && ch.CommitHash != headSHA {
			continue
		}
		headChecks = append(headChecks, ch)
	}
	if len(headChecks) == 0 {
		return true
	}
	failed := make([]domain.PullRequestCheck, 0, len(headChecks))
	for _, ch := range headChecks {
		if ch.Status == domain.PRCheckFailed {
			failed = append(failed, ch)
		}
	}
	if len(failed) == 0 {
		return false
	}
	if len(snapChecks) == 0 {
		return true
	}
	byName := make(map[string][]ciCheckRef, len(snapChecks))
	for _, sc := range snapChecks {
		byName[sc.name] = append(byName[sc.name], sc)
	}
	for name, group := range byName {
		matched := false
		for _, ch := range failed {
			if ch.Name != name {
				continue
			}
			for _, sc := range group {
				if ch.URL != sc.url {
					continue
				}
				if sc.commitHash != "" && ch.CommitHash != "" && ch.CommitHash != sc.commitHash {
					continue
				}
				matched = true
				break
			}
			if matched {
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func (m *Manager) ciSnapshotSupersededBySeen(ctx context.Context, prURL, key, sig string) (bool, error) {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if prURL != "" && !m.react.loaded[prURL] {
		if err := m.loadPRSignaturesLocked(ctx, prURL); err != nil {
			return false, err
		}
		m.react.loaded[prURL] = true
	}
	seen, ok := m.react.seen[key]
	return ok && seen != sig, nil
}

// VerifySteeredCI checks after a steered turn finishes whether a push landed; if CI is still failing and nothing was pushed, it sends one follow-up turn.
func (m *Manager) VerifySteeredCI(ctx context.Context, id domain.SessionID, clientMessageIDs []string) {
	if m.guard == nil || len(clientMessageIDs) == 0 {
		return
	}
	snaps := m.takeSteeredCISnapshots(clientMessageIDs)
	if len(snaps) == 0 {
		return
	}
	defer func() {
		m.ciSteer.mu.Lock()
		defer m.ciSteer.mu.Unlock()
		for _, item := range snaps {
			delete(m.ciSteer.verifying, item.id)
		}
	}()

	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		for _, item := range snaps {
			_ = m.QueuedNudgeDropped(ctx, id, item.id)
		}
		return
	}
	if !ok || rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
		for _, item := range snaps {
			m.reopenSteer(ctx, id, item.id, item.snap)
		}
		return
	}
	if rec.Activity.State.NeedsInput() {
		for _, item := range snaps {
			_ = m.QueuedNudgeDropped(ctx, id, item.id)
		}
		return
	}
	workspace := rec.Metadata.WorkspacePath
	chat := m.batchChat()

	for _, item := range snaps {
		snap := item.snap
		if snap.preRemoteSHA == "" {
			continue
		}
		stale, _, err := m.QueuedNudgeStale(ctx, id, item.id)
		if err != nil {
			_ = m.QueuedNudgeDropped(ctx, id, item.id)
			continue
		}
		if stale {
			m.reopenSteer(ctx, id, item.id, snap)
			continue
		}
		pr, found, prErr := m.store.GetPR(ctx, snap.prURL)
		if prErr != nil {
			_ = m.QueuedNudgeDropped(ctx, id, item.id)
			continue
		}
		if !found || !pr.AutoInjectCI {
			m.reopenSteer(ctx, id, item.id, snap)
			continue
		}
		superseded, seenErr := m.ciSnapshotSupersededBySeen(ctx, snap.prURL, snap.key, snap.sig)
		if seenErr != nil {
			_ = m.QueuedNudgeDropped(ctx, id, item.id)
			continue
		}
		if superseded {
			m.ackSubscription(ctx, id, item.id)
			continue
		}
		if checkStore, ok := m.store.(ciCheckStore); ok {
			checks, checkErr := checkStore.ListChecks(ctx, snap.prURL)
			if checkErr != nil {
				_ = m.QueuedNudgeDropped(ctx, id, item.id)
				continue
			}
			if !ciSnapshotMatchesChecks(snap.checks, pr.HeadSHA, checks) {
				m.reopenSteer(ctx, id, item.id, snap)
				continue
			}
		}
		currentSHA := m.readRemoteSHA(ctx, workspace, snap.sourceBranch)
		if currentSHA == "" {
			m.reopenSteer(ctx, id, item.id, snap)
			continue
		}
		if currentSHA != snap.preRemoteSHA && currentSHA != snap.headSHA {
			m.ackSubscription(ctx, id, item.id)
			continue
		}
		sigTag := nudgeSigTag(snap.sig)
		if !m.reserveCISteerFallback(snap.key, sigTag) {
			m.ackSubscription(ctx, id, item.id)
			continue
		}

		followUp := "Follow-up: the CI failure sent during your previous turn was not pushed and CI is still failing.\n\n" + snap.msg
		followUpID := sendOnceNudgeClientID(snap.key, snap.sig)
		sendCtx := ports.WithClientMessageID(ctx, followUpID)
		parked := chat != nil && chat.HasComposerDraft(id)
		if parked {
			sendCtx = ports.WithParked(sendCtx)
		}
		outcome, sendErr := m.guard.Nudge(sendCtx, id, followUp)
		if sendErr != nil || outcome != sessionguard.Sent {
			m.releaseCISteerFallback(snap.key, sigTag)
			if sendErr != nil {
				slog.Default().WarnContext(ctx, "lifecycle: send post-steer CI follow-up", "session", id, "pr", snap.prURL, "err", sendErr)
			}
			// Re-arm dedup so the next PR observation retries once the session unblocks.
			_ = m.QueuedNudgeDropped(ctx, id, item.id)
			continue
		}
		m.commitCISteerFallback(snap.key, sigTag)
		m.ackSubscription(ctx, id, item.id)
		if parked {
			m.forget(id, nil, nil, true, false)
		}
	}
	for _, item := range snaps {
		m.setUnverifiedSteer(ctx, item.snap.prURL, item.snap.key, item.snap.sig, false)
	}
}

func validGitBranchName(branch string) bool {
	if branch == "" || strings.HasPrefix(branch, "-") || strings.Contains(branch, "..") {
		return false
	}
	for _, r := range branch {
		if r <= 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// gitRemoteSHA returns the last known commit of the branch where the workspace pushes it.
func gitRemoteSHA(ctx context.Context, workspacePath, sourceBranch string) string {
	if strings.TrimSpace(workspacePath) == "" {
		return ""
	}
	gitCtx, cancel := context.WithTimeout(ctx, ciSteerGitReadTimeout)
	defer cancel()

	git := func(args ...string) string {
		out, err := aoprocess.CommandContext(gitCtx, "git", append([]string{"-C", workspacePath}, args...)...).Output()
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(out))
	}
	head := git("rev-parse", "--abbrev-ref", "HEAD")
	branch := strings.TrimSpace(sourceBranch)
	if branch == "" {
		branch = head
	}
	if branch == "HEAD" || !validGitBranchName(branch) {
		return ""
	}
	pushRemote := git("config", "--get", "branch."+branch+".pushRemote")
	if pushRemote == "" {
		pushRemote = git("config", "--get", "remote.pushDefault")
	}
	remote := pushRemote
	if remote == "" {
		remote = git("config", "--get", "branch."+branch+".remote")
	}
	if remote == "" || remote == "." {
		remote = "origin"
	}
	if sha := git("rev-parse", "--verify", "-q", "refs/remotes/"+remote+"/"+branch); sha != "" {
		return sha
	}
	if pushRemote == "" && head == branch {
		return git("rev-parse", "--verify", "-q", "@{u}")
	}
	return ""
}
