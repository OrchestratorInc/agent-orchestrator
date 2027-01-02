package domain

import (
	"regexp"
	"slices"
	"strings"
)

const gitOptionValue = `(?:"[^"\r\n]*"|'[^'\r\n]*'|\\[^\r\n]|[^\s"'\\;&|])+`
const gitGlobalOption = `(?:-[Cc][ \t]+|--(?:git-dir|work-tree|namespace|config-env)(?:=|[ \t]+)|--exec-path=)` + gitOptionValue +
	`|-[pP]|--(?:paginate|no-pager|bare|no-replace-objects|no-optional-locks|no-lazy-fetch|no-advice|(?:literal|glob|noglob|icase)-pathspecs)`

var (
	prChangingCommand     = regexp.MustCompile(`\b(?:gh(?:\.exe)?(?:\s+(?:-R|--repo)(?:=|\s+)\S+)?\s+pr\s+(?:merge|close|reopen|ready|review|create|new|edit)|glab(?:\.exe)?(?:\s+(?:-R|--repo)(?:=|\s+)\S+)?\s+mr\s+(?:merge|close|reopen|update|approve|create|new)|gh(?:\.exe)?\s+api\b[^\n;&|]*(?:/pulls/\d+/merge|\bmergePullRequest))\b`)
	gitPushCommand        = regexp.MustCompile(`\bgit(?:[ \t]+(?:` + gitGlobalOption + `))*[ \t]+push(?:$|[\s;&|)'"><])`)
	shellLineContinuation = regexp.MustCompile(`\\\r?\n`)
)

// CommandMayChangePR reports whether a shell command an agent ran probably
// changed a pull request on the provider. It is only a hint for an early
// re-observe: a false positive costs one fetch, a miss waits for the next poll.
func CommandMayChangePR(command string) bool {
	if strings.Contains(command, "\\\n") || strings.Contains(command, "\\\r\n") {
		command = shellLineContinuation.ReplaceAllString(command, " ")
	}
	return prChangingCommand.MatchString(command) || gitPushCommand.MatchString(command)
}

// prCreatingCommand matches `gh pr create` or `glab mr create` (and their `new`
// aliases) where the shell runs a command: at the start, or after a separator,
// behind any environment assignments and prefix words. A mention inside a
// quoted string or a sentence (`echo "gh pr create"`) is not a command. A shell
// wrapper that opens the whole command is allowed, and so is its quote alone: a
// wrapper that could not be fully removed leaves one there.
var prCreatingCommand = regexp.MustCompile(
	"(?:^(?:(?:\\S*/)?(?:ba|z|da|fi)?sh\\s+-l?c\\s+)?['\"]?|[\\n;&|(){}`])\\s*" +
		`(?:(?:command|exec|env|time|noglob|if|then|else|do|while|until|!)\s+|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*` +
		`(?:\S*[/\\])?(?:gh(?:\.exe)?\s+pr|glab(?:\.exe)?\s+mr)\s+(?:create|new)(?:[\s;&|)]|$)`)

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
	if !prCreatingCommand.MatchString(command) {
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
