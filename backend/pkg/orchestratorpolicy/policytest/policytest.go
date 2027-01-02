// Package policytest holds the commands every host of an Orchestrator V2
// orchestrator must answer alike. The desktop and AO Cloud run them through
// their own Claude (ACP) and Codex handling, so a host that decides differently
// fails its tests.
package policytest

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Fixture is an orchestrator's workspace, its artifacts folder and a repo.
type Fixture struct {
	WorkDir, Artifacts, Repo string
}

// New creates the folders of a Fixture. The workspace is itself a checkout, and
// the artifacts are in the repo, so only the policy's exemption lets them be written.
func New(t testing.TB) Fixture {
	t.Helper()
	root := t.TempDir()
	f := Fixture{WorkDir: filepath.Join(root, "work"), Artifacts: filepath.Join(root, "repo", "artifacts", "ao-1"), Repo: filepath.Join(root, "repo")}
	for _, dir := range []string{filepath.Join(f.WorkDir, ".git"), f.Artifacts, filepath.Join(f.Repo, ".git")} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

// Expand puts the fixture's folders in place of /WORK, /REPO and /ART.
func (f Fixture) Expand(command string) string {
	return strings.NewReplacer("/WORK", f.WorkDir, "/REPO", f.Repo, "/ART", f.Artifacts).Replace(command)
}

// ShellCommand is command as Codex sends it: the argument of a login shell.
func ShellCommand(command string) string {
	return "/bin/bash -lc '" + strings.ReplaceAll(command, "'", `'"'"'`) + "'"
}

// Case is a command and part of the reason it is refused with, or "" when it runs.
type Case struct {
	Command, Refused string
}

// Cases uses only ao commands that every host has.
var Cases = []Case{
	// Ordinary commands.
	{"ls -la /REPO", ""}, {"sed -n 1,80p /REPO/a.md; date", ""}, {"timeout 20 curl -sL https://example.com -o /tmp/ov2-page.html", ""},
	{"python3 -c 'print(1)'", ""}, {"node -e 'console.log(1)'", ""}, {"for n in 1 2; do gh pr view $n > /tmp/ov2-pr-$n.json; done", ""},
	{"cd /REPO && go test ./... 2>&1 | tail -5", ""}, {"D=$(mktemp -d); echo x > \"$D/a\"; rm -rf \"$D\"", ""},
	{"echo hi > /tmp/ov2-note.md", ""}, {"cat <<'EOF' > /ART/plan.md\n# git push\nEOF", ""}, {"curl -s -X POST https://example.com -d x=1", ""},
	{"git status", ""}, {"git -C /REPO log --oneline -3", ""}, {"git fetch origin main", ""}, {"git show HEAD:a.go | head", ""},
	{"ao spawn --prompt 'git push and open a PR'", ""}, {"ao send --session ao-2 --message 'run gh pr create'", ""},
	// GitHub, short of changing or publishing a repo.
	{"gh pr close 12", ""}, {"gh pr close 12 --comment 'Superseded by #13'", ""}, {"ao session kill ao-2 && gh pr close 12", ""},
	{"gh pr comment 4 --body hi", ""}, {"gh pr view 4 --json state", ""}, {"gh issue create -t x -b y", ""}, {"gh issue comment 4 --body hi", ""},
	{"gh issue close 4", ""}, {"gh api repos/o/r/issues/1/comments -f body=x", ""}, {"gh api repos/o/r/pulls/1", ""},
	// Files in a repo or the workspace.
	{"echo x > /REPO/main.go", "files in a repo"}, {"echo x > main.go", "files in a repo"}, {"sed -i s/a/b/ /REPO/main.go", "files in a repo"},
	{"rm -rf /REPO", "files in a repo"}, {"cp /tmp/a /WORK/a", "files in a repo"}, {"cd /REPO && touch new.go", "files in a repo"},
	{"python3 -c 'print(1)' > /REPO/out.txt", "files in a repo"}, {"git -C /REPO diff --output=/REPO/x", "files in a repo"},
	// Git and publishing.
	{"git commit -am wip", "git commit changes"}, {"git push origin HEAD", "can't push"}, {"git -C /REPO commit -m x", "git commit changes"},
	{"git -C /REPO push", "can't push"}, {"git checkout -b x", "git checkout changes"}, {"gh pr create --fill", "gh pr create"},
	{"gh pr merge 4 --squash", "merge"}, {"gh repo create app", "gh repo create"}, {"gh release create v1", "gh release create"},
	{"gh workflow run deploy.yml", "gh workflow run"}, {"gh secret set X", "gh secret set"}, {"npm publish", "publishes"}, {"docker push o/r", "publishes"},
	{"ao token create", "not available"},
	// One refused part refuses the whole command.
	{"ao session kill ao-2 && gh pr merge 12", "merge"}, {"git status; git push", "can't push"}, {"gh pr close 12 || git push", "can't push"},
	{"gh pr view 4 | tee /REPO/pr.txt", "files in a repo"}, {"if true; then git push; fi", "can't push"}, {"echo $(git push)", "can't push"},
	// Ways around it.
	{"bash -c 'git push'", "can't push"}, {"bash -euo pipefail -c 'gh pr create --fill'", "gh pr create"}, {"sh <<'EOF'\ngit push\nEOF", "can't push"},
	{"echo 'git push' | bash", "can't push"}, {"env A=1 timeout 60 git push", "can't push"}, {"eval 'git push'", "can't push"},
	{"p() { git push; }; p", "can't push"}, {"\"$(which git)\" push", "can't push"}, {"/usr/bin/git push", "can't push"}, {"git $SUB", "directly"},
	{"bash -c \"$CMD\"", "can't read"}, {"gh api -X PUT repos/o/r/pulls/1/merge", "gh api"}, {"gh api repos/o/r/pulls -f title=x -f head=a -f base=b", "gh api"},
	{"gh api -X PUT repos/o/r/contents/a -f content=x", "gh api"}, {"gh api repos/o/r/git/refs -f ref=x", "gh api"},
	{"gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'", "gh api"},
}
