package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

// browserOrchestratorCommands are the `ao browser` commands Orchestrator
// defines itself: they have no agent-browser equivalent, or they add what the
// engine lacks (the visible panel, saved credentials, the browser target).
// Every other command is agent-browser's, written in its own syntax.
var browserOrchestratorCommands = map[string]bool{
	"status": true, "open": true, "fill-secret": true, "login": true, "unhighlight": true,
	"devtools": true, "screenshot": true, "network": true, "target": true, "chrome": true,
	"batch": true, "console": true, "errors": true, "help": true, "completion": true,
}

// isBrowserEngineCommand reports whether args (the words after `browser`)
// are a command in agent-browser's own syntax.
func isBrowserEngineCommand(args []string) bool {
	return len(args) > 0 && !strings.HasPrefix(args[0], "-") && !browserOrchestratorCommands[args[0]]
}

// browserEngineCommandWords are the agent-browser commands an agent may run
// in the Browser panel. Keep in step with AGENT_ENGINE_COMMANDS in
// frontend/src/main/agent-browser-runtime.ts, which the panel enforces; this
// copy lets a batch reject a typo before any step runs.
var browserEngineCommandWords = map[string]bool{
	"snapshot": true, "click": true, "dblclick": true, "fill": true, "type": true,
	"press": true, "check": true, "uncheck": true, "select": true, "drag": true,
	"hover": true, "focus": true, "highlight": true, "scrollintoview": true, "scroll": true,
	"get": true, "is": true, "find": true, "wait": true, "diff": true,
	"tab": true, "frame": true, "dialog": true,
}

var browserRefPattern = regexp.MustCompile(`^@?e\d+$`)

func isBrowserRef(word string) bool { return browserRefPattern.MatchString(word) }

// browserRef is a ref the way Orchestrator's actions take it: `e3`, not `@e3`.
func browserRef(word string) string { return strings.TrimPrefix(word, "@") }

// browserEngineWords splits an engine command into its positional words and
// its flags. Flags in valueFlags take the next word; any other flag is a
// switch. A word after `--` is always positional.
func browserEngineWords(argv []string, valueFlags ...string) (positional []string, flags map[string]string) {
	flags = map[string]string{}
	for i := 0; i < len(argv); i++ {
		word := argv[i]
		if word == "--" {
			positional = append(positional, argv[i+1:]...)
			break
		}
		if !strings.HasPrefix(word, "-") || len(word) == 1 {
			positional = append(positional, word)
			continue
		}
		name, value, hasValue := strings.Cut(word, "=")
		if !hasValue && slices.Contains(valueFlags, name) && i+1 < len(argv) {
			value, hasValue = argv[i+1], true
			i++
		}
		if !hasValue {
			value = "true"
		}
		flags[name] = value
	}
	return positional, flags
}

// onlyFlags reports whether every flag set is one of allowed.
func onlyFlags(flags map[string]string, allowed ...string) bool {
	for name := range flags {
		if !slices.Contains(allowed, name) {
			return false
		}
	}
	return true
}

