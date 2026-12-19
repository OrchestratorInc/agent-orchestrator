package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type persistentChatSessionStore interface {
	ListAllSessions(context.Context) ([]domain.SessionRecord, error)
	ListRecoverableChatReviews(context.Context) ([]domain.Review, error)
	ReviewChatBusy(context.Context, string) (bool, error)
}

// reconcilePersistentChatHosts removes hosts only when durable state proves
// there is no live Chat session to adopt. An unreadable session set is not
// evidence that any host is orphaned.
func reconcilePersistentChatHosts(ctx context.Context, dataDir string, store persistentChatSessionStore, appRunIDs ...string) error {
	keep, err := persistentChatHosts(ctx, store)
	if err != nil {
		return err
	}
	if len(appRunIDs) > 0 && appRunIDs[0] != "" {
		keepLaunchSideHosts(dataDir, appRunIDs[0], keep)
	}
	return persistenthost.Reconcile(ctx, dataDir, keep)
}

func persistentChatHosts(ctx context.Context, store persistentChatSessionStore) (map[string]struct{}, error) {
	records, err := store.ListAllSessions(ctx)
	if err != nil {
		return nil, errors.Errorf("list sessions for persistent chat hosts: %w", err)
	}
	reviews, err := store.ListRecoverableChatReviews(ctx)
	if err != nil {
		return nil, errors.Errorf("list reviews for persistent chat hosts: %w", err)
	}
	busy := make([]domain.Review, 0, len(reviews))
	for _, review := range reviews {
		working, err := store.ReviewChatBusy(ctx, review.ID)
		if err != nil {
			return nil, errors.Errorf("find working reviewers for persistent chat hosts: %w", err)
		}
		if working {
			busy = append(busy, review)
		}
	}
	return persistentChatHostKeepSet(records, busy), nil
}

// persistentChatHostKeepSet names the hosts to keep. busyReviews are the
// reviewers with work in progress; an idle one resumes when it is next used. A
// working reviewer outlives its worker's hibernation, but not its termination.
func persistentChatHostKeepSet(records []domain.SessionRecord, busyReviews []domain.Review) map[string]struct{} {
	keep := make(map[string]struct{})
	terminated := make(map[domain.SessionID]bool)
	for _, rec := range records {
		terminated[rec.ID] = rec.IsTerminated
		if rec.IsTerminated || rec.HibernatedAt != nil || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
			continue
		}
		keep[string(rec.ID)] = struct{}{}
	}
	for _, review := range busyReviews {
		if !terminated[review.SessionID] {
			keep[string(domain.ReviewerChatHostID(review.ID))] = struct{}{}
		}
	}
	return keep
}

// Launch identity in the host name preserves side providers until Electron
// restores its RAM snapshot. A fresh desktop launch has a different identity,
// so the existing authenticated reconciliation retires its predecessor's hosts.
func keepLaunchSideHosts(dataDir, runID string, keep map[string]struct{}) {
	entries, err := os.ReadDir(filepath.Join(dataDir, "chat-hosts"))
	if err != nil {
		return
	}
	prefix := "btw-" + runID + "-"
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), prefix) {
			keep[entry.Name()] = struct{}{}
		}
	}
}
