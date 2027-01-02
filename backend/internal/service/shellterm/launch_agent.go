package shellterm

import (
	"context"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// AgentBinaryResolver finds the installed binary of a coding agent.
type AgentBinaryResolver interface {
	ResolveAgentBinary(ctx context.Context, agentID string) (string, error)
}

// SetAgentResolver lets new shell terminals start a coding agent.
func (s *Service) SetAgentResolver(r AgentBinaryResolver) {
	s.agents = r
}

func (s *Service) resolveAgentLaunch(ctx context.Context, agent domain.AgentHarness) (string, error) {
	if agent == "" {
		return "", nil
	}
	if agent.ChatOnly() {
		return "", apierr.Invalid("SHELL_TERMINAL_AGENT_CHAT_ONLY",
			"This agent runs only in Chat, so it cannot start in a terminal", nil)
	}
	if s.agents == nil {
		return "", apierr.Internal("SHELL_TERMINAL_NO_AGENT_LOOKUP", "Agent lookup is unavailable")
	}
	binary, err := s.agents.ResolveAgentBinary(ctx, string(agent))
	if errors.Is(err, ports.ErrAgentBinaryNotFound) {
		return "", apierr.Invalid("SHELL_TERMINAL_AGENT_NOT_INSTALLED",
			"This agent is not installed on this session's computer", nil)
	}
	if err != nil {
		return "", err
	}
	return binary, nil
}

func agentLaunchShells() string {
	if runtime.GOOS == "windows" {
		return "PowerShell, Command Prompt, bash or sh"
	}
	return "bash, zsh, sh or fish"
}

// System32's bash.exe is WSL, which cannot read the Windows paths the cue and command use.
func startsAgents(argv []string) bool {
	if len(argv) == 0 || runtime.GOOS != "windows" {
		return true
	}
	path := strings.ToLower(filepath.Clean(argv[0]))
	return filepath.Base(path) != "bash.exe" || !strings.Contains(path, `\system32\`)
}

func agentLaunchCommand(binary string, shellArgv []string) string {
	shell := ""
	if len(shellArgv) > 0 {
		shell = strings.ToLower(filepath.Base(shellArgv[0]))
	}
	switch shell {
	case "fish":
		return fishSingleQuote(binary)
	case "pwsh.exe", "powershell.exe":
		return "& " + powershellSingleQuote(binary)
	case "cmd.exe":
		return `"` + binary + `"`
	default:
		return shellSingleQuote(binary)
	}
}
