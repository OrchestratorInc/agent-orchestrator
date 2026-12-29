// Package localshell is the orchestrator policy (pkg/orchestratorpolicy) as the
// desktop applies it to a local V2 orchestrator, with the desktop CLI's ao
// commands it may run. AO Cloud builds the same policy with its own.
package localshell

import (
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorpolicy"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorshell"
)

// Policy is what an orchestrator working in workDir, with its own folder at
// artifacts, may do. approvalRefusal, when set, gives the reason it may not
// approve pull requests now, or "".
func Policy(workDir, artifacts string, approvalRefusal func() string) orchestratorpolicy.Policy {
	policy := orchestratorpolicy.Policy{
		WorkDir: workDir, Artifacts: artifacts, AO: Orchestrator, Merge: "merge pull requests with ao pr merge",
	}
	if approvalRefusal != nil {
		policy.Approve = approvalRefusal()
	}
	return policy
}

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
	"folder":       nil,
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
