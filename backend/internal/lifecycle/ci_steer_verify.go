package lifecycle

import (
	"context"
	"log/slog"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
	mu      sync.Mutex
	pending map[string]steeredCISnapshot
	retried map[string]string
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
		var sourceBranch, preSHA string
		if pr, ok, err := m.store.GetPR(ctx, c.prURL); err == nil && ok {
			sourceBranch = pr.SourceBranch
			preSHA = gitRemoteSHA(ctx, workspace, sourceBranch)
			if preSHA == "" {
				preSHA = strings.TrimSpace(pr.HeadSHA)
			}
		}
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
	var out []struct {
		id   string
		snap steeredCISnapshot
	}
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

func (m *Manager) claimCISteerFallback(key, sigTag string) bool {
	m.ciSteer.mu.Lock()
	defer m.ciSteer.mu.Unlock()
	if m.ciSteer.retried == nil {
		m.ciSteer.retried = map[string]string{}
	}
	if m.ciSteer.retried[key] == sigTag {
		return false
	}
	if len(m.ciSteer.retried) >= ciSteerTrackMax {
		clear(m.ciSteer.retried)
	}
	m.ciSteer.retried[key] = sigTag
	return true
}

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
		if err == nil && stale {
			continue
		}
		currentSHA := gitRemoteSHA(ctx, workspace, snap.sourceBranch)
		if currentSHA == "" {
			if pr, found, prErr := m.store.GetPR(ctx, snap.prURL); prErr == nil && found {
				currentSHA = strings.TrimSpace(pr.HeadSHA)
			}
		}
		if currentSHA == "" || currentSHA != snap.preRemoteSHA {
			continue
		}
		if !m.claimCISteerFallback(snap.key, nudgeSigTag(snap.sig)) {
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
		if sendErr != nil {
			slog.Default().WarnContext(ctx, "lifecycle: send post-steer CI follow-up", "session", id, "pr", snap.prURL, "err", sendErr)
			continue
		}
		if outcome == sessionguard.Sent && parked {
			m.forget(id, nil, nil, true, false)
		}
	}
}

func gitRemoteSHA(ctx context.Context, workspacePath, sourceBranch string) string {
	if strings.TrimSpace(workspacePath) == "" {
		return ""
	}
	refs := make([]string, 0, 2)
	if branch := strings.TrimSpace(sourceBranch); branch != "" {
		refs = append(refs, "refs/remotes/origin/"+branch)
	}
	refs = append(refs, "@{u}")

	gitCtx, cancel := context.WithTimeout(ctx, ciSteerGitReadTimeout)
	defer cancel()
	for _, ref := range refs {
		out, err := exec.CommandContext(gitCtx, "git", "-C", workspacePath, "rev-parse", "--verify", "-q", ref).Output()
		if err == nil {
			if sha := strings.TrimSpace(string(out)); sha != "" {
				return sha
			}
		}
	}
	return ""
}
