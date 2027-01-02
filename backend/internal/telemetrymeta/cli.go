package telemetrymeta

import "strings"

// NormalizeCommandPath canonicalizes command paths received from current CLIs
// and best-effort legacy loopback callers before cost-control classification.
func NormalizeCommandPath(commandPath string) string {
	return strings.ToLower(strings.Join(strings.Fields(commandPath), " "))
}

// IsRoutineInternalCLICommand reports whether a successful CLI invocation is
// routine desktop/agent plumbing rather than product usage.
func IsRoutineInternalCLICommand(commandPath string) bool {
	normalized := NormalizeCommandPath(commandPath)
	for _, routine := range routineInternalCLICommands {
		if normalized == routine || strings.HasPrefix(normalized, routine+" ") {
			return true
		}
	}
	return false
}

var routineInternalCLICommands = []string{
	"ao status",
	"ao session ls",
	"ao session top",
	"ao session tree",
	"ao session get",
	"ao session history",
	"ao project ls",
	"ao project get",
	"ao orchestrator ls",
	"ao orchestrator get",
	"ao subagent ls",
	"ao hooks",
	"ao pty-host",
	"ao browser-host",
	"ao unreal-provider",
	"ao chat-bridge",
	"ao codex-login",
	"ao claude-login",
	"ao opencode-v2-auth",
}

// CLIActorType infers the actor for legacy loopback CLI telemetry requests that
// predate the explicit actor_type field. Unknown actor-less commands are treated
// as system activity so foreign/local automation cannot inflate DAU by default.
func CLIActorType(actorType, commandPath string) string {
	normalized := NormalizeCommandPath(commandPath)
	if _, ok := legacyActorlessSystemCLICommands[normalized]; ok {
		return "system"
	}

	switch actorType {
	case "agent", "user":
		return actorType
	case "system":
		return "system"
	}

	if _, ok := legacyActorlessUserCLICommands[normalized]; ok {
		return "user"
	}
	switch normalized {
	case "ao hooks", "ao report", "ao artifact", "ao artifact add", "ao artifact ls", "ao artifact get", "ao artifact share", "ao artifact unshare", "ao artifact shares", "ao cloud advise", "ao cloud suggest",
		"ao folder", "ao folder list", "ao folder create", "ao folder rename", "ao folder delete", "ao folder add", "ao folder remove",
		"ao follow-up", "ao follow-up in", "ao follow-up watch", "ao follow-up list", "ao follow-up cancel",
		"ao pr watch", "ao pr watch ls", "ao pr watch cancel",
		"ao routine", "ao routine add", "ao routine list", "ao routine remove", "ao routine pause", "ao routine resume",
		"ao orchestrator routine", "ao orchestrator routine add", "ao orchestrator routine list", "ao orchestrator routine remove",
		"ao orchestrator routine pause", "ao orchestrator routine resume", "ao orchestrator set-objective-rules", "ao orchestrator suggest-objective",
		"ao secrets", "ao skills list", "ao skills fetch", "ao skills save", "ao repo-request", "ao slack", "ao slack send", "ao worker", "ao worker pause":
		return "agent"
	}
	return "system"
}

var legacyActorlessSystemCLICommands = map[string]struct{}{
	"ao agent-process":           {},
	"ao agent-process supervise": {},
	"ao browser-host":            {},
	"ao chat-host":               {},
	"ao completion":              {},
	"ao daemon":                  {},
	"ao help":                    {},
	"ao pty-host":                {},
	"ao start":                   {},
	"ao unreal-provider":         {},
	"ao chat-bridge":             {},
}

