package sessionmanager

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// A bot's changed settings (repos, objective, rules) reach its home session
// with the user's next message, never as a turn of their own. Until then the
// change is pending: a marker in the bot's folder, so it survives a restart.
// Several changes leave one marker, and the update is rendered from the bot as
// it is when the message goes, so it is always the latest.

const botContextMarkerName = ".context-pending"

func (m *Manager) botContextMarker(bot domain.BotID) (string, error) {
	dir, err := m.botWorkspace().BotDir(string(bot))
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, botContextMarkerName), nil
}

// MarkBotContextPending records that a bot's settings changed since its home
// session last heard. Each call writes a new token, so a change made while an
// update is being delivered is not cleared with it.
func (m *Manager) MarkBotContextPending(bot domain.BotID) error {
	path, err := m.botContextMarker(bot)
	if err != nil {
		return err
	}
	if err := m.checkBotDir(path); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	token := make([]byte, 8)
	if _, err := rand.Read(token); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(hex.EncodeToString(token)), 0o600)
}

// PendingBotContext returns the token of a bot's pending settings change, or
// "" when its home session is up to date.
func (m *Manager) PendingBotContext(bot domain.BotID) (string, error) {
	path, err := m.botContextMarker(bot)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(data)), nil
}

// ClearBotContextPending settles a delivered change, only if no newer change
// was marked since token was read.
func (m *Manager) ClearBotContextPending(bot domain.BotID, token string) error {
	current, err := m.PendingBotContext(bot)
	if err != nil || current == "" || current != token {
		return err
	}
	path, err := m.botContextMarker(bot)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// checkBotDir refuses a bot folder reached through a symlink, so the marker is
// never written outside the bots folder.
func (m *Manager) checkBotDir(marker string) error {
	info, err := os.Lstat(filepath.Dir(marker))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.Errorf("%s is a symlink; a bot folder must be a real folder", filepath.Dir(marker))
	}
	return nil
}
