package cli

import (
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/localshell"
)

// orchestratorRefusedCommands are the ao commands an Orchestrator V2 orchestrator may not run: they run a
// program, change this machine, or grant access. A new command belongs here or in localshell's list.
var orchestratorRefusedCommands = []string{
	"account default", "agent-process", "browser batch", "browser chrome",
	"browser-host", "chat-bridge", "chat-host", "claude-login", "codex-login", "completion", "connector add",
	"connector connect", "connector disable", "connector disconnect", "connector enable", "connector import",
	"connector remove", "connector test", "daemon", "dev", "device setup", "hooks", "import", "launch", "login", "logout",
	"mcp", "opencode-v2-auth", "pane run", "pane send", "pty-host", "remote", "remote-host", "repo-request", "review post-github", "secrets", "serve",
	"service", "setup", "skills", "start", "stop", "token create", "token revoke", "triage", "unreal-provider", "update", "worker",
}

func TestEveryCommandIsAllowedOrRefusedForAnOrchestrator(t *testing.T) {
	var refused []string
	for _, group := range NewRootCommand(Deps{}).Commands() {
		if group.Name() == "help" {
			continue
		}
		if !localshell.Orchestrator.AOCommandAllowed(group.Name()) {
			refused = append(refused, group.Name())
			continue
		}
		if group.Hidden {
			t.Errorf("hidden command %q is allowed for an orchestrator", group.Name())
		}
		for _, sub := range group.Commands() {
			if !localshell.Orchestrator.AOCommandAllowed(group.Name(), sub.Name()) {
				refused = append(refused, group.Name()+" "+sub.Name())
			}
			for _, alias := range sub.Aliases {
				if localshell.Orchestrator.AOCommandAllowed(group.Name(), alias) != localshell.Orchestrator.AOCommandAllowed(group.Name(), sub.Name()) {
					t.Errorf("%s %s and its alias %s differ", group.Name(), sub.Name(), alias)
				}
			}
		}
		checkGroupAliases(t, group)
	}
	slices.Sort(refused)
	want := slices.Sorted(slices.Values(orchestratorRefusedCommands))
	if runtime.GOOS == "linux" {
		want = append(want, "desktop")
		slices.Sort(want)
	}
	if !slices.Equal(refused, want) {
		t.Errorf("commands refused to an orchestrator =\n%s\nwant\n%s", strings.Join(refused, "\n"), strings.Join(want, "\n"))
	}
}

func checkGroupAliases(t *testing.T, group *cobra.Command) {
	t.Helper()
	for _, alias := range group.Aliases {
		for _, sub := range group.Commands() {
			if localshell.Orchestrator.AOCommandAllowed(alias, sub.Name()) != localshell.Orchestrator.AOCommandAllowed(group.Name(), sub.Name()) {
				t.Errorf("%s %s and %s %s differ", group.Name(), sub.Name(), alias, sub.Name())
			}
		}
	}
}

// A flag may carry a command to run when its name or its help says so.
var (
	commandFlagName = regexp.MustCompile(`(^|-)(run|exec|command|cmd|shell|script|create|remove)$`)
	commandFlagHelp = regexp.MustCompile(`(?i)\b(commands?|executable|shell|script)\b`)
)

// orchestratorSafeFlags look like they carry a command, but the orchestrator cannot run one with them. A new match
// belongs here only if that holds; otherwise block the flag in orchestratorpolicy's Policy.
var orchestratorSafeFlags = []string{
	// Setup hooks: the daemon refuses them from a V2 agent (ORCHESTRATOR_ACCESS_USER_ONLY).
	"orchestrator set-config --post-create", "orchestrator set-config --pre-remove",
	"project set-config --post-create", "project set-config --pre-remove",
	// A review run's id and text, and the name of an agent.
	"review submit --run", "review submit --body-json", "spawn --harness",
}

func TestEveryCommandFlagIsRefusedOrKnownSafeForAnOrchestrator(t *testing.T) {
	var allowed []string
	var walk func(cmd *cobra.Command, path []string)
	walk = func(cmd *cobra.Command, path []string) {
		if len(path) > 0 && !localshell.Orchestrator.AOCommandAllowed(path...) {
			return
		}
		cmd.LocalFlags().VisitAll(func(flag *pflag.Flag) {
			if len(path) == 0 || flag.Value.Type() == "bool" || (!commandFlagName.MatchString(flag.Name) && !commandFlagHelp.MatchString(flag.Usage)) {
				return
			}
			name := strings.Join(path, " ") + " --" + flag.Name
			if localshell.Policy("", "").Command("ao "+name+" x", "") == "" {
				allowed = append(allowed, name)
			}
		})
		for _, sub := range cmd.Commands() {
			walk(sub, append(slices.Clone(path), sub.Name()))
		}
	}
	walk(NewRootCommand(Deps{}), nil)
	slices.Sort(allowed)
	want := slices.Sorted(slices.Values(orchestratorSafeFlags))
	if !slices.Equal(allowed, want) {
		t.Errorf("flags that may run a command and are allowed for an orchestrator =\n%s\nwant\n%s", strings.Join(allowed, "\n"), strings.Join(want, "\n"))
	}
}
