package claudeacp

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

// maxAliasCatalogSessions bounds the per-session catalog memory. The driver
// has no session-close hook, so entries are only replaced on relaunch.
const maxAliasCatalogSessions = 1024

// claudeFamilyModel is the newest concrete model of one family in a catalog.
type claudeFamilyModel struct {
	id      string
	version []int
}

// AliasCatalog tracks the newest concrete model per Claude family for a session.
type AliasCatalog struct {
	mu     sync.Mutex
	newest map[domain.SessionID]map[string]claudeFamilyModel
}

// NewAliasCatalog creates an empty alias catalog.
func NewAliasCatalog() *AliasCatalog {
	return &AliasCatalog{newest: map[domain.SessionID]map[string]claudeFamilyModel{}}
}

// Record stores the session's newest model per Claude family.
func (c *AliasCatalog) Record(sessionID domain.SessionID, models []ports.AgentModelInfo) {
	if c == nil || sessionID == "" {
		return
	}
	newest := claudeNewestByFamily(models)
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(newest) == 0 {
		delete(c.newest, sessionID)
		return
	}
	if _, exists := c.newest[sessionID]; !exists && len(c.newest) >= maxAliasCatalogSessions {
		for stale := range c.newest {
			delete(c.newest, stale)
			break
		}
	}
	c.newest[sessionID] = newest
}

func (c *AliasCatalog) newestFor(sessionID domain.SessionID, family string) (claudeFamilyModel, bool) {
	if c == nil {
		return claudeFamilyModel{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	model, ok := c.newest[sessionID][family]
	return model, ok
}

// Check reports when a native alias resolved to an older model than expected.
func (c *AliasCatalog) Check(sessionID domain.SessionID, selected, served string) (string, string) {
	family := claudeAliasFamily(selected)
	if family == "" || served == "" {
		return "", ""
	}
	expected, ok := c.newestFor(sessionID, family)
	if !ok {
		return "", ""
	}
	servedFamily, servedVersion := claudeFamilyVersion(served)
	if servedFamily != family || compareClaudeVersions(servedVersion, expected.version) >= 0 {
		return "", ""
	}
	return served, fmt.Sprintf(
		"The installed Claude Code resolves %q to %s, older than %s. Run `claude update` to get the newest model.",
		selected, served, expected.id)
}

func (c *AliasCatalog) servedModel(ctx context.Context, cfg acpdriver.LaunchConfig, sessionID, selected string) (string, string) {
	family := claudeAliasFamily(selected)
	if family == "" {
		return "", ""
	}
	if _, ok := c.newestFor(cfg.SessionID, family); !ok {
		return "", ""
	}
	served, err := claudecode.LastAssistantModel(ctx, cfg.Env, sessionID)
	if err != nil || served == "" {
		return "", ""
	}
	return c.Check(cfg.SessionID, selected, served)
}

// claudeAliasFamily returns the family a native alias names ("opus[1m]" is
// "opus"); "" for "default" and for concrete model IDs.
func claudeAliasFamily(model string) string {
	if !isClaudeNativeModelAlias(model) {
		return ""
	}
	base, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(model)), "[")
	switch base {
	case "opus", "sonnet", "haiku", "fable":
		return base
	default:
		return ""
	}
}

// claudeFamilyVersion parses "claude-opus-5-5" (optionally with a snapshot
// date) into ("opus", [5 5]).
func claudeFamilyVersion(id string) (string, []int) {
	match := claudeModelFamily.FindStringSubmatch(strings.ToLower(strings.TrimSpace(id)))
	if match == nil {
		return "", nil
	}
	version := make([]int, 0, 2)
	for _, part := range match[2:] {
		if part == "" {
			continue
		}
		n, err := strconv.Atoi(part)
		if err != nil {
			return "", nil
		}
		version = append(version, n)
	}
	return match[1], version
}

func claudeNewestByFamily(models []ports.AgentModelInfo) map[string]claudeFamilyModel {
	newest := map[string]claudeFamilyModel{}
	for _, model := range models {
		id := strings.TrimSpace(model.ID)
		family, version := claudeFamilyVersion(id)
		if family == "" {
			continue
		}
		if current, ok := newest[family]; !ok || compareClaudeVersions(version, current.version) > 0 {
			newest[family] = claudeFamilyModel{id: id, version: version}
		}
	}
	return newest
}

// compareClaudeVersions orders major.minor versions; a missing minor is 0.
func compareClaudeVersions(a, b []int) int {
	for i := 0; i < max(len(a), len(b)); i++ {
		var left, right int
		if i < len(a) {
			left = a[i]
		}
		if i < len(b) {
			right = b[i]
		}
		if left != right {
			return left - right
		}
	}
	return 0
}
