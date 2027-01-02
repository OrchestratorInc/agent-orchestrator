package agyacp

import (
	"path"
	"regexp"
	"runtime"
	"slices"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"
	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/syntax"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

// readOnlyReviewCommandPrefix matches single, unchained read-only git/gh
// inspection commands a headless PR reviewer runs to inspect the diff and PR
// metadata. diff, log, and show must first turn off the diff helpers Git
// config can name. Commands with shell chaining, redirection, expansions, or
// diff flags that write files (--output/-o) or run configured programs
// (--ext-diff/--textconv) are rejected by reviewerReadOnlyCommandAllowed.
var readOnlyReviewCommandPrefix = regexp.MustCompile(
	`^(?:gh\s+pr\s+(?:view|diff|checks)|git\s+(?:(?:diff|log|show)\s+--no-ext-diff\s+--no-textconv|status|rev-parse|merge-base))(?:\s|$)`,
)

var shellMetaPattern = regexp.MustCompile(`[;&|()` + "`" + `<>\r\n]`)
var unsafeDiffFlagPattern = regexp.MustCompile(`^(?:--output(?:=|$)|-o|--ext-diff$|--textconv$)`)

// verboseStatusFlagPattern matches -v, which prints a diff through configured
// textconv helpers and has no flag to turn them off.
var verboseStatusFlagPattern = regexp.MustCompile(`^(?:--v|-[A-Za-z]*v)`)

// shellQuoteStripper covers shells that quote differently from the POSIX parser.
var shellQuoteStripper = strings.NewReplacer(`'`, "", `"`, "", `\`, "", "^", "", "‘", "", "’", "", "“", "", "”", "")

var safeWorkerSessionID = regexp.MustCompile(`^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$`)

const (
	// posixReviewBody has no backslash before a quote, which fish would escape.
	posixReviewBody = `printf '%s' '(?:[^']*[^'\\])?(?:'\\''(?:[^']*[^'\\])?)*'`
	// windowsReviewBodyChar matches the characters the Agy prompt leaves unescaped.
	windowsReviewBodyChar = "[^'$`|;&<>()%^!\r\n]"
)

// agyReadOnlySession runs a review-owned Antigravity Chat in default mode so
// every gated tool call reaches AO, and AO answers every request without
// parking for a human: read-only inspection and the exact review submission
// commands for this worker are allowed once; file edits and mutating commands
// are rejected.
func agyReadOnlySession(cfg acpdriver.LaunchConfig) acpdriver.ReadOnlySession {
	return acpdriver.ReadOnlySession{
		Mode:             modeDefault,
		PermissionPolicy: reviewerPermissionPolicy(strings.TrimSpace(cfg.Env["AO_REVIEW_WORKER_SESSION_ID"])),
	}
}

func reviewerPermissionPolicy(workerSessionID string) acpdriver.PermissionPolicy {
	return func(_ ports.PermissionMode, params acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
		if reviewerToolAllowed(params.ToolCall, workerSessionID) {
			if id, ok := permissionOption(params.Options, acpsdk.PermissionOptionKindAllowOnce); ok {
				return id, true
			}
		}
		for _, kind := range []acpsdk.PermissionOptionKind{
			acpsdk.PermissionOptionKindRejectOnce,
			acpsdk.PermissionOptionKindRejectAlways,
		} {
			if id, ok := permissionOption(params.Options, kind); ok {
				return id, true
			}
		}
		// Nothing to select: cancel rather than park a headless reviewer for a human.
		return acpdriver.CancelPermission, true
	}
}

func reviewerToolAllowed(call acpsdk.ToolCallUpdate, workerSessionID string) bool {
	if call.Kind == nil {
		return false
	}
	switch *call.Kind {
	case acpsdk.ToolKindRead, acpsdk.ToolKindSearch, acpsdk.ToolKindFetch, acpsdk.ToolKindThink:
		return true
	case acpsdk.ToolKindExecute:
		cmd := extractExecuteCommand(call.RawInput)
		if cmd == "" {
			return false
		}
		return reviewerSubmitAllowed(cmd, workerSessionID, runtime.GOOS) ||
			reviewerReadOnlyCommandAllowed(cmd)
	default:
		return false
	}
}

