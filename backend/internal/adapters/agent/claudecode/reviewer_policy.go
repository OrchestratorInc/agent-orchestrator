package claudecode

import (
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ReviewerAllowedTools is the read-only tool allowlist an AO code reviewer runs
// with, in a terminal pane or a Chat. The reviewer runs headless (no human to
// approve prompts) but must stay read-only, so instead of bypassPermissions —
// which skips the permission system entirely and ignores allow/deny rules — it
// launches in a mode where these rules are honored: allow rules auto-approve
// without prompting, so the reviewer can read the checkout and run the few
// commands it needs (gh pr view/diff/checks to read PR metadata, and printf to
// pipe review JSON into the downstream commands without writing a worktree
// file). Every other call reaches AO, which answers it with
// ReviewerSubmitCommandAllowed (the PermissionRequest hook for a terminal pane,
// the ACP permission policy for a Chat) so the reviewer never stalls. Claude
// Code ≥ 2.1.257 also prompts on Bash commands its analyzer cannot verify
// statically even when an allow rule matches.
//
// Some commands are deliberately left off:
//   - git diff/log/show: their diff option --output=<file> writes a file in any
//     flag position (and abbreviated), so a prefix allow rule would admit
//     writes. Claude Code's own read-only check approves the plain reads in
//     default mode and prompts on --output, which AO then denies.
//   - `ao review submit`: a prefix rule would admit any --session and any
//     --reviews file, skipping the worker-session pin the matcher enforces.
//   - `gh api --method POST .../reviews`: a blanket Bash(gh:*) rule would admit
//     merges, closes, and arbitrary API mutations that a prefix deny list
//     cannot enumerate (flag spellings, flag order, graphql).
//
// Both submit commands therefore go through the matcher only.
var ReviewerAllowedTools = []string{
	"Read",
	"Grep",
	"Glob",
	"Bash(printf:*)",
	"Bash(gh pr view:*)",
	"Bash(gh pr diff:*)",
	"Bash(gh pr checks:*)",
	"Bash(git status:*)",
}

// WorkspaceEditDenials are Claude Code deny rules for every file edit under
// dirs. An Orchestrator V2 orchestrator launches with them: it coordinates
// workers, who edit, and writes only its own artifacts, which AO approves edit
// by edit. Deny rules hold in every permission mode and outrank a user's allow
// rules, so the workspace stays read-only even then. An Edit rule covers every
// built-in tool that edits files; Write is named too in case a version does not.
func WorkspaceEditDenials(dirs ...string) []string {
	var rules []string
	for _, dir := range dirs {
		if dir == "" || !filepath.IsAbs(dir) {
			continue
		}
		pattern := claudeAbsolutePattern(filepath.Clean(dir)) + "/**"
		rules = append(rules, "Edit("+pattern+")", "Write("+pattern+")")
	}
	return rules
}

// claudeAbsolutePattern writes an absolute path the way Claude Code permission
// rules take one: "//" then the path, with a Windows drive as its letter.
func claudeAbsolutePattern(path string) string {
	slashed := filepath.ToSlash(path)
	if volume := filepath.VolumeName(path); len(volume) == 2 && volume[1] == ':' {
		slashed = "/" + strings.ToLower(volume[:1]) + strings.TrimPrefix(slashed, volume)
	}
	return "/" + strings.TrimSuffix(slashed, "/")
}

// ReviewerDisallowedTools hard-denies the write paths as defense in depth, so a
// misbehaving model cannot edit files or move the branch even if a future
// allowlist entry would otherwise admit it.
var ReviewerDisallowedTools = []string{
	// A reviewer needs no MCP tool, and the user's Claude config may allow one
	// that writes; an allow rule would approve it without reaching AO.
	"mcp__*",
	"Edit",
	"Write",
	"NotebookEdit",
	"Bash(git push:*)",
	"Bash(git commit:*)",
	// The reviewer must never merge. No allow rule admits it, so this only
	// documents the intent and survives a future broader gh allow entry.
	"Bash(gh pr merge:*)",
	// No human answers a headless reviewer. A Chat client that renders forms
	// would otherwise turn this tool into a question that waits forever.
	"AskUserQuestion",
}

// reviewerSubmitJSONLiteral is a single-quoted shell literal. An embedded single
// quote may use either common escape: quote-backslash-quote-quote, or a
// double-quoted quote between closing and reopening quotes. Neither can expand
// anything, and models pick either one for apostrophes in review text.
const reviewerSubmitJSONLiteral = `'[^']*(?:(?:'\\''|'"'"')[^']*)*'`

// Both transports accept only the same two downstream commands.
const reviewerSubmitCommand = `(?:` + ports.ReviewPostCommandPattern +
	`|ao review submit --session (?P<session>[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*) ` + ports.ReviewRunArgsPattern + `)`

var reviewerSubmitPipe = regexp.MustCompile(`^printf '%s' ` + reviewerSubmitJSONLiteral + ` \| ` + reviewerSubmitCommand + `$`)
var reviewerSubmitHeredoc = regexp.MustCompile(`^` + reviewerSubmitCommand + ` <<'` + ports.ReviewSubmitHeredocDelimiter + `'\n(?P<body>(?s:.*\n)?)` + ports.ReviewSubmitHeredocDelimiter + `\n?$`)

// Unquoted only: the shell strips quotes, which would hide a flag such as '--output=x'.
const reviewerReadWord = `[A-Za-z0-9_@%+=:,./~^-]+`

const reviewerReadJQ = `'[^'\n]*'`

// RTK's PreToolUse hook rewrites read commands to `rtk <command>` before the permission check.
var reviewerRTKReadCommand = regexp.MustCompile(`^rtk (?:` +
	`(?:git (?:diff|show|log|status)|gh pr (?:view|diff|checks))(?: ` + reviewerReadWord + `)*` +
	`|gh api repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/[A-Za-z0-9_./=%:@~+,-]+(?: (?:--paginate|--slurp|(?:--jq|-q) ` + reviewerReadJQ + `))*` +
	`)$`)

// These write a file, run a helper, read outside the checkout, or never return.
var reviewerReadBannedFlags = []string{"--output", "--ext-diff", "--textconv", "--no-index", "--watch", "--web"}

// gh runs --jq with the process environment, so env and $ENV print its secrets.
// `.env` is a response field, but `..env` and `1.env` are not.
var reviewerJQEnvironment = regexp.MustCompile(`(?i)(?:^|[^.\w]|[.\d]\.)env\b`)

var reviewerJQString = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)

