package cli

import (
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/orchestratorshell"
)

// orchestratorRefusedCommands are the ao commands an Orchestrator V2 orchestrator may not run: they run a
// program, change this machine, or grant access. A new command belongs here or in orchestratorshell's list.
var orchestratorRefusedCommands = []string{
	"account default", "agent-process", "bot create", "bot delete", "bot objective", "browser batch", "browser chrome",
	"browser-host", "chat-bridge", "chat-host", "claude-login", "codex-login", "completion", "connector add",
	"connector connect", "connector disable", "connector disconnect", "connector enable", "connector import",
	"connector remove", "connector test", "daemon", "dev", "device setup", "hooks", "import", "launch", "login", "logout",
	"mcp", "opencode-v2-auth", "pane run", "pane send", "pty-host", "remote", "remote-host", "review post-github", "serve",
	"service", "setup", "skills", "start", "stop", "token create", "token revoke", "triage", "unreal-provider", "update",
}

func TestEveryCommandIsAllowedOrRefusedForAnOrchestrator(t *testing.T) {
	var refused []string
	for _, group := range NewRootCommand(Deps{}).Commands() {
		if group.Name() == "help" {
			continue
		}
		if !orchestratorshell.AOCommandAllowed(group.Name()) {
			refused = append(refused, group.Name())
			continue
		}
		if group.Hidden {
			t.Errorf("hidden command %q is allowed for an orchestrator", group.Name())
		}
		for _, sub := range group.Commands() {
			if !orchestratorshell.AOCommandAllowed(group.Name(), sub.Name()) {
				refused = append(refused, group.Name()+" "+sub.Name())
			}
			for _, alias := range sub.Aliases {
				if orchestratorshell.AOCommandAllowed(group.Name(), alias) != orchestratorshell.AOCommandAllowed(group.Name(), sub.Name()) {
					t.Errorf("%s %s and its alias %s differ", group.Name(), sub.Name(), alias)
				}
			}
		}
		checkGroupAliases(t, group)
	}
	slices.Sort(refused)
	want := slices.Sorted(slices.Values(orchestratorRefusedCommands))
	if !slices.Equal(refused, want) {
		t.Errorf("commands refused to an orchestrator =\n%s\nwant\n%s", strings.Join(refused, "\n"), strings.Join(want, "\n"))
	}
}

func checkGroupAliases(t *testing.T, group *cobra.Command) {
	t.Helper()
	for _, alias := range group.Aliases {
		for _, sub := range group.Commands() {
			if orchestratorshell.AOCommandAllowed(alias, sub.Name()) != orchestratorshell.AOCommandAllowed(group.Name(), sub.Name()) {
				t.Errorf("%s %s and %s %s differ", group.Name(), sub.Name(), alias, sub.Name())
			}
		}
	}
}
