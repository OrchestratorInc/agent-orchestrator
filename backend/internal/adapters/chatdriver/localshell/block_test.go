package localshell

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2/permissions"
)

// blockFixture is an orchestrator's workspace, a worker's repo and its artifacts.
func blockFixture(t *testing.T) (policy Policy, expand func(string) string) {
	t.Helper()
	root := t.TempDir()
	policy = Policy{WorkDir: filepath.Join(root, "work"), Artifacts: filepath.Join(root, "repo", "artifacts", "ao-1")}
	for _, dir := range []string{policy.WorkDir, policy.Artifacts, filepath.Join(root, "repo", ".git"), filepath.Join(root, "repo", "src"), filepath.Join(root, "notes"), filepath.Join(root, "deep", "1", "2", "3", "4", "app", ".git")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for link, target := range map[string]string{"link": "src", "input": "tracked"} {
		if err := os.Symlink(filepath.Join(root, "repo", target), filepath.Join(root, "notes", link)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(policy.WorkDir, "a.txt"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	sealed := filepath.Join(root, "notes", "sealed", "in")
	if err := os.MkdirAll(sealed, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sealed, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(sealed, 0o755) })
	return policy, strings.NewReplacer("/ROOT", root, "/DEEP", filepath.Join(root, "deep"), "/REPO", filepath.Join(root, "repo"), "/NOTES", filepath.Join(root, "notes"), "/ART", policy.Artifacts).Replace
}

func TestOrchestratorCommandsThatRun(t *testing.T) {
	policy, expand := blockFixture(t)
	for _, command := range []string{
		// Refused to a real orchestrator, silently, by the list this replaces.
		"timeout 50 ao session history ao-6 2>&1 | head -c 14000",
		"curl -sL -m 40 https://example.com/ -o /tmp/plan.html; wc -c /tmp/plan.html; python3 -I -c \"\nimport re,html\nprint(re.sub(r'(?s)<(script|style)[^>]*>.*?</\\1>','',open('/tmp/plan.html').read()))\"",
		"R=o/r; gh pr view 11581 -R $R --json body --jq '.body' | head -c 14000; gh api --paginate repos/$R/pulls/11581/files --jq '.[]|.filename' | grep -v _test | head -90",
		"cd /REPO; git show origin/main:a/b.go | sed -n 105,140p; git grep -n Event origin/main -- a; git ls-tree --name-only origin/main a",
		"sed -n 1,80p /REPO/routine.md; date",
		"uptime; memory_pressure -Q; du -sh /REPO; ls -la /REPO/",
		"grep -E x /REPO/daemon.log | grep -oE '^time=[^ ]+' | paste - - - - | tail -80",
		"ao project repo --help; for d in a b; do echo \"== $d\"; git -C /REPO/$d remote -v; done",
		"gh repo list o --limit 40 --json nameWithOwner --jq '.[]|@tsv'",
		// Looking things up, however it is written.
		"git show $REF", "/usr/bin/git status", "git -c core.pager=cat log -3", "git diff main...HEAD > /tmp/x.diff",
		"git fetch --prune origin main", "git fetch https://github.com/o/r.git main", "git fetch origin +refs/heads/x:refs/remotes/origin/x",
		"git branch -vv", "git branch --list 'feat/*'", "git tag -l 'v*'", "git remote -v", "git stash list", "git config user.name",
		"git config --get remote.origin.url", "git worktree list", "git reflog", "git clone https://github.com/o/r /tmp/ao9-clone",
		"ls() { command ls -la; }; ls", "x=3; echo $((x+1))", "export FOO=1; echo $FOO", "FOO=bar node script.js",
		"find /REPO -name '*.go' -exec grep -l foo {} \\;", "find /REPO -name '*.go' | xargs -n 5 grep -n foo",
		"cd /REPO && go test ./... 2>&1 | tail -5", "node -e 'console.log(1)'", "open -a 'Google Chrome' https://example.com",
		"curl -s -X POST https://example.com -d x=1", "curl -sO --output-dir /tmp https://example.com/a", "wget -qO- https://example.com",
		"tail -f /REPO/log | head -1", "tar tzf /REPO/a.tgz", "sort -u /REPO/a > /dev/null", "ssh host uptime",
		"gh pr comment 4 --body hi", "gh issue create -t x -b y", "gh run rerun 5", "gh api -X POST repos/o/r/issues/1/comments -f body=x",
		"gh api graphql -f query='query { viewer { login } }'", "gh api -iXGET repos/o/r", "gh api search/issues -X GET -f q=x",
		"ao pr merge 42", "ao spawn --prompt \"$(cat <<'EOF'\ngit push and rm -rf /REPO\nEOF\n)\"", "ao --json session ls",
		// Writing outside every repo.
		"echo hi > /tmp/ao9-a.md", "echo hi > /NOTES/a.md", "cat <<'EOF' > /ART/plan.md\n# git push\nEOF", "mkdir -p /ART/shots && cp /REPO/a.png /ART/shots/",
		"D=$(mktemp -d); echo x > \"$D/a\"; rm -rf \"$D\"", "echo x > \"$TMPDIR/a\"", "for n in 1 2; do gh pr view $n > /tmp/pr-$n.json; done",
		"cd /tmp && echo x > a.txt && sed -i '' s/a/b/ a.txt", "chmod 644 /NOTES/a.md", "tee /tmp/a /tmp/b < /REPO/a", "cp -R /REPO/src /tmp/src",
		"(cd /tmp && echo x > a); echo done", "bash -lc 'git status'",
		// Options with values, scripts a shell reads, looked-up programs and GitLab.
		"bash -euo pipefail -c 'git status'", "bash -o pipefail /tmp/push.sh -c 'git push'", "bash \"$SCRIPT\" <<'EOF'\ngit push\nEOF", "timeout -s KILL 60 ls", "timeout -k 5 $T git status",
		"sudo -u git ls", "nice -n 5 git log", "env -C /tmp touch a", "xargs -I {} -P 4 gh pr view {}", "bash <<< 'git status'", "cat <<< 'git push'", "echo 'git push' | grep push",
		"fish -c 'git status'", "\"$(which git)\" status", "G=$(command -v gh); $G pr view 1", "rm $(mktemp)",
		"glab mr list", "glab mr note 4 -m hi", "glab mr view 4 -R o/r", "glab ci status", "glab api projects/1/merge_requests/2/notes -f body=x", "glab api projects/1", "glab repo clone o/r /tmp/ao9-r",
		// A folder that exists or that the command made; branches, loops and functions that stay outside.
		"mkdir -p /NOTES/new/deep\ncd /NOTES/new/deep\necho x > a", "cd /missing && echo x > a", "cd /missing || exit 1; echo x > a",
		"if cd /tmp; then echo x > a; fi", "cd /tmp; for i in 1 2; do echo $i >> out.txt; done", "cd /tmp; if true; then F=a; fi; echo x > b",
		"out() { echo x > a; }; cd /tmp; out", "cd /tmp; case x in x) echo x > a;; esac", "cd $(mktemp -d); echo x > a", "cd /tmp > /dev/null; echo x > a",
		"rm -rf /NOTES/old", "mv /NOTES/a /NOTES/b", "chmod -R u+w /NOTES/old", "cp /tmp/other /NOTES", "echo x > /NOTES/sub/../a",
		"curl -sD - https://x.y -o /dev/null", "curl -H 'D: x' -sD /tmp/h https://x.y", "tar --list --file /REPO/a.tar", "tar -c -f /tmp/a.tar /REPO/src",
		"tar -xOf /REPO/a.tar", "git init --template /REPO/t /tmp/scratch", "npm --silent run build", "npm install publish", "docker --context x ps",
		"gh api repos/o/r/pulls/1/comments/2/replies -f body=x", "gh api repos/o/r/labels -f name=x", "gh api graphql -F n=1 -f query='{ viewer { login } }'",
		"tar -tf /tmp/a.tar --exclude '-x'", "mkdir -p /NOTES/x/1/2/3/4/5; rm -rf /NOTES/x",
		"f() { echo x > a; }; (cd /tmp; f)", "cd /tmp; trap 'rm -f a' EXIT; echo x > a", "T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT; cp /REPO/a \"$T\"",
		"trap \"kill $!\" EXIT", "trap - EXIT", "find /DEEP/1 -type f -maxdepth 1 -exec rm -rf {} +", "cd /tmp >/dev/null 2>&1; echo x > a", "cd /tmp >/tmp/ao9-log && echo x > a", "command -pv rm /REPO/a", "command -v exit; ls", "cd /tmp; command cd /NOTES; echo x > a",
		"cd /tmp < /REPO/.git/../../notes; echo x > /tmp/a", "f() { return; git push; }; f", "f() { git push; }; f() { git status; }; f", "cd /tmp; f() { echo x > a; if x; then return; fi; f; }; f; echo x > b",
		"cd /tmp; for d in a b; do if x; then break; fi; echo x > a; done; echo x > b", "cd /REPO; while x; do cd ..; done; ls",
		"find /ROOT -maxdepth 1 -type f -exec rm {} +", "find /ROOT -maxdepth 1 -name '*.tmp' -delete", "find /DEEP/1 -maxdepth 1 -name '*.tmp' -delete", "cd /REPO/src; f() { ls; cd a && f; }; f", "walk() { ls \"$1\"; walk \"$1/x\"; }; walk /REPO", "if x; then f() { ls; }; else f() { pwd; }; fi; f",
	} {
		if reason := policy.Command(expand(command), ""); reason != "" {
			t.Errorf("Command(%q) is blocked: %s", command, reason)
		}
	}
}

func TestOrchestratorCommandsThatAreBlocked(t *testing.T) {
	policy, expand := blockFixture(t)
	for command, want := range map[string]string{
		// Files in a repo, or in the workspace (relative paths).
		"echo x > /REPO/main.go": "files in a repo", "echo x >> main.go": "files in a repo", "rm -rf /REPO": "files in a repo",
		"sed -i '' s/a/b/ /REPO/main.go": "files in a repo", "sed -i s/a/b/ /REPO/main.go": "files in a repo", "perl -pi -e s/a/b/ /REPO/a": "files in a repo",
		"F=/REPO/main.go; echo x > $F": "files in a repo", "cd /REPO/src && touch new.go": "files in a repo", "mv /REPO/a /tmp/a": "files in a repo",
		"cp /tmp/a /REPO/a": "files in a repo", "tee /REPO/a < /tmp/a": "files in a repo", "find /REPO -delete": "files in a repo",
		"find /REPO -name x -exec rm {} \\;": "files in a repo", "patch -p1 < /tmp/x.diff": "files in a repo", "gofmt -w /REPO/a.go": "files in a repo",
		"curl -so /REPO/a https://x.y": "files in a repo", "echo x > /NOTES/link/a.go": "files in a repo",
		"(cd /tmp); echo x > a": "files in a repo", "bash -c 'echo x > /REPO/a'": "files in a repo", "echo $(rm -rf /REPO)": "files in a repo",
		"echo x > /REPO/.git/config": "files in a repo", "tar xzf /tmp/a.tgz -C /REPO": "files in a repo", "timeout 5 rm /REPO/a": "files in a repo",
		"cat > /ART/../../src/escape.md": "files in a repo", "cat <(touch /REPO/x)": "files in a repo",
		"cd \"$X\" && echo x > a": "can't tell", "echo x > \"$OUT\"": "can't tell", "git ls-files | xargs rm": "can't tell",
		"ao artifact get ao-2 main.go -o /REPO/main.go": "files in a repo", "ao render /ART/p.html --check --out=/REPO/logo.png": "files in a repo",
		// Folders the shell may still be in, and links along a path.
		"cd /tmp > main.go": "files in a repo", "if false; then cd /tmp; fi; echo x > main.go": "files in a repo", "cd /missing; echo x > main.go": "files in a repo",
		"bash -c 'cd /missing; echo x > main.go'": "files in a repo", "cd /missing || true; echo x > main.go": "files in a repo", "false && cd /tmp; echo x > main.go": "files in a repo",
		"while false; do cd /tmp; done; echo x > main.go": "files in a repo", "f() { cd /tmp; }; echo x > main.go": "files in a repo", "cd /tmp; f() { cd /REPO; }; f; echo x > a": "files in a repo",
		"case $X in a) cd /tmp;; esac; echo x > main.go": "files in a repo", "cd /tmp; for i in 1 2; do echo x > a; cd /REPO; done": "files in a repo",
		"F=/REPO/a; if x; then F=/tmp/a; fi; echo x > $F": "can't tell", "cd /tmp & echo x > main.go": "files in a repo", "echo a | cd /tmp; echo x > main.go": "files in a repo",
		"echo x > /NOTES/link/../tracked": "files in a repo", "cd /NOTES/link; echo x > ../tracked": "files in a repo",
		"cp /tmp/input /NOTES": "files in a repo", "cp -t /NOTES /tmp/input": "files in a repo",
		"rm -rf /ROOT": "holds a repo", "rm -rf /ROOT/*": "holds a repo", "mv /ROOT /tmp/x": "holds a repo", "chmod -R 000 /ROOT": "holds a repo", "find /ROOT -delete": "holds a repo",
		"curl -D /REPO/main.go https://x.y": "files in a repo", "curl -sD/REPO/main.go https://x.y": "files in a repo", "curl -c /REPO/jar https://x.y": "files in a repo",
		"tar --create --file /REPO/b.tar /tmp/i": "files in a repo", "tar -c -f /REPO/b.tar /tmp/i": "files in a repo", "tar --file=/REPO/b.tar -c /tmp/i": "files in a repo",
		"tar -v -x -f /tmp/a.tar": "files in a repo", "git init --template /tmp/template /REPO/child": "files in a repo", "git clone --origin up https://x.y/r /REPO/child": "files in a repo",
		"find /ROOT/repo/.. -name '*.tmp' -delete": "holds a repo", "find /ROOT -name x -exec rm {} \\;": "holds a repo", "rm -rf /DEEP": "holds a repo",
		"tar --exclude -t -xf /tmp/a.tar": "files in a repo",
		// Functions and traps that run later, or whose body depends on a branch.
		"f() { echo x > main.go; }; (cd /tmp; f); trap f EXIT": "files in a repo", "trap 'echo x > main.go' EXIT; cd /tmp": "files in a repo", "trap \"git push $X\" EXIT": "can't push",
		"F=/REPO/a; trap 'rm $F' EXIT; if x; then exit; fi; F=/tmp/a":             "can't tell",
		"f() { echo x > main.go; }; if false; then f() { echo harmless; }; fi; f": "files in a repo", "if false; then git() { :; }; fi; git push": "can't push",
		"git() { :; }; unset -f git; git push": "can't push", "case x in y) git() { :; };; esac; git push": "can't push",
		"f1() { f2; }; f2() { f3; }; f3() { f4; }; f4() { f5; }; f5() { f6; }; f6() { f7; }; f7() { f8; }; f8() { f9; }; f9() { f10; }; f10() { git push; }; f1": "can't push", "cd /tmp; f() { echo x > a; cd /REPO; f; }; f": "files in a repo",
		"find /DEEP -maxdepth 1 -exec rm -rf {} +": "holds a repo", "find /REPO/.. -maxdepth 1 -exec chmod 0 {} +": "holds a repo",
		"mv /NOTES/sealed /tmp/x": "can't list", "cd /DEEP; f() { echo x > main.go; cd [0-9] && f; }; f": "can't tell",
		"cd /DEEP; f() { echo x > main.go; cd sub && f; }; f": "can't tell", "cd /DEEP; while x; do echo x > main.go; cd sub; done": "can't tell",
		"f() { git push; }; trap f INT; f() { git status; }; f": "can't push", "if x; then f() { git push; }; else f() { ls; }; fi": "can't push",
		"cd /tmp; for i in 1; do cd /REPO; break; cd /tmp; done; echo x > a": "files in a repo", "cd /tmp; f() { cd /REPO; return; }; f; echo x > a": "files in a repo",
		"f() { if x; then return; fi; ls; f; }; f; git push": "can't push",
		"find /DEEP -maxdepth 1 -exec rm -rf {} \\; -type f": "holds a repo", "f() { bash -c 'return; git push'; }; f": "can't push",
		"for i in 1; do bash -c 'break; git push'; done": "can't push", "git() { :; }; bash -c 'git push'": "can't push", "f() { env return; git push; }; f": "can't push",
		"for i in 1; do env break; git push; done": "can't push", "nice exit; git push": "can't push", "command -v exit; git push": "can't push", "env cd /tmp; echo x > a": "files in a repo",
		"command rm -v /REPO/tracked": "files in a repo", "command -- rm -v /REPO/tracked": "files in a repo", "f() { return >&9; git push; }; f": "can't push",
		"cd /tmp >&9; echo x > main.go": "files in a repo", "cd /tmp > /tmp; echo x > main.go": "files in a repo",
		"f() { return < /missing/input; git push; }; f": "can't push", "cd /tmp < /missing/input; echo x > main.go": "files in a repo", "exit > /missing/out; git push": "can't push",
		// Git commands that change a repo.
		"git commit -am wip": "git commit changes", "git push origin HEAD": "can't push", "cd /REPO && git add . && git status": "git add changes",
		"git -C /REPO checkout main": "git checkout changes", "/usr/bin/git reset --hard": "git reset changes", "timeout 60 git push": "can't push",
		"sudo -n git push": "can't push", "GIT_DIR=/x git push": "can't push", "git -c a=b push": "can't push", "bash <<'EOF'\ngit push\nEOF": "can't push",
		"p() { git push; }; p": "can't push", "if true; then git merge x; fi": "git merge changes", "git branch new": "git branch changes",
		"git branch -D old": "git branch changes", "git tag v1": "git tag changes", "git stash": "git stash changes", "git stash pop": "git stash changes",
		"git worktree add /tmp/x": "git worktree changes", "git config user.name x": "git config changes", "git fetch origin main:main": "git fetch changes",
		"git diff --output=/REPO/x": "files in a repo", "git someday": "git someday changes", "git $SUB": "directly", "bash -c \"$CMD\"": "can't read", "eval \"$CMD\"": "can't read",
		// Publishing.
		"gh pr merge 42": "ao pr merge", "gh pr create --fill": "gh pr create", "gh -R o/r pr create": "gh pr create", "gh repo delete o/r": "gh repo delete",
		"gh release create v1": "gh release create", "gh secret set X": "gh secret set", "gh workflow run x": "gh workflow run",
		"gh api -X PUT repos/o/r/contents/a -f content=x": "gh api", "gh api repos/o/r/git/refs -f ref=x": "gh api", "gh api -iXPUT repos/o/r/pulls/1/merge": "gh api",
		"gh api graphql -f query='mutation { x }'": "gh api", "npm publish": "publishes", "docker push o/r": "publishes",
		"gh api -X PUT repos/comments/r/contents/a -f content=x": "gh api", "gh api -X PUT repos/o/issues/contents/a -f content=x": "gh api",
		"gh api graphql --input /tmp/request.json": "GraphQL", "gh api graphql -F query=@/tmp/q.graphql": "GraphQL", "gh api graphql -F query=@-": "GraphQL", "gh api graphql -f query=\"$Q\"": "GraphQL",
		"npm --access public publish": "publishes", "npm --access public --silent publish": "publishes", "docker --context x push o/r": "publishes",
		// Options that take a value, before the command a shell or wrapper runs.
		"bash -euo pipefail -c 'git push'": "can't push", "bash -ceuo pipefail 'git push'": "can't push", "bash -o errexit -O extglob -c -- 'git push'": "can't push",
		"bash --rcfile /tmp/rc -c 'git push'": "can't push", "bash +o history -c 'git push'": "can't push", "zsh -oextendedglob -c 'git push'": "can't push", "bash -euo pipefail -c \"$CMD\"": "can't read",
		"timeout -s KILL 60 git push": "can't push", "timeout -k 5 --signal KILL 60 git push": "can't push", "timeout --signal=KILL 60 git push": "can't push", "timeout \"$T\" git push": "can't push",
		"gtimeout -sKILL 1m git push": "can't push", "nice -n 5 git push": "can't push", "ionice -c 2 -n 0 git push": "can't push", "stdbuf -o L git push": "can't push", "caffeinate -t 60 git push": "can't push",
		"sudo -u root -p x git push": "can't push", "sudo --user root A=1 git push": "can't push", "env -u A B=1 git push": "can't push", "env -S 'git push'": "can't push", "env -S git push": "can't push", "env -S \"$X\"": "can't read",
		"env -C /REPO touch a": "files in a repo", "xargs -I {} -P 4 git push {}": "can't push", "xargs --max-args 1 git push": "can't push", "exec -a x git push": "can't push", "arch -arch arm64 git push": "can't push",
		"/usr/bin/time -o /REPO/t ls": "files in a repo", "timeout -s KILL 60 nice -n 5 bash -euo pipefail -c 'git push'": "can't push", "noglob git push": "can't push", "repeat 2 git push": "can't push",
		// What a shell reads, other shells, and programs named another way.
		"bash <<< 'git push'": "can't push", "bash -s <<< \"git push $X\"": "can't push", "sudo -n bash <<'EOF'\ngit push\nEOF": "can't push", "echo 'git push' | bash": "can't push", "printf 'ls\\ngit push\\n' | sh -e": "can't push",
		"cat <<'EOF' | bash\ngit push\nEOF": "can't push", "fish -c 'git push'": "can't push", "fish --command='git push'": "can't push", "fish -C 'git push' -c ls": "can't push",
		"\"$(which git)\" push": "can't push", "$(command -v git) push": "can't push", "`which gh` pr create": "gh pr create", "G=$(which git); $G push": "can't push", "timeout 5 $(type -P git) push": "can't push", "=git push": "can't push",
		// Syntax this can't read.
		"print -l ${(f)x}; gh pr create --fill": "bash syntax", "for f (*.go) rm $f": "bash syntax", "zsh -c 'print ${(f)x}; npm publish'": "bash syntax",
		// Aliases and GitLab.
		"gh co 123": "gh pr checkout", "gh -R o/r co 123": "gh pr checkout", "glab mr create --fill": "glab mr create", "glab mr merge 4": "glab mr merge", "glab -R o/r mr accept 4": "glab mr accept", "glab co 4": "glab mr checkout",
		"glab release create v1": "glab release create", "glab pipeline run": "glab ci run", "glab project delete o/r": "glab repo delete", "glab mr $SUB": "directly", "glab repo clone o/r": "files in a repo",
		"glab api -X PUT projects/1/merge_requests/2/merge": "glab api", "glab api projects/1/repository/commits -f branch=x": "glab api", "glab api projects/1/uploads --form file=@a": "glab api",
		// ao commands that run a program, change this machine or grant access.
		"ao pane run terminal-1 ls": "ao pane run", "ao --json pane send t ls": "ao pane send", "ao pane split t --run ls": "--run", "ao token create --name x": "ao token create",
		"timeout 5 ao stop": "ao stop",
	} {
		reason := policy.Command(expand(command), "")
		if !strings.Contains(reason, want) {
			t.Errorf("Command(%q) = %q, want a reason with %q", command, reason, want)
		}
	}
}

func TestOrchestratorCommandStartsFromItsFolder(t *testing.T) {
	policy, expand := blockFixture(t)
	if reason := policy.Command("echo x > a", expand("/NOTES")); reason != "" {
		t.Errorf("a write in a plain folder is blocked: %s", reason)
	}
	policy.WorkDir = t.TempDir()
	if reason := policy.Command("find "+filepath.Dir(policy.WorkDir)+" -maxdepth 1 -delete", ""); reason == "" {
		t.Error("deleting an empty workspace runs")
	}
	if reason := policy.Command("echo x > a", expand("/REPO/src")); reason == "" {
		t.Error("a write in a repo runs")
	}
}

func TestOrchestratorEdits(t *testing.T) {
	policy, expand := blockFixture(t)
	for path, allowed := range map[string]bool{
		"/tmp/dup-reply-issue.md": true, "/NOTES/a.md": true, "/ART/plan.md": true,
		"/REPO/main.go": false, "/REPO/new/deep/a.go": false, "/NOTES/link/a.go": false, "/ART/../ao-2/a.md": false, "main.go": false,
	} {
		if reason := policy.Edit(expand(path)); (reason == "") != allowed {
			t.Errorf("Edit(%q) = %q, want allowed %v", path, reason, allowed)
		}
	}
}

// TestOrchestratorPermissionActions records what each shell check does today with
// every V2 action. allowList is orchestratorshell's, whose git and gh rules AO Cloud shares.
func TestOrchestratorPermissionActions(t *testing.T) {
	policy, expand := blockFixture(t)
	const runs, refused = true, false
	recorded := map[permissions.Action]struct {
		command          string
		local, allowList bool
	}{
		permissions.WorkRead:         {"gh pr view 1", runs, runs},
		permissions.DraftWrite:       {"echo hi > /ART/plan.md", runs, runs},
		permissions.WorkerStart:      {"ao spawn --prompt x", runs, runs},
		permissions.WorkerMessage:    {"ao send --session ao-1 --message x", runs, runs},
		permissions.WorkerStop:       {"ao session kill ao-1", runs, runs},
		permissions.HelperStart:      {"ao subagent start x", runs, runs},
		permissions.ReminderSet:      {"ao follow-up in 1h x", runs, runs},
		permissions.IssueCreate:      {"gh issue create -t x -b y", runs, refused},
		permissions.IssueComment:     {"gh issue comment 1 -b x", runs, refused},
		permissions.PRComment:        {"gh pr comment 1 -b x", runs, refused},
		permissions.PRReview:         {"gh pr review 1 --approve", runs, refused},
		permissions.PRMerge:          {"ao pr merge 1", runs, runs},
		permissions.ReleasePublish:   {"gh release create v1", refused, refused},
		permissions.PackagePublish:   {"npm publish", refused, refused},
		permissions.WorkflowRun:      {"gh workflow run x", refused, refused},
		permissions.ProjectRemove:    {"ao project rm p", runs, runs},
		permissions.RepoDelete:       {"gh repo delete o/r", refused, refused},
		permissions.SecretChange:     {"gh secret set X", refused, refused},
		permissions.AccessGrant:      {"ao token create --name x", refused, refused},
		permissions.CodeEdit:         {"echo x > /REPO/main.go", refused, refused},
		permissions.CodeCommit:       {"git commit -am x", refused, refused},
		permissions.CodePush:         {"git push", refused, refused},
		permissions.PRCreate:         {"gh pr create --fill", refused, refused},
		permissions.PermissionChange: {"ao project set-config p --permission bypass-permissions", runs, runs},
	}
	seen := map[permissions.Action]bool{}
	for _, rule := range permissions.Rules() {
		want, ok := recorded[rule.Action]
		if !ok || seen[rule.Action] {
			t.Errorf("%s: recorded %v, repeated %v; want one rule and one recorded command", rule.Action, ok, seen[rule.Action])
			continue
		}
		seen[rule.Action] = true
		local := policy.Command(expand(want.command), "") == ""
		allowList, _ := Orchestrator.Allowed(want.command, "/ART")
		if local != want.local || allowList != want.allowList {
			t.Errorf("%s (%s): local runs %v, allow list runs %v; want %v, %v", rule.Action, want.command, local, allowList, want.local, want.allowList)
		}
		t.Logf("%-18s intended %-13s local runs %-5v allow list runs %v", rule.Action, rule.Answer, local, allowList)
	}
	if len(seen) != len(recorded) {
		t.Errorf("%d actions are recorded, %d have rules", len(recorded), len(seen))
	}
	if got := permissions.Default("unlisted.action"); got != permissions.AskEachTime {
		t.Errorf("an unlisted action answers %s", got)
	}
}