var reviewerJQLiteral = regexp.MustCompile(reviewerReadJQ)

var reviewerPathOutside = regexp.MustCompile(`^(?:/|~|[A-Za-z]:)`)

// ReviewerReadCommandAllowed reports whether command is an RTK-rewritten read-only git or gh command.
func ReviewerReadCommandAllowed(command string) bool {
	command = strings.TrimSpace(command)
	if !reviewerRTKReadCommand.MatchString(command) {
		return false
	}
	words := strings.Fields(command)
	if words[1] == "gh" && words[2] == "api" {
		return !escapesDirectory(words[3]) && !strings.Contains(strings.ToLower(words[3]), "%2e") &&
			!slices.ContainsFunc(reviewerJQLiteral.FindAllString(command, -1), jqReadsEnvironment)
	}
	for i, word := range words[3:] {
		if words[1] == "gh" {
			filter, ok := strings.CutPrefix(word, "--jq")
			if !ok {
				_, filter, ok = cutShortOptionValue(word, "Rqt")
				ok = ok && strings.HasPrefix(filter, "q")
				filter = strings.TrimPrefix(filter, "q")
			}
			if ok && filter == "" && i+4 < len(words) {
				filter = words[i+4]
			}
			if ok && jqReadsEnvironment(filter) {
				return false
			}
		}
		if !strings.HasPrefix(word, "-") {
			// git diff compares files outside the checkout even without --no-index.
			if words[1] == "git" && (reviewerPathOutside.MatchString(word) || escapesDirectory(word)) {
				return false
			}
			continue
		}
		if !strings.HasPrefix(word, "--") {
			// git -O reads an order file from any path.
			valued, banned := "SG", "O"
			if words[1] == "gh" {
				valued, banned = "Rqt", "w"
			}
			flags, _, _ := cutShortOptionValue(word, valued)
			if strings.HasPrefix(word, "-o") || strings.Contains(flags, banned) {
				return false
			}
			continue
		}
		name, _, _ := strings.Cut(word, "=")
		if strings.HasPrefix(name, "--output") {
			return false
		}
		for _, banned := range reviewerReadBannedFlags {
			// git accepts any unambiguous abbreviation of a flag.
			if len(name) >= 3 && strings.HasPrefix(banned, name) {
				return false
			}
		}
	}
	return true
}

// cutShortOptionValue splits a word such as `-pSFOO` before the first option in valued, which takes the rest as its value.
func cutShortOptionValue(word, valued string) (flags, rest string, found bool) {
	if !strings.HasPrefix(word, "-") || strings.HasPrefix(word, "--") {
		return word, "", false
	}
	if i := strings.IndexAny(word, valued); i >= 0 {
		return word[:i], word[i:], true
	}
	return word, "", false
}

func jqReadsEnvironment(filter string) bool {
	// An interpolated string runs code, so only filters without one have their strings ignored.
	if !strings.Contains(filter, `\(`) {
		filter = reviewerJQString.ReplaceAllString(filter, `""`)
	}
	return reviewerJQEnvironment.MatchString(filter)
}

func escapesDirectory(path string) bool {
	return slices.Contains(strings.Split(path, "/"), "..")
}

// ReviewerCommandAllowed admits the exact submit shapes and RTK-rewritten read commands.
func ReviewerCommandAllowed(command, workerSessionID string) bool {
	return ReviewerReadCommandAllowed(command) || ReviewerSubmitCommandAllowed(command, workerSessionID)
}

// ReviewerSubmitCommandAllowed validates the whole shell command for both a
// reviewer pane and Chat. A missing worker id indicates a broken launch.
func ReviewerSubmitCommandAllowed(command, workerSessionID string) bool {
	if workerSessionID == "" {
		return false
	}
	command = strings.TrimSpace(command)
	if m := reviewerSubmitPipe.FindStringSubmatch(command); m != nil {
		session := m[reviewerSubmitPipe.SubexpIndex("session")]
		return session == "" || session == workerSessionID
	}
	m := reviewerSubmitHeredoc.FindStringSubmatch(command)
	if m == nil {
		return false
	}
	// An interior terminator would end the body before the validated end.
	for _, line := range strings.Split(m[reviewerSubmitHeredoc.SubexpIndex("body")], "\n") {
		if line == ports.ReviewSubmitHeredocDelimiter {
			return false
		}
	}
	session := m[reviewerSubmitHeredoc.SubexpIndex("session")]
	return session == "" || session == workerSessionID
}
