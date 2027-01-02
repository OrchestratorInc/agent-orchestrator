package claudecode

import "testing"

func TestReviewerSubmitCommandAllowed(t *testing.T) {
	post := func(body string) string {
		return `printf '%s' '{"event":"COMMENT","body":"` + body + `"}' | ` +
			`gh api --method POST repos/acme/app/pulls/12/reviews --input - --jq '.id'`
	}
	submit := func(session string) string {
		return `printf '%s' 'ok' | ao review submit --session ` + session + ` --run run-1 --verdict approved --body -`
	}
	tests := []struct {
		name    string
		command string
		worker  string
		want    bool
	}{
		{"review POST", post("looks good"), "w-1", true},
		{"apostrophe escaped as '\\''", post(`it'\''s fine`), "w-1", true},
		{"apostrophe escaped as '\"'\"'", post(`it'"'"'s fine`), "w-1", true},
		{"command substitution between quotes", post(`x'"$(id)"'y`), "w-1", false},
		{"unescaped apostrophe", post(`it's fine`), "w-1", false},
		{"chained command", post("ok") + "; touch pwned", "w-1", false},
		{"submit for the worker", submit("w-1"), "w-1", true},
		{"submit for another worker", submit("w-2"), "w-1", false},
		{"submit for a dotted worker id", submit("acme.dev-2"), "acme.dev-2", true},
		{"submit for a dotted prefix of the worker", submit("acme.dev"), "acme.dev-2", false},
		{"submit with a trailing dot", submit("acme."), "acme.", false},
		{"launch without a worker", post("ok"), "", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := ReviewerSubmitCommandAllowed(tt.command, tt.worker); got != tt.want {
				t.Fatalf("ReviewerSubmitCommandAllowed(%q) = %v, want %v", tt.command, got, tt.want)
			}
		})
	}
}

