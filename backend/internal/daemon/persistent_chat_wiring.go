package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type persistentChatSessionStore interface {
	ListAllSessions(context.Context) ([]domain.SessionRecord, error)
	ListRecoverableChatReviews(context.Context) ([]domain.Review, error)
}

// reconcilePersistentChatHosts removes hosts only when durable state proves
// there is no live Chat session to adopt. An unreadable session set is not
// evidence that any host is orphaned.
func reconcilePersistentChatHosts(ctx context.Context, dataDir string, sessions persistentChatSessionStore) error {
	records, err := sessions.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("list sessions for persistent chat hosts: %w", err)
	}
	reviews, err := sessions.ListRecoverableChatReviews(ctx)
	if err != nil {
		return errors.Errorf("list reviews for persistent chat hosts: %w", err)
	}
	keep := persistentChatHostKeepSet(records, reviews)
	for _, host := range liveSideChatHosts(dataDir) {
		keep[host] = struct{}{}
	}
	return persistenthost.Reconcile(ctx, dataDir, keep)
}

func persistentChatHostKeepSet(records []domain.SessionRecord, reviews []domain.Review) map[string]struct{} {
	keep := make(map[string]struct{})
	for _, rec := range records {
		if rec.IsTerminated || rec.HibernatedAt != nil || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
			continue
		}
		keep[string(rec.ID)] = struct{}{}
	}
	for _, review := range reviews {
		keep["review-"+review.ID] = struct{}{}
	}
	return keep
}

var _ chatsvc.SideArchive = (*store.Store)(nil)

// liveSideChatHosts names the running side chat providers. Host reconciliation
// leaves them alone: ResumeSideChats knows which of them still have work.
func liveSideChatHosts(dataDir string) []string {
	entries, err := os.ReadDir(filepath.Join(dataDir, "chat-hosts"))
	if err != nil {
		return nil
	}
	var hosts []string
	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), chatsvc.SideHostPrefix) {
			continue
		}
		if _, alive := persistenthost.HostPID(dataDir, entry.Name()); alive {
			hosts = append(hosts, entry.Name())
		}
	}
	return hosts
}