var legacyActorlessUserCLICommands = map[string]struct{}{

	"ao account":                                {},
	"ao account default":                        {},
	"ao account ls":                             {},
	"ao account show":                           {},
	"ao account switch":                         {},
	"ao agent":                                  {},
	"ao agent default":                          {},
	"ao agent default clear":                    {},
	"ao agent default set":                      {},
	"ao agent default standalone":               {},
	"ao agent ls":                               {},
	"ao agent models":                           {},
	"ao automation":                             {},
	"ao automation create":                      {},
	"ao automation delete":                      {},
	"ao automation get":                         {},
	"ao automation list":                        {},
	"ao automation run":                         {},
	"ao automation runs":                        {},
	"ao automation update":                      {},
	"ao browser":                                {},
	"ao browser act":                            {},
	"ao browser check":                          {},
	"ao browser click":                          {},
	"ao browser console":                        {},
	"ao browser dblclick":                       {},
	"ao browser devtools":                       {},
	"ao browser devtools close":                 {},
	"ao browser devtools open":                  {},
	"ao browser dialog":                         {},
	"ao browser dialog accept":                  {},
	"ao browser dialog dismiss":                 {},
	"ao browser dialog status":                  {},
	"ao browser drag":                           {},
	"ao browser errors":                         {},
	"ao browser fill":                           {},
	"ao browser fill-secret":                    {},
	"ao browser login":                          {},
	"ao browser focus":                          {},
	"ao browser frame":                          {},
	"ao browser get":                            {},
	"ao browser highlight":                      {},
	"ao browser hover":                          {},
	"ao browser network":                        {},
	"ao browser network clear":                  {},
	"ao browser network list":                   {},
	"ao browser network start":                  {},
	"ao browser network status":                 {},
	"ao browser network stop":                   {},
	"ao browser open":                           {},
	"ao browser press":                          {},
	"ao browser screenshot":                     {},
	"ao browser scroll":                         {},
	"ao browser scrollintoview":                 {},
	"ao browser select":                         {},
	"ao browser snapshot":                       {},
	"ao browser tab":                            {},
	"ao browser tab close":                      {},
	"ao browser tab new":                        {},
	"ao browser tab select":                     {},
	"ao browser status":                         {},
	"ao browser tabs":                           {},
	"ao browser target":                         {},
	"ao browser batch":                          {},
	"ao browser chrome":                         {},
	"ao browser chrome remove":                  {},
	"ao browser chrome setup":                   {},
	"ao browser chrome status":                  {},
	"ao browser type":                           {},
	"ao browser uncheck":                        {},
	"ao browser unhighlight":                    {},
	"ao browser wait":                           {},
	"ao connector":                              {},
	"ao connector add":                          {},
	"ao connector connect":                      {},
	"ao connector disable":                      {},
	"ao connector disconnect":                   {},
	"ao connector enable":                       {},
	"ao connector import":                       {},
	"ao connector list":                         {},
	"ao connector remove":                       {},
	"ao connector test":                         {},
	"ao device":                                 {},
	"ao device close":                           {},
	"ao device install":                         {},
	"ao device launch":                          {},
	"ao device open":                            {},
	"ao device setup":                           {},
	"ao device status":                          {},
	"ao cloud":                                  {},
	"ao dev":                                    {},
	"ao dev import-projects":                    {},
	"ao doctor":                                 {},
	"ao triage":                                 {},
	"ao import":                                 {},
	"ao launch":                                 {},
	"ao orchestrator":                           {},
	"ao orchestrator done":                      {},
	"ao orchestrator pause":                     {},
	"ao orchestrator set-config":                {},
	"ao orchestrator unpause":                   {},
	"ao pr":                                     {},
	"ao pr merge":                               {},
	"ao pr resolve-comments":                    {},
	"ao pane":                                   {},
	"ao pane close":                             {},
	"ao pane focus":                             {},
	"ao pane interrupt":                         {},
	"ao pane ls":                                {},
	"ao pane read":                              {},
	"ao pane remove":                            {},
	"ao pane run":                               {},
	"ao pane send":                              {},
	"ao pane split":                             {},
	"ao pane ungroup":                           {},
	"ao preview":                                {},
	"ao preview clear":                          {},
	"ao preview start":                          {},
	"ao preview status":                         {},
	"ao preview stop":                           {},
	"ao project":                                {},
	"ao project add":                            {},
	"ao project move":                           {},
	"ao project rm":                             {},
	"ao project set-config":                     {},
	"ao project repo":                           {},
	"ao project repo add":                       {},
	"ao project repo ls":                        {},
	"ao project repo rm":                        {},
	"ao hosts":                                  {},
	"ao login":                                  {},
	"ao logout":                                 {},
	"ao remote":                                 {},
	"ao remote on":                              {},
	"ao remote off":                             {},
	"ao remote pair":                            {},
	"ao remote devices":                         {},
	"ao remote devices revoke":                  {},
	"ao remote view-only":                       {},
	"ao remote-host":                            {},
	"ao remote-host status":                     {},
	"ao remote-host enable":                     {},
	"ao remote-host disable":                    {},
	"ao remote-host link":                       {},
	"ao remote-host pair":                       {},
	"ao remote-host devices":                    {},
	"ao remote-host devices revoke":             {},
	"ao remote-host require-device-credentials": {},
	"ao media":                                  {},
	"ao render":                                 {},
	"ao review":                                 {},
	"ao review cancel":                          {},
	"ao review ls":                              {},
	"ao review post-github":                     {},
	"ao review submit":                          {},
	"ao review trigger":                         {},
	// ao search is a person searching their own history, or an agent searching
	// its own past sessions through --json. It is not daemon-internal work.
	"ao search":               {},
	"ao send":                 {},
	"ao session":              {},
	"ao session answer":       {},
	"ao session claim-pr":     {},
	"ao session cleanup":      {},
	"ao session delete":       {},
	"ao session escalate":     {},
	"ao session exit-agent":   {},
	"ao session fork":         {},
	"ao session interrupt":    {},
	"ao session kill":         {},
	"ao session set-blockers": {},
	"ao session move":         {},
	"ao session rename":       {},
	"ao session resume-agent": {},
	"ao session restore":      {},
	"ao session set-children": {},
	"ao session set-parent":   {},
	"ao session switch":       {},
	"ao session wait":         {},
	"ao setup":                {},
	"ao skills":               {},
	"ao skills install":       {},
	"ao serve":                {},
	"ao service":              {},
	"ao service install":      {},
	"ao service status":       {},
	"ao service uninstall":    {},
	"ao spawn":                {},
	"ao actions":              {},
	"ao actions ls":           {},
	"ao actions show":         {},
	"ao call":                 {},
	"ao computer":             {},
	"ao token":                {},
	"ao token create":         {},
	"ao token ls":             {},
	"ao token revoke":         {},
	"ao update":               {},
	"ao whoami":               {},
	"ao stop":                 {},
	"ao subagent":             {},
	"ao subagent start":       {},
	"ao subagent wait":        {},
	"ao task":                 {},
	"ao task start":           {},
	"ao task status":          {},
	"ao task wait":            {},
	"ao version":              {},

	// Legacy commands observed in PostHog's current billing-period data.
	"ao handoff":                   {},
	"ao project orchestration get": {},
	"ao project orchestration set": {},
	"ao smoke list":                {},
	"ao smoke set":                 {},
}
