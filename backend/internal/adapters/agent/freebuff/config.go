package freebuff

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// configDirEnv is Freebuff's own override for its settings, credentials and
// chat history directory. It must be absolute.
const configDirEnv = "FREEBUFF_CONFIG_DIR"

// configDir mirrors Freebuff's getConfigDir. A present session override wins
// even when empty (which clears a daemon override). An invalid relative
// override cannot identify a native config directory.
func configDir(env map[string]string) string {
	value, present := env[configDirEnv]
	if !present {
		value = os.Getenv(configDirEnv)
	}
	if value = strings.TrimSpace(value); value != "" {
		if !filepath.IsAbs(value) {
			return ""
		}
		return value
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".config", "manicode")
}

type startupOwner struct {
	model     string
	effort    string
	startedAt time.Time
}

// BeginStartup records this launch's requested native selection and start
// time for InitializeTerminal and first-turn confirmation. It never writes
// Freebuff's own settings: the model is picked only through the running
// session's native /model picker, as a user would. Nothing is shared between
// launches, so concurrent Freebuff sessions do not wait on each other.
func (p *Plugin) BeginStartup(ctx context.Context, cfg ports.LaunchConfig) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := refuseStandingInstructions(cfg.SystemPrompt, cfg.SystemPromptFile); err != nil {
		return nil, err
	}
	sessionID := strings.TrimSpace(cfg.SessionID)
	if sessionID == "" {
		return nil, errors.New("freebuff: native startup requires an AO session id")
	}
	model, effort := strings.TrimSpace(cfg.Config.Model), strings.TrimSpace(cfg.Config.Effort)
	if model != "" || effort != "" {
		info, ok := startupModel(model)
		if !ok || (effort != "" && !containsString(info.Efforts, effort)) {
			return nil, errors.New("freebuff: unsupported native model or reasoning effort")
		}
	}
	if configDir(cfg.Env) == "" {
		return nil, errors.New("freebuff: FREEBUFF_CONFIG_DIR must be an absolute path")
	}
	owner := &startupOwner{model: model, effort: effort, startedAt: time.Now()}
	p.startupMu.Lock()
	if p.startupOwners == nil {
		p.startupOwners = map[string]*startupOwner{}
	}
	if p.startupOwners[sessionID] != nil {
		p.startupMu.Unlock()
		return nil, errors.New("freebuff: this session is already starting")
	}
	p.startupOwners[sessionID] = owner
	p.startupMu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			p.startupMu.Lock()
			if p.startupOwners[sessionID] == owner {
				delete(p.startupOwners, sessionID)
			}
			p.startupMu.Unlock()
		})
	}, nil
}

func (p *Plugin) ownsStartup(cfg ports.LaunchConfig) bool {
	_, ok := p.startupOwnerFor(cfg)
	return ok
}

func (p *Plugin) startupOwnerFor(cfg ports.LaunchConfig) (startupOwner, bool) {
	p.startupMu.Lock()
	defer p.startupMu.Unlock()
	owner := p.startupOwners[strings.TrimSpace(cfg.SessionID)]
	if owner == nil || owner.model != strings.TrimSpace(cfg.Config.Model) || owner.effort != strings.TrimSpace(cfg.Config.Effort) {
		return startupOwner{}, false
	}
	return *owner, true
}

// chatsDir is where Freebuff keeps a project's conversations:
// <config>/projects/<basename(projectRoot)>/chats/<chat-id>.
func chatsDir(dir, workspace string) string {
	return filepath.Join(dir, "projects", filepath.Base(workspace), "chats")
}

// latestChatID returns the newest chat whose recorded project root is this
// workspace. Projects sharing a basename share a chats directory, so the
// directory name alone does not identify the workspace.
func latestChatID(dir, workspace string) (string, error) {
	if dir == "" {
		return "", nil
	}
	root := chatsDir(dir, workspace)
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", errors.Errorf("freebuff: list chats: %w", err)
	}
	type chat struct {
		id      string
		modTime time.Time
	}
	chats := make([]chat, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		chats = append(chats, chat{id: entry.Name(), modTime: info.ModTime()})
	}
	sort.Slice(chats, func(i, j int) bool { return chats[i].modTime.After(chats[j].modTime) })
	for _, c := range chats {
		if chatBelongsTo(filepath.Join(root, c.id), workspace) {
			return c.id, nil
		}
	}
	return "", nil
}

// soleChatID returns the only chat whose recorded project root is this
// workspace, or "" when there is none or more than one.
func soleChatID(dir, workspace string) (string, error) {
	if dir == "" {
		return "", nil
	}
	root := chatsDir(dir, workspace)
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", errors.Errorf("freebuff: list chats: %w", err)
	}
	found := ""
	for _, entry := range entries {
		if !entry.IsDir() || !chatBelongsTo(filepath.Join(root, entry.Name()), workspace) {
			continue
		}
		if found != "" {
			return "", nil
		}
		found = entry.Name()
	}
	return found, nil
}

func chatExists(dir, workspace, chatID string) bool {
	if dir == "" || chatID == "" || chatID == "." || chatID == ".." || chatID != filepath.Base(chatID) {
		return false
	}
	return chatBelongsTo(filepath.Join(chatsDir(dir, workspace), chatID), workspace)
}

func chatBelongsTo(chatDir, workspace string) bool {
	data, err := os.ReadFile(filepath.Join(chatDir, "run-state.json"))
	if err != nil {
		return false
	}
	var state struct {
		SessionState struct {
			FileContext struct {
				ProjectRoot string `json:"projectRoot"`
			} `json:"fileContext"`
		} `json:"sessionState"`
	}
	if json.Unmarshal(data, &state) != nil {
		return false
	}
	return samePath(state.SessionState.FileContext.ProjectRoot, workspace)
}

func samePath(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	if filepath.Clean(a) == filepath.Clean(b) {
		return true
	}
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	return errA == nil && errB == nil && ra == rb
}
