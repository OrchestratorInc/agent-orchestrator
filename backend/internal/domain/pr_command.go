package domain

import (
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// gh accepts a repository override before or after "pr", including attached -R.
const repoFlag = `(?:\s+(?:-R(?:=|\s+)?|--repo(?:=|\s+))\S+)?`
const ghPR = `gh(?:\.exe)?` + repoFlag + `\s+pr` + repoFlag

var (
	prChangingCommand     = regexp.MustCompile(`\b(?:` + ghPR + `\s+(?:merge|close|reopen|ready|review|create|new|edit)|glab(?:\.exe)?` + repoFlag + `\s+mr\s+(?:merge|close|reopen|update|approve|create|new)|gh(?:\.exe)?\s+api\b[^\n;&|]*(?:/pulls/\d+/merge|\bmergePullRequest)|git\s+push)\b`)
	shellLineContinuation = regexp.MustCompile(`\\\r?\n`)
)

// CommandMayChangePR reports whether a shell command an agent ran probably
// changed a pull request on the provider. It is only a hint for an early
// re-observe: a false positive costs one fetch, a miss waits for the next poll.
func CommandMayChangePR(command string) bool {
	if strings.Contains(command, "\\\n") || strings.Contains(command, "\\\r\n") {
		command = shellLineContinuation.ReplaceAllString(command, " ")
	}
	return prChangingCommand.MatchString(command)
}

// Only match the start of an actual shell call. A separator inside a quoted
// argument or a here-document must not turn printed examples into ownership.
var prCreatingCommand = regexp.MustCompile(
	`^(?:(?:\S*/)?(?:ba|z|da|fi)?sh\s+-l?c\s+['"]\s*)?` +
		`(?:(?:command|exec|env|noglob)\s+|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*` +
		`(?:\S*[/\\])?(?:` + ghPR + `|glab(?:\.exe)?` + repoFlag + `\s+mr)\s+(?:create|new)(?:\s|$)`)

func createsPR(command string) bool {
	command = strings.TrimSpace(command)
	file, err := syntax.NewParser().Parse(strings.NewReader(command), "")
	if err != nil {
		// A provider may leave an unmatched opening quote around a command.
		// In that case trust only a create at the very start.
		return command != "" && (command[0] == '\'' || command[0] == '"') && prCreatingCommand.MatchString(command[1:])
	}
	found := false
	functions := make(map[string]*syntax.Stmt)
	active := make(map[*syntax.Stmt]bool)
	// Revisit calls after redefinitions, but bound expansion of branching
	// function graphs. This is a static hint, not a shell interpreter.
	remainingCalls := 256
	var positional []*syntax.Word
	var visit func(syntax.Node) bool
	visit = func(n syntax.Node) bool {
		if found {
			return false
		}
		switch node := n.(type) {
		case *syntax.FuncDecl:
			// A declaration is not a call. Follow literal invocations only.
			functions[node.Name.Value] = node.Body
			return false
		case *syntax.CallExpr:
			args := node.Args
			if len(args) == 0 {
				return true
			}
			if body := functions[args[0].Lit()]; body != nil {
				if !active[body] && remainingCalls > 0 {
					remainingCalls--
					active[body] = true
					outer := positional
					positional = args[1:]
					syntax.Walk(body, visit)
					positional = outer
					delete(active, body)
				}
			} else {
				last := args[len(args)-1]
				call := command[args[0].Pos().Offset():last.End().Offset()]
				// A transparent wrapper such as gh() { command gh "$@"; }
				// forwards the original argument boundaries, not shell text to run.
				if len(positional) > 0 && command[last.Pos().Offset():last.End().Offset()] == `"$@"` {
					call = command[args[0].Pos().Offset():last.Pos().Offset()] +
						command[positional[0].Pos().Offset():positional[len(positional)-1].End().Offset()]
				}
				found = prCreatingCommand.MatchString(call)
			}
		}
		return !found
	}
	syntax.Walk(file, visit)
	return found
}

var (
	// createdPRURL is a whole output line holding one GitHub PR or GitLab MR
	// URL, alone or as the value of a shell variable the command echoed.
	createdPRURL = regexp.MustCompile(`^(?:[A-Za-z_][A-Za-z0-9_]*=)?(https://[^\s/?#]+/[^\s?#]+/(?:pull|-/merge_requests)/[1-9][0-9]*)$`)
	// terminalEscape is a colour or hyperlink sequence a CLI adds on a terminal.
	terminalEscape = regexp.MustCompile("\x1b\\[[0-9;?]*[\\x20-\\x2f]*[\\x40-\\x7e]|\x1b\\][^\x07\x1b]*(?:\x07|\x1b\\\\)")
)

// maxCreatedPRURLs bounds how many PRs one command's output can name.
const maxCreatedPRURLs = 16

// CreatedPRURLs returns the pull or merge requests a finished shell command
// opened, read from what it printed. The caller has already established that
// the command succeeded.
//
// Unlike CommandMayChangePR this decides ownership, so it is strict: the
// command must run a create command, and only a URL that is a whole line
// counts. That is how `gh pr create` and `glab mr create` print the new one,
// and, as `NAME=<url>`, how a script echoes the one it captured in a variable.
// A URL inside a sentence, JSON, or a `git log` line is not taken, and neither
// is the one `gh` prints when it refuses because a PR already exists for the
// branch.
func CreatedPRURLs(command, output string) []string {
	if !CommandMayChangePR(command) || !createsPR(command) {
		return nil
	}
	var urls []string
	previous := ""
	lines := strings.FieldsFunc(terminalEscape.ReplaceAllString(output, ""), func(r rune) bool { return r == '\n' || r == '\r' })
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		refused := strings.HasSuffix(previous, "already exists:")
		previous = line
		match := createdPRURL.FindStringSubmatch(line)
		if refused || match == nil || slices.Contains(urls, match[1]) {
			continue
		}
		urls = append(urls, match[1])
		if len(urls) == maxCreatedPRURLs {
			break
		}
	}
	return urls
}
