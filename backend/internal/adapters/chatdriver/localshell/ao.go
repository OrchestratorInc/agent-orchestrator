// Package localshell decides what a local Orchestrator V2 orchestrator may do:
// Policy blocks changing a repo and publishing, and Orchestrator lists the
// desktop CLI's ao commands it may run.
package localshell

import (
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorshell"
)

// Orchestrator holds the ao commands of a local orchestrator.
var Orchestrator = orchestratorshell.New(aoCommands)

// aoCommands lists the ao commands an orchestrator may run. A nil entry allows
// the whole group. Commands that run a program, change this machine or grant
// access are left out, so a new command is refused until it is added here.
var aoCommands = map[string][]string{
	"account":      {"ls", "list", "show", "switch"},
	"actions":      nil,
	"agent":        nil,
	"app":          nil,
	"artifact":     {"add", "get", "ls", "share", "shares", "unshare"},
	"automation":   nil,
	"automations":  nil,
	"browser":      aoBrowserCommands,
	"call":         nil,
	"cloud":        nil,
	"computer":     nil,
	"connector":    {"list", "ls"},
	"connectors":   {"list", "ls"},
	"device":       {"close", "install", "launch", "open", "status"},
	"doctor":       nil,
	"follow-up":    nil,
	"help":         nil,
	"hosts":        nil,
	"media":        nil,
	"orchestrator": nil,
	"pane":         {"close", "focus", "interrupt", "list", "ls", "read", "remove", "split", "ungroup"},
	"pr":           nil,
	"preview":      nil,
	"project":      nil,
	"render":       nil,
	"report":       nil,
	"review":       {"cancel", "execute", "list", "ls", "restart", "stop", "submit", "trigger"},
	"routine":      nil,
	"search":       nil,
	"send":         nil,
	"session":      nil,
	"spawn":        nil,
	"status":       nil,
	"subagent":     nil,
	"task":         nil,
	"token":        {"list", "ls"},
	"version":      nil,
	"whoami":       nil,
}

// aoBrowserCommands leaves out chrome, which registers a program with Chrome,
// and batch, whose input could name a screenshot path.
var aoBrowserCommands = []string{
	"act", "check", "click", "console", "dblclick", "devtools", "dialog", "drag", "errors", "fill", "fill-secret", "focus",
	"frame", "get", "highlight", "hover", "login", "network", "open", "press", "screenshot", "scroll", "scrollintoview",
	"select", "snapshot", "status", "tab", "tabs", "target", "type", "uncheck", "unhighlight", "wait",
}

// Action says why an orchestrator may not run the catalog action id (ao call), or "".
func Action(id string) string {
	changes := strings.HasPrefix(id, "settings.") && id != "settings.get"
	if !changes && !slices.Contains([]string{"account.set-default", "repo-setup.apply", "repo-setup.apply-stream", "webhook.delete", "webhook.set"}, id) {
		return ""
	}
	return id + " changes the user's settings, which an orchestrator can't do; tell the user what to change and link them to ao://settings"
}

// aoSettings says why an ao command that changes settings may not run, or "".
func aoSettings(args []value) string {
	valued := []string{"--input", "--host", "--org", "--model", "--effort", "--agent"}
	ops := operands(args, valued...)
	args = withoutValues(args, valued)
	if len(ops) < 2 || dryRun("ao", args) || enabled(args, "--help", "-h") {
		return ""
	}
	switch ops[0].text {
	case "call":
		if !ops[1].known {
			return "name the ao call action directly"
		}
		return Action(ops[1].text)
	case "agent":
		if !ops[1].known && len(ops) > 2 {
			return "name the ao agent command directly"
		}
		if ops[1].text == "default" && len(ops) > 2 {
			return "ao agent default " + ops[2].text + " changes the user's settings, which an orchestrator can't do; tell the user what to change and link them to ao://settings"
		}
	}
	return ""
}

// withoutValues drops the value that follows each of flags.
func withoutValues(args []value, flags []string) []value {
	var out []value
	for i := 0; i < len(args); i++ {
		out = append(out, args[i])
		if slices.Contains(flags, args[i].text) {
			i++
		}
	}
	return out
}