// reviewerSubmitAllowed admits only the worker-pinned ao commands the Agy
// prompt gives. Direct gh api posts would skip ao's run, PR, and commit checks.
func reviewerSubmitAllowed(command, workerSessionID, goos string) bool {
	if !safeWorkerSessionID.MatchString(workerSessionID) {
		return false
	}
	postBody, submitBody, submitArgs := posixReviewBody, posixReviewBody, ports.ReviewRunArgsPattern
	if goos == "windows" {
		postBody = `(?:printf '%s' )?'` + windowsReviewBodyChar + `+'`
		submitBody = `(?:printf '%s' )?'"` + windowsReviewBodyChar + `*"'`
		submitArgs = strings.Replace(submitArgs, "--body -", "--body-json -", 1)
	}
	worker := regexp.QuoteMeta(workerSessionID)
	return regexp.MustCompile(`^(?:` +
		postBody + ` \| ao review post-github --session ` + worker + `|` +
		submitBody + ` \| ao review submit --session ` + worker + ` ` + submitArgs +
		`)$`).MatchString(command)
}

func extractExecuteCommand(raw any) string {
	input, ok := raw.(map[string]any)
	if !ok {
		return ""
	}
	// Antigravity's run_command names its command line CommandLine; other ACP
	// adapters use command or cmd.
	for _, key := range []string{"CommandLine", "command", "cmd"} {
		if v, ok := input[key].(string); ok && strings.TrimSpace(v) != "" {
			return unwrapReviewerShell(strings.TrimSpace(v))
		}
	}
	return ""
}

// unwrapReviewerShell strips a wrapper only when it is the whole command, so
// nothing around the inner script goes unchecked.
func unwrapReviewerShell(command string) string {
	words, ok := literalCommandWords(command)
	if !ok || len(words) != 3 || (words[1] != "-c" && words[1] != "-lc") {
		return command
	}
	dir, shell := path.Split(words[0])
	if !slices.Contains([]string{"", "/bin/", "/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/"}, dir) ||
		!slices.Contains([]string{"sh", "bash", "zsh", "dash", "fish"}, shell) {
		return command
	}
	return strings.TrimSpace(words[2])
}

// literalCommandWords returns the arguments of one simple command after quote
// removal. It refuses anything whose arguments are only known once it runs.
func literalCommandWords(command string) ([]string, bool) {
	file, err := syntax.NewParser(syntax.KeepComments(true)).Parse(strings.NewReader(command), "")
	if err != nil || len(file.Stmts) != 1 || len(file.Last) > 0 {
		return nil, false
	}
	stmt := file.Stmts[0]
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Assigns) > 0 || len(stmt.Redirs) > 0 || len(stmt.Comments) > 0 ||
		stmt.Negated || stmt.Background || stmt.Coprocess {
		return nil, false
	}
	var words []string
	for _, word := range call.Args {
		if !literalWord(word, slices.Contains(words, "--")) || hasBraceExpansion(word) {
			return nil, false
		}
		fields, err := expand.Fields(&expand.Config{}, word)
		if err != nil {
			return nil, false
		}
		words = append(words, fields...)
	}
	return words, true
}

// hasBraceExpansion looks for {a,b}, {1..9} and nested braces without expanding
// them, since a short word can expand to millions. Git's ^{commit} is neither.
func hasBraceExpansion(word *syntax.Word) bool {
	open := false
	for _, part := range word.Parts {
		lit, ok := part.(*syntax.Lit)
		if !ok {
			continue
		}
		for i, char := range lit.Value {
			switch {
			case char == '}':
				open = false
			case open && (char == '{' || char == ',' || strings.HasPrefix(lit.Value[i:], "..")):
				return true
			case char == '{':
				open = true
			}
		}
	}
	return false
}

func literalWord(word *syntax.Word, globAllowed bool) bool {
	for _, part := range word.Parts {
		switch part := part.(type) {
		case *syntax.Lit:
			if !globAllowed && strings.ContainsAny(part.Value, "*?[") {
				return false
			}
		case *syntax.SglQuoted:
			if part.Dollar || strings.HasSuffix(part.Value, `\`) {
				return false
			}
		case *syntax.DblQuoted:
			for _, inner := range part.Parts {
				if _, ok := inner.(*syntax.Lit); !ok || part.Dollar {
					return false
				}
			}
		default:
			return false
		}
	}
	return true
}

func reviewerReadOnlyCommandAllowed(command string) bool {
	command = strings.TrimSpace(command)
	if shellMetaPattern.MatchString(command) || !readOnlyReviewCommandPrefix.MatchString(command) {
		return false
	}
	words, ok := literalCommandWords(command)
	if !ok {
		return false
	}
	isStatus := words[1] == "status"
	return !slices.ContainsFunc(append(words, strings.Fields(shellQuoteStripper.Replace(command))...), func(word string) bool {
		return unsafeDiffFlagPattern.MatchString(word) || isStatus && verboseStatusFlagPattern.MatchString(word)
	})
}

func permissionOption(options []acpsdk.PermissionOption, kind acpsdk.PermissionOptionKind) (acpsdk.PermissionOptionId, bool) {
	for _, opt := range options {
		if opt.Kind == kind {
			return opt.OptionId, true
		}
	}
	return "", false
}