func TestReviewerReadCommandAllowed(t *testing.T) {
	tests := []struct {
		command string
		want    bool
	}{
		{"rtk git diff --stat abc123...def456", true},
		{"rtk git diff abc123...def456 -- backend/main.go", true},
		{"rtk git show --stat abc123", true},
		{"rtk git show abc123", true},
		{"rtk gh pr diff 46", true},
		{"rtk gh pr view 46 --json title", true},
		{"rtk gh api repos/acme/app/compare/abc...def --jq '.files[].filename'", true},
		{"rtk gh api repos/acme/app/pulls/46/files --paginate", true},
		{"git diff abc...def", false},
		{"rtk git diff --output=/tmp/x abc...def", false},
		{"rtk git diff --out /tmp/x", false},
		{"rtk git diff -o /tmp/x", false},
		{"rtk git push origin main", false},
		{"rtk git diff abc; touch /tmp/x", false},
		{"rtk git diff $(id)", false},
		{"rtk git diff abc | sh", false},
		{"rtk git diff abc > /tmp/x", false},
		{"rtk gh pr merge 46", false},
		{"rtk gh api --method POST repos/acme/app/issues", false},
		{"rtk gh api repos/acme/app/issues -X POST", false},
		{"rtk gh api repos/acme/app/issues -f title=x", false},
		{"rtk gh api graphql", false},
		{"rtk git diff '--output=/tmp/x' abc...def", false},
		{"rtk git diff \"--output=/tmp/x\" abc", false},
		{"rtk git diff --'output'=/tmp/x abc", false},
		{"rtk gh api repos/a/b/c&&reboot", false},
		{"rtk gh api repos/a/b/c&ls", false},
		{"rtk gh api repos/a/b/c?x=1", false},
		{"rtk git log --oneline -1", true},
		{"rtk git diff --stat --name-only abc...def", true},
		{"rtk git diff --ext-diff abc", false},
		{"rtk git diff --ext abc", false},
		{"rtk git show --textconv abc", false},
		{"rtk git show --text abc", false},
		{"rtk git show --no-ext-diff --no-textconv abc", true},
		{"rtk gh api repos/a/b/../../../user", false},
		{"rtk gh api repos/a/b/../../../gists", false},
		{"rtk gh api repos/a/b/%2e%2e/%2E%2e/user", false},
		{"rtk gh api repos/a/b/compare/abc...def", true},
		{"rtk git diff --no-index a b", false},
		{"rtk git diff --no-ind a b", false},
		{"rtk git diff /etc/passwd /dev/null", false},
		{"rtk git diff ../../secret a", false},
		{"rtk git diff ~/.netrc a", false},
		{"rtk git diff -w HEAD~1..HEAD -- backend/main.go", true},
		{"rtk git show HEAD~1:backend/main.go", true},
		{"rtk gh pr checks 46", true},
		{"rtk gh pr checks 46 --watch", false},
		{"rtk gh pr view 46 --web", false},
		{"rtk gh pr view 46 --web=true", false},
		{"rtk gh pr view 46 -cw", false},
		{"rtk git diff C:/a C:/b", false},
		{"rtk git diff -O/etc/hostname", false},
		{"rtk git diff -O../../secret", false},
		{"rtk git diff -pO/etc/hostname", false},
		{"rtk gh api repos/o/r/pulls/46 --jq 'env'", false},
		{"rtk gh api repos/o/r/pulls/46 -q '$ENV.GH_TOKEN'", false},
		{"rtk gh api repos/o/r/pulls/46 --jq '[.title, env.GH_TOKEN]'", false},
		{"rtk gh api repos/o/r/deployments --jq '.[].environment'", true},
		{"rtk gh pr view 46 --json title --jq env", false},
		{"rtk gh pr view 46 --json title --jq=env", false},
		{"rtk gh pr view 46 --json title -qenv", false},
		{"rtk gh pr view 46 --json title --jq .title", true},
		{`rtk gh api repos/o/r/pulls/46/files --jq '.[] | select(.filename | contains("env"))'`, true},
		{"rtk gh api repos/o/r/deployments --jq '.[0].env'", true},
		{`rtk gh api repos/o/r/pulls/46 --jq '"\(env.GH_TOKEN)"'`, false},
		{`rtk gh api repos/o/r/pulls/46 --jq '"\(1)" + env.GH_TOKEN + "x"'`, false},
		{`rtk gh api repos/o/r/pulls/46 --jq '"a\"" + env.GH_TOKEN + "x"'`, false},
		{"rtk gh api repos/o/r/pulls/46 --jq '.title' --jq '$ENV.GH_TOKEN'", false},
		{"rtk gh pr view feature/env", true},
		{"rtk gh pr view 46 --json title -q env", false},
		{"rtk gh pr view 46 --json title -cqenv", false},
		{"rtk gh pr view 46 --json title -q=env.GH_TOKEN", false},
		{"rtk gh pr view 46 -Rowner/www", true},
		{"rtk gh pr view 46 -cw", false},
		{"rtk git diff -SFOO", true},
		{"rtk git log -pGTODO", true},
		{"rtk git diff -pO/etc/passwd", false},
		{"rtk rm -rf /", false},
		{"rtk git diff\ntouch /tmp/x", false},
	}
	for _, tt := range tests {
		if got := ReviewerReadCommandAllowed(tt.command); got != tt.want {
			t.Errorf("ReviewerReadCommandAllowed(%q) = %v, want %v", tt.command, got, tt.want)
		}
	}
}

func TestReviewerSubmitCommandRejectsRTKPrefix(t *testing.T) {
	post := `printf '%s' '{"event":"COMMENT","body":"ok"}' | rtk gh api --method POST repos/acme/app/pulls/12/reviews --input - --jq '.id'`
	if ReviewerCommandAllowed(post, "w-1") {
		t.Fatalf("rtk-prefixed review POST must be denied")
	}
}
