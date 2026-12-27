package lifecycle

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
)

const (
	ciSteerTrackMax       = 1024
	ciSteerTrackTTL       = 24 * time.Hour
	ciSteerGitReadTimeout = 2 * time.Second
)

type steeredCICandidate struct {
	clientID string
	prURL    string
	key      string
	sig      string
	msg      string
}

type steeredCISnapshot struct {
	prURL        string
	key          string
	sig          string
	msg          string
	sourceBranch string
	preRemoteSHA string
	steeredAt    time.Time
}

type ciSteerState struct {
	mu        sync.Mutex
	pending   map[string]steeredCISnapshot
	retried   map[string]time.Time
	remoteSHA func(ctx context.Context, workspacePath, sourceBranch string) string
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
		var sourceBranch string
		if pr, ok, err := m.store.GetPR(ctx, c.prURL); err == nil && ok {
			sourceBranch = pr.SourceBranch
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
				sourceBranch: sourceBranch,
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

func (m *Manager) isCISteerFallbackClaimed(key, sigTag string) bool {
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	_, ok := m.ciSteer.retried[ciSteerRetryKey(key, sigTag)]
	return ok
}

func (m *Manager) markCISteerFallbackClaimed(key, sigTag string) {
	now := m.clock()
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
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
	m.ciSteer.retried[ciSteerRetryKey(key, sigTag)] = now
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

	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil || !ok || rec.IsTerminated || rec.Activity.State == domain.ActivityExited || rec.Activity.State.NeedsInput() {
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
		if err != nil || stale {
			continue
		}
		pr, found, prErr := m.store.GetPR(ctx, snap.prURL)
		if prErr != nil || !found || !pr.AutoInjectCI {
			continue
		}
		currentSHA := m.readRemoteSHA(ctx, workspace, snap.sourceBranch)
		if currentSHA == "" || currentSHA != snap.preRemoteSHA {
			continue
		}
		sigTag := nudgeSigTag(snap.sig)
		if m.isCISteerFallbackClaimed(snap.key, sigTag) {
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
			if sendErr != nil {
				slog.Default().WarnContext(ctx, "lifecycle: send post-steer CI follow-up", "session", id, "pr", snap.prURL, "err", sendErr)
			}
			// Re-arm dedup so the next PR observation retries once the session unblocks.
			_ = m.QueuedNudgeDropped(ctx, id, item.id)
			continue
		}
		m.markCISteerFallbackClaimed(snap.key, sigTag)
		if parked {
			m.forget(id, nil, nil, true, false)
		}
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

func gitRemoteSHA(ctx context.Context, workspacePath, sourceBranch string) string {
	if strings.TrimSpace(workspacePath) == "" {
		return ""
	}
	refs := make([]string, 0, 2)
	if branch := strings.TrimSpace(sourceBranch); validGitBranchName(branch) {
		refs = append(refs, "refs/remotes/origin/"+branch)
	}
	refs = append(refs, "@{u}")

	gitCtx, cancel := context.WithTimeout(ctx, ciSteerGitReadTimeout)
	defer cancel()
	for _, ref := range refs {
		out, err := aoprocess.CommandContext(gitCtx, "git", "-C", workspacePath, "rev-parse", "--verify", "-q", ref).Output()
		if err == nil {
			if sha := strings.TrimSpace(string(out)); sha != "" {
				return sha
			}
		}
	}
	return ""
}
