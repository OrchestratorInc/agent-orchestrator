package main

import (
	"encoding/json"
	"io"
	"sort"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/aoagents/agent-orchestrator/backend/internal/cli"
)

type cliFlag struct {
	Name      string `json:"name"`
	Shorthand string `json:"shorthand,omitempty"`
	Type      string `json:"type"`
	Default   string `json:"default,omitempty"`
	Usage     string `json:"usage"`
}

type cliCommand struct {
	Path        string       `json:"path"`
	Use         string       `json:"use"`
	Short       string       `json:"short"`
	Long        string       `json:"long,omitempty"`
	Example     string       `json:"example,omitempty"`
	Aliases     []string     `json:"aliases,omitempty"`
	Runnable    bool         `json:"runnable"`
	Flags       []cliFlag    `json:"flags,omitempty"`
	Subcommands []cliCommand `json:"subcommands,omitempty"`
}

type cliReference struct {
	GlobalFlags []cliFlag    `json:"globalFlags"`
	Commands    []cliCommand `json:"commands"`
}

// writeCLIReference exports the public `ao` command tree: the commands
// `ao --help` lists, not hidden runtime helpers.
func writeCLIReference(w io.Writer) error {
	root := cli.NewRootCommand(cli.Deps{Out: io.Discard, Err: io.Discard})
	root.InitDefaultHelpFlag()
	ref := cliReference{GlobalFlags: exportFlags(root.PersistentFlags(), nil), Commands: exportCommands(root)}
	encoder := json.NewEncoder(w)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)
	return encoder.Encode(ref)
}

func exportCommands(parent *cobra.Command) []cliCommand {
	var out []cliCommand
	for _, cmd := range parent.Commands() {
		if !cmd.IsAvailableCommand() || cmd.Name() == "help" {
			continue
		}
		cmd.InitDefaultHelpFlag()
		out = append(out, cliCommand{
			Path:        cmd.CommandPath(),
			Use:         cmd.UseLine(),
			Short:       strings.TrimSpace(cmd.Short),
			Long:        strings.TrimSpace(cmd.Long),
			Example:     strings.TrimRight(cmd.Example, "\n "),
			Aliases:     cmd.Aliases,
			Runnable:    cmd.Runnable(),
			Flags:       exportFlags(cmd.Flags(), cmd.Root().PersistentFlags()),
			Subcommands: exportCommands(cmd),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

func exportFlags(set, globals *pflag.FlagSet) []cliFlag {
	var out []cliFlag
	set.VisitAll(func(f *pflag.Flag) {
		if f.Hidden || f.Deprecated != "" || f.Name == "help" {
			return
		}
		if globals != nil && globals.Lookup(f.Name) == f {
			return
		}
		name, usage := pflag.UnquoteUsage(f)
		def := f.DefValue
		if def == "false" || def == "[]" {
			def = ""
		}
		out = append(out, cliFlag{Name: f.Name, Shorthand: f.Shorthand, Type: name, Default: def, Usage: usage})
	})
	return out
}
