package orchestratorshell_test

import (
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/localshell"
)

func TestAllowed(t *testing.T) {
	// Outside every temp folder, which is writable too.
	artifacts := "/nonexistent-ao/artifacts/ao-1"
	allowed := []string{
		"ao session list",
		"ao spawn --prompt \"$(cat <<'EOF'\nfix the bug\nEOF\n)\"",
		"ao send --session ao-1 --message \"$MSG\"",
		"ao pr merge 42 --url https://github.com/o/r/pull/42",
		"cd /repo && git status",
		"git log --oneline -5",
		"git -C /repo diff main...HEAD",
		"git --no-pager show HEAD --stat",
		"git branch --show-current",
		"git branch -a",
		"git branch --list 'feat/*'",
		"git fetch origin",
		"git config --get remote.origin.url",
		"gh pr view 42 --json state,mergeable",
		"gh pr checks \"$PR\"",
		"gh issue list --limit 5",
		"gh api repos/o/r/pulls/42",
		"gh api -X GET repos/o/r/issues",
		"ls -la | head -20",
		"cat file.txt | grep foo | wc -l",
		"rg -n TODO src",
		"find . -name '*.go' -type f",
		"sort -u names.txt",
		"echo hi > /dev/null 2>&1",
		"cat <<'EOF' > " + artifacts + "/plan.md\n# Plan\nEOF",
		"mkdir -p " + artifacts + "/shots",
		"cp /repo/screen.png " + artifacts + "/screen.png",
		"ao session list > /tmp/sessions.json",
		"bash -lc 'git status'",
		"/bin/zsh -lc 'ao session list && git log --format='\"'\"'%h'\"'\"' -1'",
		"PR=42; gh pr view $PR",
		"for s in a b; do ao session get $s; done",
		"if git diff --quiet; then echo clean; fi",
		"sleep 30; ao session list",
		"ao --json session ls",
		"ao pane read terminal-1",
		"ao pane split terminal --side bottom",
		"ao pane split file:src/app.ts --beside=session --json",
		"ao connector list",
		"ao orchestrator set-config ao --paused",
		"ao call session.get --input '{}'",
		"ao render " + artifacts + "/page.html --check --out /tmp/page.png",
		"ao artifact get ao-2 plan.md -o " + artifacts + "/plan.md",
		"ao artifact get ao-2 plan.md -o -",
		"ao browser screenshot " + artifacts + "/home.png",
		"git config --global --get user.name",
		"git config --list --show-origin",
		"git fetch --prune origin main",
		"git fetch https://github.com/o/r.git main",
		"git branch -vv",
		"git branch --merged main --format='%(refname:short)'",
		"git tag -l 'v*' --sort=-creatordate",
		"git remote -v",
		"git remote get-url origin",
		"git stash list",
		"gh api -i repos/o/r/pulls/1 --jq .title",
		"gh api -iXGET repos/o/r",
		"gh api repos/o/r -H 'Accept: application/vnd.github.raw' --paginate",
		"TZ=Asia/Kolkata date",
		"[ -f go.mod ] && cat go.mod",
		"[ -n \"$PR\" ] && gh pr view \"$PR\"",
		"test \"$STATE\" = done && echo yes",
		"cp -RL /repo/shots " + artifacts + "/shots",
	}
	for _, command := range allowed {
		if ok, reason := localshell.Orchestrator.Allowed(command, artifacts); !ok {
			t.Errorf("Allowed(%q) = false (%s), want true", command, reason)
		}
	}
	refused := []string{
		"rm -rf /repo",
		"echo x > /repo/main.go",
		"echo x >> main.go",
		"cat a > ~/notes",
		"sed -i s/a/b/ main.go",
		"git commit -am wip",
		"git push origin HEAD",
		"git checkout main",
		"git reset --hard",
		"git branch new-feature",
		"git branch -D old",
		"git tag v1",
		"git stash",
		"git diff --output=/repo/x",
		"git diff --ext-diff",
		"git -c core.pager=evil log",
		"git show $REF",
		"gh pr merge 42",
		"gh pr create --fill",
		"gh issue comment 1 --body hi",
		"gh api -X POST repos/o/r/issues",
		"gh api repos/o/r/issues -f title=x",
		"gh api --method=DELETE repos/o/r",
		"find . -delete",
		"find . -exec rm {} \\;",
		"sort -o out.txt in.txt",
		"sort -uo out.txt in.txt",
		"rg --pre ./script foo",
		"printf -v PATH x",
		"python3 -c 'print(1)'",
		"node script.js",
		"npm install",
		"make build",
		"bash script.sh",
		"/nonexistent-ao/artifacts/ao-1/bash -c 'ls'",
		"/bin/zsh -lc 'git push'",
		"bash -c \"$CMD\"",
		"eval \"$CMD\"",
		"source env.sh",
		"$TOOL --version",
		"/usr/bin/git status",
		"./ao session list",
		"PATH=/tmp ao session list",
		"HOME=" + artifacts + " git status",
		"export PATH=/tmp",
		"GIT_EXTERNAL_DIFF=/tmp/x git diff",
		"ls() { rm -rf /; }; ls",
		"echo $(rm -rf /repo)",
		"cat <(touch /repo/x)",
		"xargs rm < files.txt",
		"tee /repo/out.txt",
		"mkdir /repo/new",
		"cp a.txt /repo/b.txt",
		"echo ${PATH:=/tmp}",
		"curl -X POST https://example.com",
		"env rm x",
		"uniq in.txt out.txt",
		"echo x > \"$OUT\"",
		"git diff {--output=/repo/x,HEAD}",
		"cat > " + artifacts + "/../escape.md",
		"if true; then",
		"ao agent-process supervise --session x --launch x -- touch /tmp/x",
		"ao --json agent-process supervise --session x --launch x -- touch /tmp/x",
		"ao pane run terminal-1 'touch /tmp/x'",
		"ao pane send terminal-1 ls",
		"ao pane split terminal --run 'touch /tmp/x'",
		"ao pane split terminal --run='touch /tmp/x'",
		"ao pane split --run 'touch /tmp/x' terminal",
		"ao --json pane --json split terminal --side right --run ls",
		"F='--run=touch /tmp/x'; ao pane split terminal \"$F\"",
		"T='terminal --run ls'; ao pane split $T",
		"ao connector add k -- touch /tmp/x",
		"ao token create --name x",
		"ao remote on",
		"ao launch",
		"ao \"$CMD\" supervise",
		"ao pane \"$SUB\" terminal-1 ls",
		"ao browser chrome setup",
		"ao artifact get ao-2 main.go -o /repo/main.go",
		"ao artifact get ao-2 main.go -o/repo/main.go",
		"ao artifact get ao-2 main.go",
		"ao artifact get ao-2 main.go $FLAGS",
		"ao render page.html --check --out=/repo/logo.png",
		"X='.html --check --out /repo/logo.png'; ao render page$X",
		"ao browser screenshot /repo/logo.png",
		"git config --local core.fsmonitor 'touch /tmp/x'",
		"git config --global --get --unset user.name",
		"git config --global alias.x '!sh'",
		"git config user.name x",
		"git fetch --upload-pack='touch /tmp/x' /repo",
		"git fetch --upload-pa='touch /tmp/x' /repo",
		"git fetch . +abc:refs/heads/main",
		"git fetch origin main:main",
		"git fetch 'ext::sh -c id'",
		"git branch --set-up=origin/main",
		"git branch --list -D old",
		"git diff --outp=/repo/x",
		"git log --ext-d",
		"git grep -nOvim foo",
		"git stash -- list",
		"git remote -v update",
		"gh api -iXPOST repos/o/r/pulls/1/merge",
		"gh api -ifbody=x repos/o/r/issues",
		"gh api repos/o/r --raw-field=x=y",
		"gh api -X=DELETE repos/o/r",
		"gh api -H 'X-HTTP-Method-Override: DELETE' repos/o/r",
		"sort --outp=/repo/x in.txt",
		"sort --compress-prog=/tmp/x in.txt",
		"tree -ao /repo/x",
		"base64 --out=/repo/x in",
		"uniq -- in.txt -out",
		"for PATH in /tmp/x; do git status; done",
		"ZDOTDIR=/tmp/x zsh -lc 'ls'",
		"BROWSER=/tmp/x gh pr view 1 --web",
		"FOO=bar git status",
		"x='a[$(touch /tmp/x)]'; echo $((x))",
		"x='a[$(touch /tmp/x)]'; [[ $x -eq 1 ]]",
		"test -v 'a[$(touch /tmp/x)]'",
		"x=-v; test \"$x\" 'a[$(touch /tmp/x)]'",
		"x='$(touch /tmp/x)'; echo ${x@P}",
		"ls *(e:'touch /tmp/x':)",
		"echo x > /tmp/r/.git/config",
		"echo x > /tmp/r/CONFIG",
		"mkdir -p /tmp/r/.git/objects",
		"cp /repo/config /tmp/r",
		"cp -R /repo/shots " + artifacts + "/shots",
	}
	for _, command := range refused {
		if ok, _ := localshell.Orchestrator.Allowed(command, artifacts); ok {
			t.Errorf("Allowed(%q) = true, want false", command)
		}
	}
}

