package cli

import (
	"context"
	"io"
	"net/http"
	"slices"
	"strings"
)

// browserEngineCommands are agent-browser commands an agent sends in the
// engine's own syntax (`ao browser find role button click --name Save`). They
// reach the session's Browser panel as written, behind the same approval gate
// as the host's remote agent browser. Keep in step with AGENT_ENGINE_COMMANDS
// in frontend/src/main/agent-browser-runtime.ts, which the panel enforces.
var browserEngineCommands = map[string]bool{"find": true, "is": true, "diff": true}

// browserGetProperties are the `get` forms Orchestrator's own `get` answers;
// any other (`get box @e3`, `get attr @e3 href`) is the engine's.
var browserGetProperties = map[string]bool{"url": true, "title": true, "text": true, "value": true, "checked": true}

// isBrowserEngineCommand reports whether args (the words after `browser`)
// are a command in the engine's own syntax.
func isBrowserEngineCommand(args []string) bool {
	if len(args) == 0 {
		return false
	}
	if browserEngineCommands[args[0]] {
		return true
	}
	return args[0] == "get" && len(args) > 1 && !strings.HasPrefix(args[1], "-") && !browserGetProperties[args[1]]
}

// runBrowserEngineCommand sends one engine command to this host's daemon,
// which asks the user first when it may be consequential, and prints the
// engine's output. Page content stays inside the untrusted-content markers;
// --json prints the engine's JSON as is.
func runBrowserEngineCommand(ctx context.Context, deps Deps, args []string) error {
	sessionID, capability, err := currentBrowserIdentity()
	if err != nil {
		return err
	}
	c := &commandContext{deps: deps}
	stderr := deps.Err
	if stderr == nil {
		stderr = io.Discard
	}
	var out remoteBrowserResponse
	err = withApprovalHint(stderr, func() error {
		return c.doJSONPathWithHeadersAndTimeout(
			ctx,
			http.MethodPost,
			"/api/v1/browser/engine-commands",
			map[string]any{"sessionId": sessionID, "args": args},
			&out,
			map[string]string{browserCapabilityHeader: capability},
			browserCommandTimeout,
		)
	})
	if err != nil {
		return err
	}
	if out.Output = strings.TrimRight(out.Output, "\n"); out.Output != "" && !slices.Contains(args, "--json") {
		out.Output = browserUntrustedText(out.Output)
	}
	return relayRemoteBrowserResponse(deps, out)
}