// browserEngineAction turns an agent-browser command into the Orchestrator
// action that runs it, so a click is bound to the element the user approved,
// reports what it changed, and works in Chrome mode too. ok is false for a
// command the panel runs exactly as written: one Orchestrator has no action
// for (`find`, `is`, `diff`), or one that names its element with a CSS
// selector or uses a flag the action does not take.
func browserEngineAction(argv []string) (action string, args map[string]any, ok bool, err error) {
	if len(argv) == 0 {
		return "", nil, false, nil
	}
	command := argv[0]
	if !browserEngineCommandWords[command] {
		// Name only the command word: the rest can hold a typed value.
		return "", nil, false, usageError{fmt.Errorf("unknown browser command %q", command)}
	}
	pos, flags := browserEngineWords(argv[1:], "--amount", "--timeout", "--state", "--text", "--url", "--load")
	// A command naming its element by ref runs as Orchestrator's action; one
	// naming it by CSS selector runs as written. Words miscounted after a ref
	// are a mistake either way.
	var refErr error
	refArgs := func(count int, names ...string) (map[string]any, bool) {
		if len(pos) == 0 || isBrowserRef(pos[0]) && len(pos) != count {
			refErr = usageError{fmt.Errorf("usage: %s <%s>", command, strings.Join(names, "> <"))}
			return nil, false
		}
		if len(pos) != count || !isBrowserRef(pos[0]) {
			return nil, false
		}
		out := map[string]any{}
		for i, name := range names {
			out[name] = pos[i]
			if name == "ref" || name == "targetRef" {
				out[name] = browserRef(pos[i])
			}
		}
		return out, true
	}
	switch command {
	case "snapshot":
		if len(pos) != 0 || !onlyFlags(flags, "-i", "--interactive", "-c", "--compact", "--delta", "--full") {
			return "", nil, false, nil
		}
		if flags["--full"] != "" && flags["--delta"] == "" {
			return "", nil, false, usageError{errors.New("--full requires --delta")}
		}
		// The host waits for the page to settle before reading it, so agents
		// need no wait of their own first.
		args = map[string]any{"interactive": flags["-i"] != "" || flags["--interactive"] != "", "settle": true}
		if flags["--delta"] != "" {
			args["delta"] = true
		}
		if flags["--full"] != "" {
			args["full"] = true
		}
		return "snapshot", args, true, nil
	case "click", "drag":
		if !onlyFlags(flags, "--human") {
			return "", nil, false, nil
		}
		if command == "click" {
			args, ok = refArgs(1, "ref")
		} else if args, ok = refArgs(2, "ref", "targetRef"); ok && !isBrowserRef(pos[1]) {
			ok = false
		}
		if ok && flags["--human"] != "" {
			args["human"] = true
		}
		return command, args, ok, refErr
	case "dblclick", "focus", "hover", "highlight", "scrollintoview", "check", "uncheck":
		if len(flags) != 0 {
			return "", nil, false, nil
		}
		args, ok = refArgs(1, "ref")
		return command, args, ok, refErr
	case "fill", "type":
		if len(flags) != 0 {
			if len(pos) > 0 && isBrowserRef(pos[0]) {
				// The word read as a flag can be the secret being typed.
				return "", nil, false, usageError{errors.New("a flag could not be parsed (details hidden because this step types text); put -- before a value that starts with -")}
			}
			return "", nil, false, nil
		}
		args, ok = refArgs(2, "ref", "text")
		return command, args, ok, refErr
	case "select":
		if len(flags) != 0 {
			return "", nil, false, nil
		}
		args, ok = refArgs(2, "ref", "value")
		return command, args, ok, refErr
	case "press":
		if len(flags) != 0 || len(pos) != 1 {
			return "", nil, false, nil
		}
		return "press", map[string]any{"key": pos[0]}, true, nil
	case "scroll":
		if !onlyFlags(flags, "--amount") || len(pos) > 2 {
			return "", nil, false, nil
		}
		direction, amount := "down", "300"
		if len(pos) > 0 {
			direction = pos[0]
		}
		if len(pos) > 1 {
			amount = pos[1]
		}
		if value := flags["--amount"]; value != "" {
			amount = value
		}
		pixels, convErr := strconv.Atoi(amount)
		if convErr != nil {
			return "", nil, false, usageError{fmt.Errorf("scroll distance must be a number of pixels: %q", amount)}
		}
		return "scroll", map[string]any{"direction": direction, "amount": pixels}, true, nil
	case "get":
		if len(pos) == 0 {
			return "", nil, false, usageError{errors.New("usage: get <property> [ref|selector]")}
		}
		if len(flags) != 0 {
			return "", nil, false, nil
		}
		property := pos[0]
		switch {
		case (property == "url" || property == "title") && len(pos) == 1:
			return "get", map[string]any{"property": property}, true, nil
		case property == "text" && (len(pos) == 1 || len(pos) == 2 && pos[1] == "body"):
			return "get", map[string]any{"property": "text"}, true, nil
		case (property == "text" || property == "value") && len(pos) == 2 && isBrowserRef(pos[1]):
			return "get", map[string]any{"property": property, "ref": browserRef(pos[1])}, true, nil
		}
		return "", nil, false, nil
	case "wait":
		return browserEngineWait(pos, flags)
	case "frame":
		// Frames and dialogs are always Orchestrator's: it binds an approved
		// dialog to the tab that showed it.
		if len(flags) != 0 || len(pos) != 1 || (pos[0] != "main" && !isBrowserRef(pos[0])) {
			return "", nil, false, usageError{errors.New("usage: frame <ref|main>")}
		}
		return "frame", map[string]any{"target": browserRef(pos[0])}, true, nil
	case "dialog":
		if len(flags) != 0 || len(pos) == 0 {
			return "", nil, false, usageError{errors.New("usage: dialog accept [text] | dialog dismiss | dialog status")}
		}
		switch {
		case pos[0] == "accept" && len(pos) <= 2:
			args = map[string]any{"operation": "accept"}
			if len(pos) == 2 {
				args["text"] = pos[1]
			}
			return "dialog", args, true, nil
		case (pos[0] == "dismiss" || pos[0] == "status") && len(pos) == 1:
			return "dialog", map[string]any{"operation": pos[0]}, true, nil
		}
		return "", nil, false, usageError{errors.New("usage: dialog accept [text] | dialog dismiss | dialog status")}
	case "tab":
		// Tabs are always Orchestrator's: it owns which tab is the agent's.
		if len(flags) != 0 {
			return "", nil, false, usageError{errors.New("usage: tab [list] | tab new [url] | tab <tab-id> | tab close [tab-id]")}
		}
		switch {
		case len(pos) == 0 || pos[0] == "list" && len(pos) == 1:
			return "tabs", map[string]any{}, true, nil
		case pos[0] == "new" && len(pos) <= 2:
			args = map[string]any{}
			if len(pos) == 2 {
				args["url"] = pos[1]
			}
			return "tab-new", args, true, nil
		case pos[0] == "close" && len(pos) <= 2:
			args = map[string]any{}
			if len(pos) == 2 {
				args["tabId"] = pos[1]
			}
			return "tab-close", args, true, nil
		case len(pos) == 1:
			return "tab-select", map[string]any{"tabId": pos[0]}, true, nil
		}
		return "", nil, false, usageError{errors.New("usage: tab [list] | tab new [url] | tab <tab-id> | tab close [tab-id]")}
	}
	return "", nil, false, nil
}