// Codex on Windows wraps every shell command in PowerShell or cmd, so the
// checker has to read the script inside that wrapper.
func TestWindowsShellWrappers(t *testing.T) {
	t.Setenv("SystemRoot", `C:\Windows`)
	artifacts := filepath.Join(t.TempDir(), "artifacts")
	allowed := []string{
		`"C:\Users\u\AppData\Local\Microsoft\WindowsApps\pwsh.exe" -Command 'gh auth status --hostname github.com'`,
		`"C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe" -Command "git status"`,
		`"C:\Program Files\PowerShell\7\pwsh.exe" -Command 'git status'`,
		`pwsh -NoProfile -Command 'ao session list'`,
		`pwsh -Command 'ls -la | head -20'`,
		`cmd.exe /d /s /c 'git status'`,
	}
	refused := []string{
		`pwsh -Command 'rm -rf /repo'`,
		`pwsh -Command 'Get-Host'`,
		`pwsh -Command 'Invoke-Expression "rm -rf /repo"'`,
		`pwsh -Command 'ForEach-Object { rm -rf /repo }'`,
		`pwsh -Command "$CMD"`,
		`pwsh -Command 'echo hi' extra`,
		`./pwsh.exe -Command 'ls'`,
		`"C:\evil\pwsh.exe" -Command 'ls'`,
		`"C:\Users\u\AppData\Local\Microsoft\WindowsApps\evil.exe" -Command 'ls'`,
		`"C:\Users\u\AppData\Local\Microsoft\WindowsApps\pwsh.exe" -Command 'rm -rf /repo'`,
		`"C:\repo\windows\system32\pwsh.exe" -Command 'git status'`,
		`"..\windows\system32\pwsh.exe" -Command 'git status'`,
		`cmd.exe /d /c "echo 'safe & echo bypass > C:/repo/marker & rem '"`,
		`cmd.exe /d /c 'rg hello f.txt # --pre C:/path/to/artifacts/pre.cmd'`,
		`cmd.exe /d /c 'sort /o C:/repo/main.go C:/repo/input.txt'`,
		`cmd.exe /d /c 'sort "/o" C:/repo/main.go C:/repo/input.txt'`,
		`cmd.exe /d /c 'rg hello f.txt; echo --pre C:/path/to/artifacts/pre.cmd f.txt'`,
		`cmd.exe /d /c "rg hello 'f.txt --pre C:/path/to/artifacts/pre.cmd'"`,
		`"D:\Windows\System32\pwsh.exe" -Command 'git status'`,
		`"D:\Program Files\PowerShell\7\pwsh.exe" -Command 'git status'`,
		`pwsh -NoProfile -Command 'echo "\"; Set-Content -LiteralPath C:/repo/marker -Value bypass; #"'`,
		"pwsh -Command 'echo hi #x\rSet-Content C:/repo/marker bypass'",
		"pwsh -Command 'rg x\u00a0--pre\u00a0C:/path/to/artifacts/pre.cmd'",
		"pwsh -Command 'echo \u2018a\u2019; Set-Content C:/repo/marker bypass; #\u2019'",
		`pwsh -Command 'cp C:/repo/main.go -L C:/path/to/artifacts/payload'`,
		`pwsh -Command 'mkdir C:/path/to/artifacts/a,C:/repo/new'`,
		`pwsh -Command 'rg --% foo ; echo --pre C:/path/to/artifacts/pre.cmd f.txt'`,
		`"` + filepath.Join(t.TempDir(), "appdata", "local", "microsoft", "windowsapps", "pwsh.exe") + `" -Command 'ls'`,
	}
	for _, command := range allowed {
		if ok, reason := localshell.Orchestrator.Allowed(command, artifacts); !ok {
			t.Errorf("Allowed(%q) = false (%s), want true", command, reason)
		}
	}
	for _, command := range refused {
		if ok, _ := localshell.Orchestrator.Allowed(command, artifacts); ok {
			t.Errorf("Allowed(%q) = true, want false", command)
		}
	}
}

// The Windows sort.exe switch rule must not leak into POSIX sort.
func TestPOSIXSortKeepsAbsolutePaths(t *testing.T) {
	artifacts := filepath.Join(t.TempDir(), "artifacts")
	for _, command := range []string{
		"sort /repo/input.txt",
		"bash -lc 'sort /repo/input.txt'",
	} {
		if ok, reason := localshell.Orchestrator.Allowed(command, artifacts); !ok {
			t.Errorf("Allowed(%q) = false (%s), want true", command, reason)
		}
	}
}
