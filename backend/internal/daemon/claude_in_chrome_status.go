package daemon

import (
	"cmp"
	"context"
	"os"
	"slices"
	"strings"
	"time"

	claudecodeagent "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// claudeInChromeSwitch is Claude's own Claude in Chrome switch.
const claudeInChromeSwitch = "CLAUDE_CODE_ENABLE_CFC"

// claudeCloudProviderSwitches turn Claude Code onto a cloud provider, where
// Claude in Chrome is not offered.
var claudeCloudProviderSwitches = []string{"CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"}

// claudeInChromeStatus assembles the Claude in Chrome settings page.
type claudeInChromeStatus struct {
	mode     func(context.Context) domain.ClaudeInChromeMode
	enabled  func(domain.ClaudeInChromeMode, map[string]string, string) bool
	progress func() domain.ClaudeInChromeProgress
	projects func(context.Context) ([]domain.ProjectRecord, error)
	signIn   func(context.Context) domain.ClaudeInChromeSignIn
}

// ClaudeInChromeStatus reports the choice, what it gives a chat, whether
// Claude's sign-in can use it, how far open chats are in taking it, and the
// projects whose environment decides for themselves.
func (s claudeInChromeStatus) ClaudeInChromeStatus(ctx context.Context) (domain.ClaudeInChromeStatus, error) {
	projects, err := s.projects(ctx)
	if err != nil {
		return domain.ClaudeInChromeStatus{}, err
	}
	mode := s.mode(ctx)
	status := domain.ClaudeInChromeStatus{
		Mode:          mode,
		ClaudeSetting: s.enabled(domain.ClaudeInChromeFollow, map[string]string{}, ""),
		Enabled:       s.enabled(mode, map[string]string{}, ""),
		SignIn:        s.signIn(ctx),
		Progress:      s.progress(),
	}
	for _, project := range projects {
		if !project.ArchivedAt.IsZero() {
			continue
		}
		value, set := envValueFold(project.Config.Env, claudeInChromeSwitch)
		if !set || strings.TrimSpace(value) == "" {
			continue
		}
		name := project.DisplayName
		if name == "" {
			name = project.ID
		}
		status.Overrides = append(status.Overrides, domain.ClaudeInChromeOverride{
			ProjectID: project.ID, Name: name,
			On: claudecodeagent.ClaudeInChromeEnabled(map[string]string{claudeInChromeSwitch: value}, ""),
		})
	}
	slices.SortFunc(status.Overrides, func(a, b domain.ClaudeInChromeOverride) int {
		return cmp.Or(cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)), cmp.Compare(a.ProjectID, b.ProjectID))
	})
	return status, nil
}

func envValueFold(env map[string]string, name string) (string, bool) {
	for key, value := range env {
		if strings.EqualFold(key, name) {
			return value, true
		}
	}
	return "", false
}

// claudeSignIn reads how Claude Code is signed in from its cached auth check.
func claudeSignIn(ctx context.Context) domain.ClaudeInChromeSignIn {
	for _, name := range claudeCloudProviderSwitches {
		switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
		case "1", "true", "yes", "on":
			return domain.ClaudeInChromeSignInCloud
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	status, identity, _, err := claudecodeagent.New().AuthStatusWithDiagnostics(ctx)
	if err != nil {
		return domain.ClaudeInChromeSignInUnknown
	}
	switch identity.Method {
	case domain.AgentAccountMethodAccount, domain.AgentAccountMethodToken:
		return domain.ClaudeInChromeSignInClaude
	case domain.AgentAccountMethodAPIKey:
		return domain.ClaudeInChromeSignInAPIKey
	}
	if status == ports.AgentAuthStatusUnauthorized {
		return domain.ClaudeInChromeSignInNone
	}
	return domain.ClaudeInChromeSignInUnknown
}