// browserEngineWait maps the forms of agent-browser's `wait` that
// Orchestrator's wait runs (so they work in Chrome mode too).
func browserEngineWait(pos []string, flags map[string]string) (string, map[string]any, bool, error) {
	if !onlyFlags(flags, "--text", "--url", "--load", "--state", "--timeout") {
		return "", nil, false, nil
	}
	args := map[string]any{"timeoutMs": 10_000}
	if value := flags["--timeout"]; value != "" {
		ms, err := strconv.Atoi(value)
		if err != nil || ms < 1 || ms > maxBrowserWaitMillis {
			return "", nil, false, usageError{fmt.Errorf("--timeout must be between 1 and %d milliseconds", maxBrowserWaitMillis)}
		}
		args["timeoutMs"] = ms
	}
	state := flags["--state"]
	conditions := 0
	if text := flags["--text"]; text != "" {
		args["text"], conditions = text, conditions+1
	}
	if url := flags["--url"]; url != "" {
		args["url"], conditions = strings.Trim(url, "*"), conditions+1
	}
	if load := flags["--load"]; load != "" {
		if load != "load" && load != "true" {
			return "", nil, false, nil
		}
		args["load"], conditions = true, conditions+1
	}
	if len(pos) == 1 {
		conditions++
		ms, err := strconv.Atoi(pos[0])
		gone := state == "hidden" || state == "detached"
		switch {
		case err == nil && state == "":
			if ms < 1 || ms > maxBrowserWaitMillis {
				return "", nil, false, usageError{fmt.Errorf("a wait must be between 1 and %d milliseconds", maxBrowserWaitMillis)}
			}
			args["ms"] = ms
		case strings.HasPrefix(pos[0], "text=") && gone:
			args["textGone"] = strings.TrimPrefix(pos[0], "text=")
		case gone:
			args["selectorGone"] = pos[0]
		case state == "" || state == "visible" || state == "attached":
			args["selector"] = pos[0]
		default:
			return "", nil, false, nil
		}
	} else if state != "" {
		return "", nil, false, nil
	}
	if conditions > 1 {
		return "", nil, false, usageError{errors.New("choose one wait condition: a time, a selector, --text, --url, or --load")}
	}
	if len(pos) > 1 || conditions == 0 {
		return "", nil, false, nil
	}
	return "wait", args, true, nil
}

// runBrowserEngine runs one command in agent-browser's syntax: as the
// Orchestrator action it maps to, or as written on the Browser panel.
// `--json` (outside a typed value) asks for the structured response.
func (c *commandContext) runBrowserEngine(ctx context.Context, argv []string) error {
	jsonOutput := false
	rest := make([]string, 0, len(argv))
	for i, word := range argv {
		if word == "--" {
			rest = append(rest, argv[i:]...)
			break
		}
		if word == "--json" {
			jsonOutput = true
			continue
		}
		rest = append(rest, word)
	}
	action, args, ok, err := browserEngineAction(rest)
	if err != nil {
		return err
	}
	if !ok {
		if jsonOutput {
			rest = append(rest, "--json")
		}
		return c.runBrowserEngineCommand(ctx, rest)
	}
	cmd := &cobra.Command{}
	cmd.SetContext(ctx)
	cmd.SetOut(c.deps.Out)
	cmd.SetErr(c.deps.Err)
	return c.runBrowserAction(cmd, action, args, jsonOutput)
}

// runBrowserEngineCommand sends one engine command to this host's daemon,
// which asks the user first when it may be consequential, and prints the
// engine's output. Page content stays inside the untrusted-content markers;
// --json prints the engine's JSON as is.
func (c *commandContext) runBrowserEngineCommand(ctx context.Context, args []string) error {
	sessionID, capability, err := currentBrowserIdentity()
	if err != nil {
		return err
	}
	deps := c.deps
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
	jsonOutput := slices.Contains(args, "--json")
	if out.Output = strings.TrimRight(out.Output, "\n"); out.Output != "" && !jsonOutput {
		out.Output = browserUntrustedText(out.Output)
	}
	if out.Change != nil && c.browserResultObserver != nil {
		c.browserResultObserver(args[0], map[string]any{"change": out.Change})
	}
	if err := relayRemoteBrowserResponse(deps, out); err != nil || out.Change == nil || jsonOutput {
		return err
	}
	return writeBrowserChange(deps.Out, out.Change)
}
