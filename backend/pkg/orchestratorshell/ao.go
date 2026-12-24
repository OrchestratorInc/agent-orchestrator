package orchestratorshell

import (
	"slices"
	"strings"
)

// AOCommandAllowed reports whether an orchestrator may run the ao command named by path, such as "pane", "run".
func (s Shell) AOCommandAllowed(path ...string) bool {
	args := make([]arg, len(path))
	for i, name := range path {
		args[i] = arg{text: name, literal: true}
	}
	_, _, reason := s.aoCommand(args)
	return reason == ""
}

// aoCommand finds the command and the arguments after it, or why it may not run.
func (s Shell) aoCommand(args []arg) (name string, rest []arg, reason string) {
	for len(args) > 0 && args[0].literal && args[0].text == "--json" {
		args = args[1:]
	}
	if len(args) == 0 {
		return "", nil, ""
	}
	if !args[0].literal {
		return "", nil, "a computed command is not allowed"
	}
	group := args[0].text
	if group == "--help" || group == "-h" || group == "--version" {
		return "", nil, ""
	}
	subs, ok := s.aoCommands[group]
	if !ok {
		return "", nil, group + " is not allowed for an orchestrator"
	}
	args = args[1:]
	if subs == nil {
		return group, args, ""
	}
	for len(args) > 0 && args[0].literal && args[0].text == "--json" {
		args = args[1:]
	}
	if len(args) == 0 || (args[0].literal && (args[0].text == "--help" || args[0].text == "-h")) {
		return group, nil, ""
	}
	if !args[0].literal || !slices.Contains(subs, args[0].text) {
		return "", nil, "only " + group + " " + strings.Join(subs, "/") + " are allowed for an orchestrator"
	}
	return group + " " + args[0].text, args[1:], ""
}

func checkAO(c *checker, args []arg) string {
	name, rest, reason := c.shell.aoCommand(args)
	if reason != "" {
		return reason
	}
	switch name {
	case "artifact get":
		return c.aoOutput(rest, true, "--output", "-o")
	case "render":
		return c.aoOutput(rest, false, "--out")
	case "pane split":
		return checkPaneSplit(rest)
	case "browser screenshot":
		for _, a := range rest {
			if !a.literal || (!strings.HasPrefix(a.text, "-") && !c.writable(a.text)) {
				return "screenshots may be saved only in the artifacts folder"
			}
		}
	}
	return ""
}

// checkPaneSplit leaves out --run, which types a command into the user's terminal.
func checkPaneSplit(args []arg) string {
	for _, a := range args {
		if !a.literal {
			return "computed pane split arguments are not allowed"
		}
		name, _, _ := strings.Cut(a.text, "=")
		if strings.HasPrefix(name, "-") && !slices.Contains([]string{"--beside", "--side", "--json", "--help", "-h"}, name) {
			return "pane split " + name + " is not allowed for an orchestrator"
		}
	}
	return ""
}

// aoOutput allows an output flag that names standard output or a writable path.
func (c *checker) aoOutput(args []arg, required bool, flags ...string) string {
	const refused = "files may be saved only in the artifacts folder; name one with "
	found := false
	for i, a := range args {
		if a.literal && a.text == "--" {
			break
		}
		for _, flag := range flags {
			value, named := strings.CutPrefix(a.text, flag)
			if !named {
				continue
			}
			literal := a.literal
			switch {
			case value == "" && i+1 < len(args):
				value, literal = args[i+1].text, args[i+1].literal
			case strings.HasPrefix(flag, "--") && !strings.HasPrefix(value, "="):
				continue
			default:
				value = strings.TrimPrefix(value, "=")
			}
			found = true
			if !literal || (value != "-" && !c.writable(value)) {
				return refused + flags[0]
			}
		}
		// An argument the parser cannot read could be the flag itself.
		if !a.literal && (a.text == "" || strings.HasPrefix(a.text, "-")) {
			return refused + flags[0]
		}
	}
	if required && !found {
		return refused + flags[0]
	}
	return ""
}
