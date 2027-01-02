package agentaccounts

import (
	"context"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type ClaudeLoginMigrationStore interface {
	ClaudeProjectNotices(context.Context, string) ([]string, bool, error)
	AcknowledgeClaudeProjectNotices(context.Context) error
	StartClaudeLoginMigration(context.Context, string, []string) (map[string]string, error)
	FinishClaudeLoginMigration(context.Context, string) error
	SessionUsedRetiredClaudeLogin(context.Context, domain.SessionID, string) (bool, error)
}

type claudeUpgrade struct {
	projects []string
	store    ClaudeLoginMigrationStore
	mu       sync.Mutex
	pending  map[string]string
	files    map[string][]legacyFile
}

type legacyFile struct{ root, path string }

func (file legacyFile) remove() error {
	root, err := os.OpenRoot(file.root)
	if err != nil {
		return err
	}
	defer root.Close()
	return root.Remove(file.path)
}

func (s *Service) MigrateClaudeLogins(ctx context.Context, store ClaudeLoginMigrationStore, dataDir, version string) error {
	u := &claudeUpgrade{store: store, files: make(map[string][]legacyFile)}
	device := domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
	temporary := regexp.MustCompile(`^(\.setup-token-|\.ao-oauth-token\.)[0-9]+$`)
	scan := func(dir, folder, id string, names ...string) error {
		root, err := os.OpenRoot(dir)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		defer root.Close()
		entries, err := fs.ReadDir(root.FS(), filepath.ToSlash(folder))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			file := legacyFile{dir, filepath.Join(folder, entry.Name())}
			if temporary.MatchString(entry.Name()) {
				if err := file.remove(); err != nil {
					s.log.Warn("remove unfinished Claude login", "error", err)
				}
				continue
			}
			for _, name := range names {
				if entry.Name() == name {
					u.files[id] = append(u.files[id], file)
				}
			}
		}
		return nil
	}
	if err := scan(dataDir, filepath.Join("harnesses", "claude-code"), device, "setup-token", "oauth-token"); err != nil {
		s.log.Warn("check previous Claude login", "error", err)
	}
	entries, err := os.ReadDir(s.root)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	for _, provider := range entries {
		if provider.Name() != "claude" || !provider.IsDir() {
			continue
		}
		homes, err := os.ReadDir(filepath.Join(s.root, "claude"))
		if err != nil {
			return err
		}
		for _, home := range homes {
			if !home.IsDir() {
				continue
			}
			if err := scan(s.root, filepath.Join("claude", home.Name()), home.Name(), ".ao-oauth-token"); err != nil {
				s.log.Warn("check previous Claude account login", "error", err)
			}
		}
	}
	var ids []string
	for id := range u.files {
		ids = append(ids, id)
	}
	u.pending, err = store.StartClaudeLoginMigration(ctx, version, ids)
	if err != nil {
		return err
	}
	for id, first := range u.pending {
		if first != version {
			u.removeFiles(id, s)
		}
	}
	var first bool
	u.projects, first, err = store.ClaudeProjectNotices(ctx, version)
	if err != nil {
		return err
	}
	if first {
		for _, project := range u.projects {
			s.log.Warn("Claude login disabled in project settings. Sign in with claude auth login.", "project", project)
		}
	}
	if len(u.pending) > 0 || len(u.projects) > 0 {
		s.claudeUpgrade = u
	}
	return nil
}

func (u *claudeUpgrade) removeFiles(id string, s *Service) bool {
	ok := true
	for _, file := range u.files[id] {
		if err := file.remove(); err != nil && !errors.Is(err, os.ErrNotExist) {
			s.log.Warn("remove previous Claude login", "error", err)
			ok = false
		}
	}
	return ok
}

func (s *Service) finishClaudeUpgrade(ctx context.Context, id string) {
	u := s.claudeUpgrade
	if u == nil {
		return
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if _, ok := u.pending[id]; !ok || !u.removeFiles(id, s) {
		return
	}
	if err := u.store.FinishClaudeLoginMigration(ctx, id); err != nil {
		s.log.Warn("complete Claude login upgrade", "error", err)
		return
	}
	delete(u.pending, id)
}

// Check upgraded accounts once even if the person never opens Settings.
func (s *Service) checkClaudeLogins(ctx context.Context) {
	u := s.claudeUpgrade
	if u == nil {
		return
	}
	u.mu.Lock()
	ids := slices.Collect(maps.Keys(u.pending))
	u.mu.Unlock()
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		if s.usesCustomEndpoint(domain.AgentAccountProviderClaude) {
			s.finishClaudeUpgrade(ctx, id)
			continue
		}
		if account, err := s.find(ctx, id); err == nil && account.Provider == domain.AgentAccountProviderClaude && s.providers[account.Provider] != nil {
			s.refreshReading(ctx, account, false)
		}
	}
}

func (s *Service) ClaudeSignInRequired(ctx context.Context, id domain.SessionID, accountID string) bool {
	u := s.claudeUpgrade
	if u == nil {
		return false
	}
	u.mu.Lock()
	_, pending := u.pending[accountID]
	u.mu.Unlock()
	if !pending {
		return false
	}
	if s.usesCustomEndpoint(domain.AgentAccountProviderClaude) {
		s.finishClaudeUpgrade(ctx, accountID)
		return false
	}
	affected, err := u.store.SessionUsedRetiredClaudeLogin(ctx, id, accountID)
	if err != nil || !affected {
		return false
	}
	account, err := s.find(ctx, accountID)
	if err != nil {
		return false
	}
	r := s.refreshReading(ctx, account, false)
	return r != nil && (r.mismatch || (r.identityErr == "" && !r.identity.LoggedIn))
}

func (s *Service) ClaudeProjectNotices() []string {
	u := s.claudeUpgrade
	if u == nil {
		return nil
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.projects
}

func (s *Service) AcknowledgeClaudeProjectNotices(ctx context.Context) error {
	u := s.claudeUpgrade
	if u == nil {
		return nil
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if err := u.store.AcknowledgeClaudeProjectNotices(ctx); err != nil {
		return err
	}
	u.projects = nil
	return nil
}
