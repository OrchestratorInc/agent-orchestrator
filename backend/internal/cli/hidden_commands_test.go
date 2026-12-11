package cli

import (
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

func TestHiddenTopLevelCommands(t *testing.T) {
	var hidden []string
	for _, cmd := range NewRootCommand(Deps{}).Commands() {
		if cmd.Hidden {
			hidden = append(hidden, cmd.Name())
		}
	}
	want := []string{"agent-process", "browser-host", "chat-host", "claude-login", "codex-login", "daemon", "dev", "hooks", "launch", "pty-host", "remote-host", "unreal-provider"}
	if !slices.Equal(hidden, want) {
		t.Fatalf("hidden top-level commands = %v, want %v", hidden, want)
	}
}

func TestHiddenCommandsStillResolve(t *testing.T) {
	var walk func(cmd *cobra.Command, path []string, underHidden bool)
	walk = func(cmd *cobra.Command, path []string, underHidden bool) {
		for _, sub := range cmd.Commands() {
			args := append(slices.Clone(path), sub.Name())
			hidden := underHidden || sub.Hidden
			if hidden {
				t.Run(strings.Join(args, " "), func(t *testing.T) {
					found, _, err := NewRootCommand(Deps{}).Find(args)
					if err != nil || found.CommandPath() != "ao "+strings.Join(args, " ") {
						t.Fatalf("Find(%v) = %v, %v", args, found, err)
					}
					if !found.DisableFlagParsing {
						out, _, err := executeCLI(t, Deps{}, append(args, "--help")...)
						if err != nil || !strings.Contains(out, "Usage:") {
							t.Fatalf("--help: err=%v out=%q", err, out)
						}
					}
					if !sub.Hidden {
						return
					}
					parentHelp, _, _ := executeCLI(t, Deps{}, append(path, "--help")...)
					if strings.Contains(parentHelp, "\n  "+sub.Name()+" ") {
						t.Fatalf("hidden %q is listed in parent help:\n%s", sub.Name(), parentHelp)
					}
					completions, _, _ := executeCLI(t, Deps{}, append(append([]string{"__complete"}, path...), "")...)
					if strings.Contains("\n"+completions, "\n"+sub.Name()+"\t") {
						t.Fatalf("hidden %q is offered by completion:\n%s", sub.Name(), completions)
					}
				})
			}
			walk(sub, args, hidden)
		}
	}
	walk(NewRootCommand(Deps{}), nil, false)
}
