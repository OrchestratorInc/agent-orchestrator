package sessionmanager

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Datashard is opt-in on the AO host. The worktree binding selects its namespace.
func datashardMCPServers(workspace string, env map[string]string) []ports.ChatMCPServerConfig {
	executable := os.Getenv("AO_DATASHARD_MCP")
	if env["AO_TEAM_MANAGED"] != "1" || !filepath.IsAbs(executable) || !filepath.IsAbs(workspace) {
		return nil
	}
	for _, name := range []string{".datashard.json", ".llmwiki.json"} {
		if binding, err := os.Stat(filepath.Join(workspace, name)); err == nil && binding.Mode().IsRegular() {
			args := []string{"--project", workspace}
			if root := os.Getenv("DATASHARD_MEMORY_ROOT"); root != "" {
				args = append(args, "--memory-root", root)
			} else if root := os.Getenv("LLMWIKI_MEMORY_ROOT"); root != "" {
				args = append(args, "--memory-root", root)
			}
			return []ports.ChatMCPServerConfig{{Name: "datashard", Type: "stdio", Command: executable, Args: args}}
		}
	}
	return nil
}

func prepareDatashardTerminal(ctx context.Context, workspace string, harness domain.AgentHarness, env map[string]string) error {
	servers := datashardMCPServers(workspace, env)
	if len(servers) == 0 {
		return nil
	}
	client := string(harness)
	switch harness {
	case domain.HarnessClaudeCode:
		client = "claude"
	case domain.HarnessCodex, domain.HarnessGemini, domain.HarnessMuse:
	default:
		return nil
	}
	server := servers[0]
	cli := "datashard"
	if strings.EqualFold(filepath.Ext(server.Command), ".exe") {
		cli += ".exe"
	}
	args := append(server.Args, "configure-mcp", "--client", client, "--executable", server.Command)
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, filepath.Join(filepath.Dir(server.Command), cli), args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("configure Datashard MCP for %s: %w: %s", harness, err, strings.TrimSpace(string(output)))
	}
	return nil
}
