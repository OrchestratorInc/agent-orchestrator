package domain

import (
	"slices"
	"testing"
)

func TestCommandMayChangePR(t *testing.T) {
	for command, want := range map[string]bool{
		"gh pr merge --admin --squash":                    true,
		"gh -R acme/repo pr merge 10655 --squash --admin": true,
		"gh --repo=acme/repo pr close 4":                  true,
		"cd /tmp/repo && gh pr close 4":                   true,
		"gh pr reopen 4":                                  true,
		"/opt/homebrew/bin/gh pr ready":                   true,
		"bash -lc 'gh pr review --approve'":               true,
		"gh -Racme/repo pr create":                        true,
		"gh pr create --fill":                             true,
		"gh pr edit 3 --title x":                          true,
		"gh api -X PUT repos/acme/repo/pulls/10655/merge -f merge_method=squash": true,
		"gh api -X PUT \\\n  repos/acme/repo/pulls/42/merge":                     true,
		"gh api graphql -f query='mutation { mergePullRequest(input:{}) {} }'":   true,
		"glab mr create --fill":               true,
		"glab mr merge 42 --squash":           true,
		"glab -R group/repo mr close 42":      true,
		`C:\tools\gh.exe pr create --fill`:    true,
		"git status; git push -u origin HEAD": true,
		"gh pr view 3":                        false,
		"gh api repos/acme/repo/pulls/10655":  false,
		"gh pr checks":                        false,
		"gh issue close 3":                    false,
		"git status":                          false,
		"git fetch origin":                    false,
		"":                                    false,
	} {
		if got := CommandMayChangePR(command); got != want {
			t.Errorf("CommandMayChangePR(%q) = %v, want %v", command, got, want)
		}
	}
}

func TestCreatedPRURLs(t *testing.T) {
	const (
		pr7 = "https://github.com/acme/repo/pull/7"
		pr8 = "https://github.com/acme/repo/pull/8"
		mr3 = "https://gitlab.example.com/group/sub/repo/-/merge_requests/3"
	)
	for _, tc := range []struct {
		name, command, output string
		want                  []string
	}{
		{"short repo", "gh -R acme/repo pr create", pr7, []string{pr7}},
		{"attached repo", "gh -Racme/repo pr create", pr7, []string{pr7}},
		{"long repo", "gh --repo=acme/repo pr create", pr7, []string{pr7}},
		{"unused function", "open_pr() { gh pr --repo acme/repo create --fill; }\necho " + pr7, pr7, nil},
		{"called function", "open_pr() { gh pr create --fill; }; open_pr", pr7, []string{pr7}},
		{"function name as data", "open_pr() { gh pr create; }; echo open_pr", pr7, nil},
		{"redefined function", "open_pr() { gh pr create; }; open_pr() { gh pr view; }; open_pr", pr7, nil},
		{"recursive functions", "unused() { gh pr create; }; a() { b; }; b() { a; }; a", pr7, nil},
		{"updated helper", "run() { action; }; action() { :; }; run; action() { gh pr create; }; run", pr7, []string{pr7}},
		{"forwarded create", `gh() { command gh "$@"; }; gh pr create --fill`, pr7, []string{pr7}},
		{"forwarded literal", `gh() { command gh "$@"; }; gh pr view --template "gh pr create"`, pr7, nil},
		{"read-only override", `gh() { command gh pr view "$@"; }; gh pr create`, pr7, nil},
		{"direct call after declaration", "noop() { :; }\ngh pr --repo acme/repo create --fill", pr7, []string{pr7}},
		{"quoted separator", "printf '%s\\n' 'run; gh -R acme/repo pr create --fill'", pr7, nil},
		{"quoted newline", "printf 'run\ngh pr create'", pr7, nil},
		{"repo mention", "echo gh -R acme/repo pr create", pr7, nil},
		{"gh prints the url last", "gh pr create --draft --fill", "Creating pull request for perf/a into main in acme/repo\n\n" + pr7 + "\n", []string{pr7}},
		{"after other commands", "git push -u origin HEAD && gh pr create --fill", "branch set up\n" + pr7, []string{pr7}},
		{"env, path and alias", "GH_TOKEN=\"a b\" /opt/homebrew/bin/gh pr new --fill", pr7, []string{pr7}},
		{"captured then echoed", "url=$(gh pr create --fill); echo \"$url\"", pr7, []string{pr7}},
		{"captured then echoed as a variable", "PR_URL=$(gh pr create --fill)\necho \"PR_URL=$PR_URL\"\ngh pr comment \"$PR_URL\" -b ok", "PR_URL=" + pr7 + "\n" + pr7 + "#issuecomment-1\n", []string{pr7}},
		{"leftover wrapper quote", "'gh pr create --fill --body $'\"'## Summary", pr7, []string{pr7}},
		{"terminal line endings and colour", "gh pr create --fill", "\x1b[32m" + pr7 + "\x1b[0m\r\n", []string{pr7}},
		{"several in one command", "for b in a b; do gh pr create --head perf/$b --fill; done", pr7 + "\n" + pr8 + "\n" + pr7 + "\n", []string{pr7, pr8}},
		{"glab indents the url", "glab mr create --fill --yes", "!3 Title (perf/a)\n " + mr3 + "\n", []string{mr3}},

		{"read-only gh", "gh pr view 7 --json url -q .url", pr7, nil},
		{"gh pr list", "gh pr list", pr7, nil},
		{"echo", "echo " + pr7, pr7, nil},
		{"git log", "git log --oneline -3", "abc123 Merge " + pr7, nil},
		{"quoted mention is not a command", "echo \"run gh pr create next\"; gh pr view --json url -q .url", pr7, nil},
		{"commit message mention", "git commit -m 'docs: gh pr create flow' && gh pr view -q .url --json url", pr7, nil},
		{"gh refuses an existing pr", "gh pr create --fill; echo done", "a pull request for branch \"perf/a\" into branch \"main\" already exists:\n" + pr7 + "\ndone", nil},
		{"url inside a sentence", "gh pr create --fill", "see " + pr7 + " for details\nurl: " + pr7 + "\n" + pr7 + "#issuecomment-1", nil},
		{"url inside json", "gh pr create --fill", "{\"url\":\"" + pr7 + "\"}", nil},
		{"not a pull request url", "gh pr create --fill", "https://github.com/acme/repo/pull/new/perf/a\nhttps://github.com/acme/repo/issues/7\nhttp://github.com/acme/repo/pull/7", nil},
		{"no output", "gh pr create --web", "", nil},
	} {
		if got := CreatedPRURLs(tc.command, tc.output); !slices.Equal(got, tc.want) {
			t.Errorf("%s: CreatedPRURLs(%q) = %v, want %v", tc.name, tc.command, got, tc.want)
		}
	}
}
