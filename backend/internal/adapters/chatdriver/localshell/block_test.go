package localshell

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// blockFixture is an orchestrator's workspace, a worker's repo and its artifacts.
func blockFixture(t *testing.T) (policy Policy, expand func(string) string) {
	t.Helper()
	root := t.TempDir()
	policy = Policy{WorkDir: filepath.Join(root, "work"), Artifacts: filepath.Join(root, "repo", "artifacts", "ao-1")}
	for _, dir := range []string{policy.WorkDir, policy.Artifacts, filepath.Join(root, "repo", ".git"), filepath.Join(root, "repo", "src"), filepath.Join(root, "notes"), filepath.Join(root, "notes", "a b"), filepath.Join(root, "deep", "1", "2", "3", "4", "app", ".git")} {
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
	for _, dir := range []string{"lines", "later"} {
		if err := os.MkdirAll(filepath.Join(root, "notes", dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "notes", "lines", "safe\nvictim"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, event := range map[string]string{"later/comment": "APPROVE", "approve": "APPROVE", "escaped": `APPRO\u0056E`, "comment": "COMMENT"} {
		if err := os.WriteFile(filepath.Join(root, "notes", name+".json"), []byte(`{"body":"x","event":"`+event+`"}`), 0o600); err != nil {
			t.Fatal(err)
		}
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
		// Reviews other than an approval, and approvals only mentioned.
		"git push --dry-run --no-delete origin HEAD", "find /NOTES/lines -type f -print0 | while IFS= read -r -d '' f; do rm \"$f\"; done", "dart format -o none .", "dart format --output=show .",
		"gh api repos/o/r/pulls/4/reviews --input - <<'EOF'\n{\"event\":\"COMMENT\",\"body\":\"event=APPROVE\"}\nEOF", "echo '{\"event\":\"COMMENT\"}' > /NOTES/approve.json; gh api repos/o/r/pulls/4/reviews --input /NOTES/approve.json",
		"F=$(mktemp); python3 - \"$F\" <<'EOF'\nimport json,sys\njson.dump({'event':'COMMENT'}, open(sys.argv[1],'w'))\nEOF\ngh api repos/o/r/pulls/4/reviews --input \"$F\"", "ao agent default set codex --model x --dry-run", "npm publish --dry-run=false --dry-run",
		"find '/NOTES/a b' -print0 | xargs -0 rm", "find '/NOTES/a b' | while read -r f; do rm \"$f\"; done", "find /tmp/ao9-x | xargs -d '\\n' rm", "git add -n -- a",
		"gh pr review 4 --comment -b 'please approve -a'", "gh pr review 4 -r -bapprove", "gh pr review 4 --request-changes --body-file /tmp/r.md", "gh pr review $N --comment -b \"$BODY\"",
		"gh api repos/o/r/pulls/4/reviews -f event=COMMENT -f body=APPROVE", "gh api repos/o/r/pulls/4/reviews -f event=REQUEST_CHANGES -f body=\"$B\"", "gh api repos/o/r/pulls/4/reviews",
		"gh api repos/o/r/pulls/4/reviews --input - <<'EOF'\n{\"event\":\"COMMENT\",\"body\":\"I can't APPROVE this\"}\nEOF", "gh api -X POST repos/o/r/pulls/4/reviews/9/events -f event=REQUEST_CHANGES",
		"cat > /tmp/ao9-r.json <<'EOF'\n{\"event\":\"COMMENT\"}\nEOF\ngh api repos/o/r/pulls/4/reviews --input /tmp/ao9-r.json", "python3 -c 'import json; print(json.dumps(dict(event=\"COMMENT\", body=\"x\")))' | gh api repos/o/r/pulls/4/reviews --input -", "gh api repos/o/r/pulls/4/reviews --input /NOTES/comment.json",
		"glab mr revoke 4", "glab mr approvers 4", "glab api -X POST projects/1/merge_requests/2/unapprove",
		// Reading a registry, a deployment or a project's settings, and formatters that only check.
		"npm version", "npm view x version", "npm --prefix /REPO version", "npm dist-tag ls x", "npm owner ls x", "npm run version", "npm run lint", "npm run format:check", "npm run build -- --prod", "npx tsc --noEmit", "npm publish --help",
		"npx prettier --check .", "pnpm exec eslint .", "bunx eslint src", "yarn prettier --check .", "uvx ruff check .", "uv run python -c 'print(1)'", "uvx black --diff .", "cargo fmt -- --check", "go fmt -n ./...", "npx prettier --write /tmp/a.md", "cd /tmp && npx prettier --write a.md",
		"python3 -m json.tool /REPO/a.json", "python3 -m http.server", "npm exec -- vitest run", "make test", "make -n deploy", "pnpm --filter web test", "pnpm install", "bun run install", "uv version",
		"vercel ls", "vercel --token x inspect y", "vercel --version", "kubectl get pods", "kubectl -n prod logs apply", "kubectl rollout status deploy/x", "terraform plan", "helm list", "fly status", "firebase projects:list", "wrangler tail", "aws --region x cloudformation describe-stacks", "docker build -t x /REPO", "docker compose up -d",
		"gh alias list", "gh issue develop 4 --list", "glab alias list", "ao call settings.get", "ao call --input '{}' session.list", "ao call session.send --input '{\"message\":\"settings.x\"}'", "ao agent default", "ao call webhook.get", "ao call settings.chat-hibernation --dry-run",
		// Dry runs.
		"npm publish --dry-run", "npm publish --dry-run --tag next", "npm --dry-run publish", "npm unpublish x@1 --dry-run", "npx -y npm@11 publish --dry-run", "cargo publish -n", "kubectl apply -f x.yaml --dry-run=server", "helm upgrade x y --dry-run", "wrangler deploy --dry-run",
		"git push --dry-run", "git push -n origin HEAD", "git push -fn", "git add --dry-run .", "git add -An", "git clean -nfd", "git commit --dry-run -m x", "git fetch --dry-run origin main:main", "git rm -n a", "rsync -avn /tmp/a/ /REPO/", "rsync --dry-run -e ssh /tmp/a /REPO",
		// Cleaning up temp files.
		"for f in /tmp/ao9-a /tmp/ao9-b; do rm -f \"$f\"; done", "for f in /tmp/ao9-*; do [ -e \"$f\" ] && rm -rf \"$f\"; done", "D=/tmp/ao9; for f in $D/a $D/b; do rm $f; continue; done", "L='/tmp/ao9-a /tmp/ao9-b'; for f in $L; do rm $f; done",
		"find /tmp/ao9-x -name '*.log' | xargs rm -f", "find /tmp/ao9-x -type f -print0 2>/dev/null | xargs -0 rm -f", "find /tmp/ao9-x -name a | grep -v keep | sort -r | head -5 | xargs -I {} rm -rf {}", "ls -d /tmp/ao9-* | xargs rm -rf", "ls /tmp/ao9-*.json 2>/dev/null | xargs -n 1 rm",
		"printf '%s\\n' /tmp/ao9-a /tmp/ao9-b | xargs rm", "echo /tmp/ao9-a | timeout 5 xargs rm", "find /tmp/ao9-x -name a | while IFS= read -r f; do rm \"$f\"; done", "while read -r -d '' f; do rm \"$f\"; done < <(find /tmp/ao9-x -print0)",
		"for f in $(find /tmp/ao9-x -name a); do rm -rf \"$f\"; done", "D=$(mktemp -d); find \"$D\" -name a | xargs rm", "find /ART -name '*.tmp' | xargs rm", "for f in a b; do cp /REPO/$f /tmp/; done",
		// What gh run rerun, gh pr edit and ao pr resolve-comments already do.
		"gh api -X POST repos/o/r/actions/runs/5/rerun-failed-jobs", "gh api repos/o/r/actions/runs/5/rerun --method POST", "gh api -X POST /repos/{owner}/{repo}/actions/jobs/5/rerun", "for id in 5 6; do gh api -X POST repos/o/r/actions/runs/$id/rerun; done",
		"gh api -X PATCH repos/o/r/pulls/4 -f title=x -f body=\"$B\"", "glab api -X PUT projects/1/merge_requests/2 -f title=x", "glab api -X POST projects/1/jobs/2/retry",
		"ao pr resolve-comments 4 9", "gh api graphql -f query='mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }' -F id=\"$T\"",
		"gh api graphql -f query='mutation { a: resolveReviewThread(input: {threadId: \"x\"}) { thread { id } }, b: unresolveReviewThread(input: {threadId: \"y\"}) { thread { id } } }'",
		"for t in A B; do gh api graphql -f query=\"mutation { resolveReviewThread(input: {threadId: \\\"$t\\\"}) { thread { id } } }\"; done",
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
		// Approving a pull request.
		"echo '/NOTES/approve.json event=COMMENT'; gh api repos/o/r/pulls/4/reviews --input /NOTES/approve.json": "can't approve", "if x; then cd /NOTES; else cd /NOTES/later; fi; gh api repos/o/r/pulls/4/reviews --input comment.json": "can't approve", "cd \"$D\" && gh api repos/o/r/pulls/4/reviews --input comment.json": "can't tell whether",
		"ao agent default set codex --model x -h --help=false": "user's settings", "npm publish --dry-run \"$FLAG\"": "can't", "echo 'not json event=COMMENT' | gh api repos/o/r/pulls/4/reviews --input -": "can't tell whether", "gh api repos/o/r/pulls/4/reviews --input /NOTES/escaped.json -H 'X-Note: /NOTES/escaped.json event=COMMENT'": "can't approve",
		"ao call settings.session-retention --input --dry-run --input '{\"days\":1}'": "user's settings", "ao agent \"$SUB\" set codex --model x": "directly", "dart format -o write /REPO/a.dart": "files in a repo", "dart format .": "files in a repo",
		"find /NOTES/lines -type f | while IFS= read -r f; do rm -f \"$f\"; done": "can't tell", "find /NOTES/lines | tr '\\n' '\\0' | xargs -0 rm": "can't tell", "find /NOTES/lines | xargs -d '\\n' rm": "xargs -0", "printf '%s\\n' /tmp/a | head -v | xargs rm": "can't tell",
		"gh pr review 4 \"$FLAG\" -b x": "can't tell", "echo event=COMMENT; gh api repos/o/r/pulls/4/reviews --input \"$F\"": "can't tell whether", "gh api repos/o/r/pulls/4/reviews --input /NOTES/escaped.json": "can't approve", "cat \"$F\" | gh api repos/o/r/pulls/4/reviews --input -; echo event=COMMENT": "can't tell whether",
		"gh pr review 4 -b -- -a": "can't approve", "git push --dry-run --no-dry-r origin HEAD": "can't push", "git add -v -- a -n": "git add", "npm publish --help=false": "publishes", "npm publish --dry-run --dry-run=false": "publishes", "npm publish --dry-run --no-dry-run": "publishes", "ao agent default set codex --model x --help=false": "user's settings",
		"printf '%s\\n' /tmp/a | while read -r -d / f; do rm -f \"$f\"; done": "can't tell", "printf '/tmp/a\\n/REPO/file\\n' | xargs rm -f": "can't tell", "printf '%s\\n' /tmp/a | sort --files0-from=/tmp/s | xargs rm": "can't tell", "printf '%s\\n' /tmp/a | xargs -a /tmp/paths rm": "can't tell", "printf '%s\\n' /tmp/a | xargs -d / rm -rf": "can't tell",
		"find '/NOTES/a b' | xargs rm": "xargs -0", "for f in $(find '/NOTES/a b'); do rm $f; done": "can't tell", "printf '%s\\n' /tmp/a | while IFS=/ read -r f; do rm \"$f\"; done": "can't tell",
		"gh pr review 4 --approve": "can't approve", "gh pr review 4 -a -b lgtm": "can't approve", "gh pr review -ab lgtm 4": "can't approve", "gh -R o/r pr review --approve=true 4": "can't approve", "timeout 9 gh pr review -b 'x y' 4 -a": "can't approve", "gh pr review 4 \"--$KIND\"": "can't tell",
		"for n in 1 2; do gh pr review $n --approve; done": "can't approve", "gh api repos/o/r/pulls/4/reviews -f event=APPROVE": "can't approve", "gh api -X POST repos/o/r/pulls/4/reviews -fevent=APPROVE -f body=x": "can't approve", "gh api repos/o/r/pulls/4/reviews/9/events -f event=APPROVE": "can't approve",
		"gh api repos/o/r/pulls/4/reviews --input - <<'EOF'\n{\"body\":\"x\", \"event\": \"APPROVE\"}\nEOF": "can't approve", "echo '{\"event\":\"APPROVE\"}' | gh api repos/o/r/pulls/4/reviews --input -": "can't approve", "echo \"{\\\"event\\\":\\\"APPROVE\\\"}\" | gh api repos/o/r/pulls/4/reviews --input -": "can't approve",
		"gh api repos/o/r/pulls/4/reviews --input /tmp/ao9-missing.json": "can't tell whether", "gh api repos/o/r/pulls/4/reviews --input /NOTES/approve.json": "can't approve", "gh api repos/o/r/pulls/4/reviews --input \"$F\"": "can't tell whether",
		"cat > /tmp/ao9-r.json <<'EOF'\n{\"event\":\"APPROVE\"}\nEOF\ngh api repos/o/r/pulls/4/reviews --input /tmp/ao9-r.json": "can't approve", "gh api repos/o/r/pulls/4/reviews -f event=\"$E\"": "can't tell whether", "gh api repos/o/r/pulls/4/reviews -F event=@/tmp/e": "can't tell whether", "echo \"$JSON\" | gh api repos/o/r/pulls/4/reviews --input -": "can't tell whether",
		"gh api graphql -f query='mutation { addPullRequestReview(input: {pullRequestId: \"x\", event: APPROVE}) { clientMutationId } }'": "can't approve", "gh api graphql -f query='mutation($e: PullRequestReviewEvent!) { submitPullRequestReview(input: {event: $e}) { clientMutationId } }' -f e=APPROVE": "can't approve",
		"glab mr approve 4": "can't approve", "glab api -X POST projects/1/merge_requests/2/approve": "can't approve",
		// Registry changes and deploys.
		"npm version patch": "npm version publishes", "npm version --no-git-tag-version 1.2.3": "npm version publishes", "npm unpublish x@1": "npm unpublish", "npm deprecate x@1 old": "npm deprecate", "npm dist-tag add x@1 latest": "npm dist-tag add", "npm owner add u x": "npm owner add",
		"npm publish --dry-run=false": "publishes", "npm version patch --dry-run": "npm version", "yarn publish --dry-run": "yarn publish", "yarn npm publish": "yarn npm publish", "yarn version --patch": "yarn version", "pnpm -r publish": "publishes", "uv publish": "uv publish", "cargo yank --version 1.0.0": "cargo yank", "poetry version patch": "poetry version",
		"docker image push o/r": "docker image push", "docker buildx build --push -t x .": "docker buildx build", "npx @changesets/cli publish": "changeset publish", "npx semantic-release": "semantic-release", "python3 -m twine upload dist/*": "twine upload", "uvx twine upload dist/x": "twine upload",
		"vercel": "vercel deploys", "vercel --prod": "deploys", "npx vercel@latest deploy --prod": "vercel --prod deploys", "vercel --token x --prod": "deploys", "wrangler deploy": "wrangler deploy", "pnpm wrangler pages deploy dist": "wrangler pages deploy", "fly deploy": "fly deploy", "netlify deploy --prod": "netlify deploy", "firebase deploy": "firebase deploy",
		"kubectl apply -f x.yaml": "kubectl apply", "kubectl -n prod rollout restart deploy/x": "kubectl rollout restart", "kubectl apply -f x.yaml --dry-run=none": "kubectl apply", "helm upgrade --install x y": "helm upgrade", "terraform apply -auto-approve": "terraform apply", "aws --region x cloudformation deploy": "aws cloudformation deploy",
		"npm run deploy": "publishes or deploys", "yarn deploy:prod": "publishes or deploys", "pnpm --filter web run release": "publishes or deploys", "make deploy": "publishes or deploys", "make -C /REPO publish": "publishes or deploys",
		// Formatters that write, however they are started.
		"npx prettier --write .": "files in a repo", "npx -y prettier@3 --write /REPO/a.ts": "files in a repo", "npm exec -- eslint --fix src": "files in a repo", "npx -c 'prettier --write .'": "files in a repo", "pnpm prettier -w .": "files in a repo", "pnpm -C /REPO exec eslint --fix": "files in a repo", "pnpm dlx @biomejs/biome@1.9 check --write": "files in a repo",
		"yarn run eslint . --fix": "files in a repo", "bunx prettier --write a": "files in a repo", "cd /REPO && uvx ruff format": "files in a repo", "uv run black src": "files in a repo", "poetry run isort .": "files in a repo", "python3 -m black /REPO/a.py": "files in a repo", "uv tool run ruff check --fix": "files in a repo",
		"go fmt ./...": "files in a repo", "cargo fmt": "files in a repo", "golangci-lint run --fix": "files in a repo", "terraform fmt": "files in a repo", "npm run lint -- --fix": "files in a repo", "npm run format": "files in a repo", "pnpm lint:fix": "files in a repo", "make fmt": "files in a repo",
		// gh aliases and branches, and the user's settings.
		"gh alias set co 'pr create'": "gh aliases", "gh issue develop 4 --checkout": "gh issue develop", "ao call settings.session-retention --input '{\"days\":1}'": "user's settings", "ao --json call --input '{}' settings.harness-default": "user's settings", "ao call webhook.set --input '{}'": "user's settings", "ao call \"$ACTION\"": "directly",
		"ao agent default set codex --model x": "user's settings", "ao settings get": "ao call settings.get",
		// Dry runs that are not, and cleanups that may reach further than a temp folder.
		"git push -onotify": "can't push", "git push --dry-run --no-dry-run": "can't push", "git commit -n -m x": "git commit", "git commit -m --dry-run": "git commit", "git push -o -n": "can't push", "gh pr create --dry-run": "gh pr create", "git push --dry-run && git push": "can't push",
		"for f in /tmp/ao9-a /REPO/a; do rm \"$f\"; done": "files in a repo", "L='/tmp/a /REPO/a'; for f in $L; do rm $f; done": "files in a repo", "for f in $X /tmp/a; do rm $f; done": "can't tell", "for f in /tmp/a /tmp/b; do rm $f; cd /REPO; echo x > a; done": "files in a repo",
		"find /REPO -name a | xargs rm": "files in a repo", "find /ROOT -name a -print0 | xargs -0 rm -rf": "holds a repo", "find . -name a | xargs rm": "can't tell", "find /tmp/ao9 $X -name a | xargs rm": "can't tell", "find /tmp/ao9 -name a | sed s/tmp/x/ | xargs rm": "can't tell", "find /tmp/ao9 -printf '%f\\n' | xargs rm": "can't tell",
		"ls /tmp | xargs rm": "can't tell", "ls /ROOT/notes | xargs rm": "can't tell", "find /REPO -name a | while read -r f; do rm \"$f\"; done": "files in a repo", "cat /tmp/list | while read -r f; do rm \"$f\"; done": "can't tell", "find /tmp/ao9 | xargs -I {} git push {}": "can't push", "for c in commit push; do git $c; done": "git commit",
		"echo /tmp/a /etc/hosts | xargs rm": "can't tell", "for d in /tmp/a b; do echo x > $d; done": "files in a repo",
		// Other calls through gh api.
		"gh api -X PUT repos/o/r/pulls/4 -f title=x": "gh api", "gh api -X PATCH repos/o/r/pulls/4/merge": "gh api", "gh api -X POST repos/o/r/actions/workflows/5/dispatches -f ref=main": "gh api", "gh api -X DELETE repos/o/r/actions/runs/5": "gh api", "gh api -X PATCH \"repos/o/r/pulls/4$X\" -f a=b": "endpoint out",
		"gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: \"x\"}) { thread { id } } mergePullRequest(input: {}) { clientMutationId } }'": "gh api", "gh api graphql -f query=\"mutation { resolveReviewThread(input: {threadId: \\\"$T\\\"}) { thread { id } } }\"": "with -F",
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
