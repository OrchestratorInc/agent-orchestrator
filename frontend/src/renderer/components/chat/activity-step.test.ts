import { describe, expect, it } from "vitest";
import type { ConversationActivity } from "../../types/conversation";
import { mcpToolName } from "../../lib/mcp-tool";
import {
	activityCommandStep,
	activityToolStep,
	describeCommandStep,
	isExploratoryTool,
	isOrchestratorPlumbing,
	pastTenseHoldsOnFailure,
	runsAOSpawn,
	isFileStepCommand,
	ranCommand,
	summaryShellCommand,
	unwrapShellCommand,
	type CommandStep,
} from "./activity-step";

/** The finished row's text, as it reads: verb, then target. */
function done(command: string): string {
	return text(describeCommandStep(command), "done");
}

function live(command: string): string {
	return text(describeCommandStep(command), "live");
}

function text(step: CommandStep, tense: "done" | "live"): string {
	return [step[tense], step.target].filter(Boolean).join(" ");
}

function commandActivity(overrides: Partial<ConversationActivity>): ConversationActivity {
	return {
		kind: "activity",
		id: "a1",
		activityKind: "command",
		status: "completed",
		summary: "",
		sequence: 1,
		revision: 1,
		...overrides,
	} as ConversationActivity;
}

describe("describeCommandStep", () => {
	it("names reads by the file they read", () => {
		expect(done("sed -n '1,40p' README.md")).toBe("Read README.md");
		expect(done("head -n 40 docs/README.md")).toBe("Read README.md");
		expect(describeCommandStep("head -n 40 docs/README.md").targetTitle).toBe("docs/README.md");
		expect(done("cat package.json tsconfig.json")).toBe("Read 2 files package.json, tsconfig.json");
		expect(done("nl -ba src/app.ts")).toBe("Read app.ts");
		expect(live("sed -n '1,40p' README.md")).toBe("Reading README.md");
		expect(done("sed -n '1,80p' src/a.ts && sed -n '1,80p' src/b.ts")).toBe("Read 2 files a.ts, b.ts");
		expect(done("sed -i 's/a/b/' src/a.ts")).toBe("Edited a.ts");
	});

	it("keeps the file when a reader's flag is a switch, not a value", () => {
		expect(done("cat -n src/a.ts")).toBe("Read a.ts");
		expect(done("wc -c a.ts")).toBe("Read a.ts");
		expect(done("jq -r '.version' package.json")).toBe("Read package.json");
		expect(done("tail -n 20 server.log")).toBe("Read server.log");
		expect(done("bat -r 1:40 src/a.ts")).toBe("Read a.ts");
	});

	it("skips BSD sed's backup suffix after a bare -i", () => {
		expect(done("sed -i '' 's/a/b/' src/a.ts")).toBe("Edited a.ts");
		expect(done("sed -i .bak 's/a/b/' src/a.ts")).toBe("Edited a.ts");
		expect(done("sed -i.bak 's/a/b/' src/a.ts")).toBe("Edited a.ts");
	});

	it("names listings, searches and finds", () => {
		expect(done("ls")).toBe("Listed files");
		expect(done("ls -la .")).toBe("Listed files");
		expect(done("ls does-not-exist")).toBe("Listed does-not-exist");
		expect(done('rg -n "TODO" .')).toBe("Searched for TODO");
		expect(done("rg -c TODO --glob '!node_modules'")).toBe("Searched for TODO");
		expect(done("grep -rn -e 'needle' src")).toBe("Searched for needle");
		expect(done('grep ">" notes.md')).toBe("Searched for >");
		expect(done("rg --files src")).toBe("Listed src");
		// A depth or an ignore pattern is the option's value, not the folder.
		expect(done("tree -L 2")).toBe("Listed files");
		expect(done("tree -L 2 -I node_modules src")).toBe("Listed src");
		expect(done("eza --level 3 docs")).toBe("Listed docs");
		expect(done('find . -type f -name "*.test.ts" | wc -l')).toBe("Found files *.test.ts");
		expect(done("fd component")).toBe("Found files component");
		expect(live('rg -n "TODO" .')).toBe("Searching for TODO");
	});

	it("names git and GitHub steps", () => {
		expect(done("git status")).toBe("Checked git status");
		expect(done("git -C frontend status --short")).toBe("Checked git status");
		expect(done("git log --oneline -3")).toBe("Viewed recent commits");
		expect(done("git branch --show-current")).toBe("Checked current branch");
		expect(done("git diff src/app.ts")).toBe("Viewed changes app.ts");
		expect(done("git checkout -b feat/labels")).toBe("Created branch feat/labels");
		expect(done("git switch main")).toBe("Switched to main");
		expect(done("git commit -m 'fix: x'")).toBe("Committed changes");
		expect(done("git rev-parse HEAD")).toBe("Checked repository");
		expect(done("gh pr view 7804 --json title,number")).toBe("Read PR #7804");
		expect(done("gh pr view https://github.com/o/r/pull/12")).toBe("Read PR #12");
		expect(done("gh pr list --limit 1 --state open")).toBe("Listed pull requests");
		expect(done("gh issue view 44")).toBe("Read issue #44");
		expect(live("gh pr view 7804")).toBe("Reading PR #7804");
		expect(done("gh api -X POST repos/o/r/issues")).toBe("Called the GitHub API repos/o/r/issues");
		expect(done("gh pr review 12 --approve")).toBe("Approved PR #12");
		expect(done("gh pr review 12 --comment -b ok")).toBe("Commented on PR #12");
	});

	it("says what a git subcommand's action did", () => {
		expect(done("git stash")).toBe("Stashed changes");
		expect(done("git stash list")).toBe("Listed stashes");
		expect(done("git stash pop")).toBe("Restored stash");
		expect(done("git stash drop")).toBe("Dropped stash");
		expect(done("git merge --abort")).toBe("Aborted merge");
		expect(done("git merge feat/x")).toBe("Merged feat/x");
		expect(done("git rebase --continue")).toBe("Continued rebase");
		expect(done("git checkout .")).toBe("Restored files");
		expect(done("git checkout -- src/a.ts")).toBe("Restored a.ts");
		expect(done("git checkout feat/x")).toBe("Switched to feat/x");
	});

	it("names file operations", () => {
		expect(done("mkdir -p activity-demo")).toBe("Created folder activity-demo");
		expect(done("mkdir a b")).toBe("Created 2 folders a, b");
		expect(done("touch activity-demo/notes.md")).toBe("Created notes.md");
		expect(done("mv activity-demo/hello.js activity-demo/greet.js")).toBe("Renamed hello.js → greet.js");
		expect(done("mv notes.md archive/")).toBe("Moved notes.md → archive");
		// Without the slash `archive` may be a folder: only a clear rename says Renamed.
		expect(done("mv notes.md archive")).toBe("Moved notes.md → archive");
		expect(done("cp a.txt b.txt")).toBe("Copied a.txt → b.txt");
		expect(done("rm -rf activity-demo")).toBe("Deleted activity-demo");
		expect(done("rm a.txt b.txt")).toBe("Deleted 2 items a.txt, b.txt");
		expect(live("rm -rf activity-demo")).toBe("Deleting activity-demo");
	});

	it("names writes through redirects and heredocs, not the heredoc body", () => {
		expect(done("cat > activity-demo/notes.md <<'EOF'\nline one\nline two\nEOF")).toBe("Wrote notes.md");
		expect(done("cat <<EOF > notes.md\nhello\nEOF")).toBe("Wrote notes.md");
		expect(done("echo hello >> log.txt")).toBe("Appended to log.txt");
		expect(done("tee out.txt")).toBe("Wrote out.txt");
		// `tee` writes the file wherever it sits in the pipeline.
		expect(done("printf 'a\\n' | tee out.txt")).toBe("Wrote out.txt");
		expect(done("echo hi | tee notes.md")).toBe("Wrote notes.md");
		expect(done("cat <<EOF | tee notes.md\nhello\nEOF")).toBe("Wrote notes.md");
		expect(done("echo 127.0.0.1 | sudo tee /etc/hosts")).toBe("Wrote hosts");
		expect(done("echo hi | tee -a log.txt")).toBe("Appended to log.txt");
		// Routing a stream is not writing a file.
		expect(done("rg TODO 2>/dev/null")).toBe("Searched for TODO");
		expect(done("ls missing 2>&1")).toBe("Listed missing");
	});

	it("keeps the work a `tee` only logs", () => {
		expect(done("npm test 2>&1 | tee /tmp/test.log")).toBe("Ran tests");
		expect(done("go test ./... | tee out.txt")).toBe("Ran tests");
		expect(done("make build | tee build.log")).toBe("Built project");
	});

	it("names a chain by the last segment that does something", () => {
		expect(done("git add -A && git commit -m x && git push")).toBe("Pushed changes");
		expect(done("rm -rf dist && npm run build")).toBe("Built project");
		expect(done("npm ci && npm test")).toBe("Ran tests");
		expect(done("sleep 30 && gh pr checks 12")).toBe("Checked CI #12");
		expect(done("cat a.ts && rm -rf src")).toBe("Deleted src");
		// A trailing look or report does not take the name from the work before it.
		expect(done("npm test && echo done")).toBe("Ran tests");
		expect(done("git add . && git status")).toBe("Staged changes");
		// With nothing but looking, the first one names it.
		expect(done("git status && git diff")).toBe("Checked git status");
	});

	it("reads every line of a multi-line command", () => {
		expect(done("git add .\ngit commit -m x")).toBe("Committed changes");
		expect(done("cd frontend\nnpm test")).toBe("Ran tests");
		expect(done("npm test |\n  tee log.txt")).toBe("Ran tests");
		expect(done('git commit -m "first line\nsecond line"')).toBe("Committed changes");
		expect(done("git commit -m \"$(cat <<'EOF'\nrm -rf everything\nEOF\n)\"")).toBe("Committed changes");
		expect(done("cat > a.sh <<'EOF'\nrm -rf everything\nEOF\nnpm test")).toBe("Ran tests");
	});

	it("leaves comments out", () => {
		expect(done("# Check status\ngit status")).toBe("Checked git status");
		expect(done("rm a.txt # don't keep it")).toBe("Deleted a.txt");
		expect(done("#!/bin/bash\nnpm test")).toBe("Ran tests");
		expect(done('grep "# heading" notes.md')).toBe("Searched for # heading");
	});

	it("keeps a nonbreaking space inside a word, as the shell does", () => {
		expect(done("cat src/one\u00a0two.txt")).toBe("Read one\u00a0two.txt");
		expect(done(unwrapShellCommand("bash -c 'cat src/three\u00a0#four.txt'"))).toBe("Read three\u00a0#four.txt");
		expect(done("cat src/three #four.txt")).toBe("Read three");
		expect(done("cat src/one two.txt")).toBe("Read 2 files one, two.txt");
		expect(done("cat src/one\\\u00a0two.txt src/my\\ file.txt")).toBe("Read 2 files one\u00a0two.txt, my file.txt");
		expect(done("cat C:\\Users\\me\\a.txt")).toBe("Read a.txt");
		expect(done("cat one\u00a0two.txt")).toBe("Read one\u00a0two.txt");
		expect(done("cat src/one\\ #two.txt # note")).toBe("Read one #two.txt");
		expect(done("cat one\u00a0#two.txt one\\ #three.txt")).toBe("Read 2 files one\u00a0#two.txt, one #three.txt");
	});

	it("reads `&>` as a redirect and `$(...)` as part of its word", () => {
		expect(done("command -v gh &>/dev/null && gh pr list")).toBe("Listed pull requests");
		expect(done("npm test &> out.log")).toBe("Ran tests");
		expect(done("cd $(git rev-parse --show-toplevel) && npm test")).toBe("Ran tests");
		expect(done("FOO=$(date) npm test")).toBe("Ran tests");
		// One word, so one item; unexpanded, so it is not named.
		expect(done("rm -rf $(find . -name x)")).toBe("Deleted");
	});

	it("names scripts, tests, installs and builds", () => {
		expect(done("node activity-demo/hello.js")).toBe("Ran hello.js");
		expect(live("node activity-demo/hello.js")).toBe("Running hello.js");
		expect(done("python3 scripts/check.py")).toBe("Ran check.py");
		expect(done("./scripts/setup.sh")).toBe("Ran setup.sh");
		expect(done("npm test")).toBe("Ran tests");
		expect(done("pnpm --filter frontend test")).toBe("Ran tests");
		expect(done("npm run test:unit")).toBe("Ran tests");
		expect(done("npx vitest run src")).toBe("Ran tests");
		expect(done("go test ./...")).toBe("Ran tests");
		expect(done("python -m pytest -q")).toBe("Ran tests");
		expect(done("npm install")).toBe("Installed packages");
		expect(done("npm i lodash")).toBe("Installed packages lodash");
		expect(done("npm run build")).toBe("Built project");
		expect(done("npx tsc --noEmit")).toBe("Type-checked");
		expect(done("npm run lint")).toBe("Ran lint");
		expect(done("npx prettier --write src")).toBe("Formatted files");
		expect(done("npm run seed")).toBe("Ran seed");
		expect(done("make test")).toBe("Ran tests");
		expect(done("make release")).toBe("Ran make release");
		// make's folder, file and job count are option values, not the target.
		expect(done("make -C frontend test")).toBe("Ran tests");
		expect(done("make -f ci.mk -j 4 release")).toBe("Ran make release");
		expect(done("make -j test")).toBe("Ran tests");
		// `go run` names a file, and a package as typed.
		expect(done("go run main.go")).toBe("Ran main.go");
		expect(done("go run .")).toBe("Ran go run .");
		expect(done("go run ./cmd/server")).toBe("Ran go run ./cmd/server");
	});

	it("skips deno's and tsx's subcommand before the script", () => {
		expect(done("deno run -A main.ts")).toBe("Ran main.ts");
		expect(done("deno main.ts")).toBe("Ran main.ts");
		expect(done("deno test")).toBe("Ran tests");
		expect(describeCommandStep("deno test").icon).toBe("test");
		expect(done("deno task dev")).toBe("Started dev");
		expect(done("deno eval 'console.log(1)'")).toBe("Ran deno eval");
		expect(done("tsx watch src/index.ts")).toBe("Ran index.ts");
	});

	it("names network fetches and waits", () => {
		expect(done("curl -s https://nodejs.org/dist/index.json")).toBe("Fetched nodejs.org");
		expect(done("sleep 6 && echo done")).toBe("Waited 6s");
		expect(live("sleep 6 && echo done")).toBe("Waiting 6s");
	});

	it("looks past cd, env assignments, wrappers and shell -c", () => {
		expect(done("cd frontend && rg useState")).toBe("Searched for useState");
		expect(done("(cd frontend && ls src)")).toBe("Listed src");
		expect(done("CI=1 npm test")).toBe("Ran tests");
		expect(done("timeout 30 npm test")).toBe("Ran tests");
		expect(done("bash -lc 'git status'")).toBe("Checked git status");
		// A wrapper's option values are not the program.
		expect(done("sudo -u postgres psql")).toBe("Queried database psql");
		expect(done("timeout -s KILL 30 npm test")).toBe("Ran tests");
		expect(done("env -u DEBUG node server.js")).toBe("Ran server.js");
	});

	it("looks past shell grammar to the program it runs", () => {
		expect(done('for f in src/*.ts; do wc -l "$f"; done')).toBe("Read file");
		const lookup = 'for p in AGENTS.md ../AGENTS.md; do if [ -f "$p" ]; then printf "\\n%s\\n" "$p"; cat "$p"; fi; done';
		expect(done(lookup)).toBe("Looked for AGENTS.md");
		expect(live(lookup)).toBe("Looking for AGENTS.md");
		const prefixedLookup = '"ls -la; rg --files --hidden; for p in /AGENTS.md /Users/AGENTS.md; do if [ -f \\"$p" ]; then printf "\\n%s\\n" "$p"; cat "$p"; fi; done\'';
		expect(done(prefixedLookup)).toBe("Looked for AGENTS.md");
		expect(done('for p in AGENTS.md ../AGENTS.md; do if [ -f "$p" ]; then cat "$p"; rm "$p"; fi; done')).not.toBe("Looked for AGENTS.md");
		expect(done("if [ -f a.ts ]; then cat a.ts; fi")).toBe("Read a.ts");
		expect(done("if ! grep -q TODO notes.md; then echo none; fi")).toBe("Searched for TODO");
		expect(done("while true; do sleep 5; done")).toBe("Waited 5s");
		expect(done("test -f a.ts && cat a.ts")).toBe("Read a.ts");
		expect(done('n=0; while true; do s=$(ao session get standalone-2 2>&1); if echo "$s" | grep -q "idle"; then n=$((n+1)); [ $n -ge 2 ] && break; else n=0; fi; sleep 10; done; echo "$s" | head -10')).toBe("Waited for standalone-2");
		expect(done("while true; do s=`ao session get s-1`; sleep 10; done")).toBe("Waited for s-1");
		expect(done("while ao session get s-1; do npm test; sleep 10; done")).toBe("Ran tests");
		expect(done('echo "while sleep ao session get s-1" && npm test')).toBe("Ran tests");
		expect(done("echo 'while `ao session get s-1` sleep 10' && npm test")).toBe("Ran tests");
		expect(done("rg \\`README\\` docs")).toBe("Searched for \\`README\\`");
		expect(done('echo "---" && git status -s')).toBe("Checked git status");
	});

	it("names files in any script and Windows paths by their name", () => {
		expect(done("cat ファイル.md")).toBe("Read ファイル.md");
		expect(done("cat C:\\repo\\src\\a.ts")).toBe("Read a.ts");
		expect(describeCommandStep("cat C:\\repo\\src\\a.ts").targetTitle).toBe("C:\\repo\\src\\a.ts");
	});

	it("names containers, cloud CLIs, releases, and any other program clearly", () => {
		expect(done("docker compose up -d")).toBe("Started containers");
		expect(live("docker compose up -d")).toBe("Starting containers");
		expect(describeCommandStep("docker ps").icon).toBe("container");
		expect(done("gh release list --repo Untrivial-ai/agent-orchestrator --limit 15")).toBe("Listed releases");
		expect(describeCommandStep("gh release view v0.15.10")).toMatchObject({ done: "Viewed release", target: "v0.15.10", icon: "release" });
		expect(done("kubectl get pods -n prod")).toBe("Inspected cluster pods");
		expect(done("terraform plan")).toBe("Planned infrastructure");
		expect(done("uv run --with pytest pytest tests/")).toBe("Ran tests");
		expect(done("uv run --with ruff ruff format")).toBe("Formatted files");
		expect(done("git worktree add -b feat ../wt main")).toBe("Created worktree wt");
		expect(done("git worktree add --orphan ../empty")).toBe("Created worktree empty");
		expect(pastTenseHoldsOnFailure({ done: "Queried database" })).toBe(true);
		expect(pastTenseHoldsOnFailure({ done: "Inspected cluster" })).toBe(true);
		expect(done("node -e 'console.log(1)'")).toBe("Ran node");
		// `-` is stdin, usually a heredoc, not a script named "-".
		expect(done("python3 - <<'PY'\nprint(1)\nPY")).toBe("Ran python3");
		expect(done("bash - <<'SH'\necho hi\nSH")).toBe("Ran bash");
		expect(done("sh -")).toBe("Ran sh");
		expect(describeCommandStep("ffmpeg -i in.mp4 out.mp4").icon).toBe("run");
		expect(done("")).toBe("Ran command");
	});

	it("names a line that only sets up the shell", () => {
		expect(done("cd frontend")).toBe("Changed folder frontend");
		expect(live("cd /w/app/src")).toBe("Changing folder src");
		expect(done("export CI=1 FOO=2")).toBe("Set CI, FOO");
		expect(done("set -euo pipefail")).toBe("Set shell options");
		expect(done("source .env")).toBe("Loaded .env");
		expect(done("test -f a.ts")).toBe("Checked condition");
		expect(done("[ -f a.ts ]")).toBe("Checked condition");
		// Setup in front of real work does not name it.
		expect(done("cd frontend && npm test")).toBe("Ran tests");
	});
});

describe("Orchestrator CLI", () => {
	it("names ao commands for what they do, never as ao", () => {
		expect(done("ao preview /data/artifacts/s-1/hello.html")).toBe("Previewed hello.html");
		expect(done("ao browser console | grep -c 'Button clicked'")).toBe("Checked the browser console for Button clicked");
		expect(done("ao browser console --json | python3 -c 'print(1)'")).toBe("Checked the browser console");
		expect(done("ao browser console; rg TODO src | head")).toBe("Checked the browser console");
		expect(done("ao browser tab new http://localhost:3000")).toBe("Opened http://localhost:3000");
		expect(done("ao browser errors | head -20")).toBe("Checked the page for errors");
		expect(done('ao browser act "Click me button" --expect-dom-change')).toBe("Interacted with the page");
		expect(done("ao artifact add /data/artifacts/s-1/hello.html")).toBe("Saved deliverable hello.html");
		expect(done('ao report --checkpoint --note "tests pass"')).toBe("Shared progress");
		expect(done('ao report --done --note "shipped"')).toBe("Marked the task done");
		expect(done("ao session claim-pr https://github.com/o/r/pull/12")).toBe("Claimed PR #12");
		expect(done('ao session claim-pr "$AO_SESSION_ID" https://github.com/o/r/pull/12 --no-takeover')).toBe("Claimed PR #12");
		expect(done("ao session claim-pr 12 -p demo")).toBe("Claimed PR #12");
		expect(done("ao session kill market-place-7 2>&1 | tail -2; sleep 5; ao session get standalone-2")).toBe("Terminated market-place-7");
		expect(live("ao session kill market-place-7")).toBe("Terminating market-place-7");
		expect(done("/Users/me/app/daemon/ao frobnicate")).toBe("Used Orchestrator");
		expect(live("ao preview README.md")).toBe("Previewing README.md");
	});

	it("names a session only when the command names one literally", () => {
		expect(done("ao session get agent-orchestrator-13")).toBe("Checked session agent-orchestrator-13");
		expect(done('ao send --session agent-orchestrator-447 --message "hi"')).toBe("Messaged session agent-orchestrator-447");
		// A loop variable is not a session id.
		expect(done("for s in 13 14 15; do ao session get agent-orchestrator-$s --json; done")).toBe("Checked session");
		expect(live('ao session get "agent-orchestrator-${s}"')).toBe("Checking session");
		expect(done('ao send --session "$SESSION" --message "hi"')).toBe("Messaged session");
		expect(done("ao session get $(cat id.txt)")).toBe("Checked session");
		expect(done("ao session get app-$$")).toBe("Checked session");
		// Single quotes keep `$s` literal, so that is the session's name.
		expect(done("ao session get 'agent-orchestrator-$s'")).toBe("Checked session agent-orchestrator-$s");
		// A `bash -c` script is shell code, so its `$s` expands even inside the outer quotes.
		expect(done("bash -lc 'ao session get agent-orchestrator-$s'")).toBe("Checked session");
		expect(done("bash -lc \"ao session get 'agent-orchestrator-\\$s'\"")).toBe("Checked session agent-orchestrator-$s");
		// Unescaped, the outer double quotes expand `$s` before the inner single quotes apply.
		expect(done("bash -lc \"ao session get 'agent-orchestrator-$s'\"")).toBe("Checked session");
	});

	it("falls back to the step's own label when its target is still a shell variable", () => {
		expect(done('ao spawn --name "worker-$i" --task x')).toBe("Started a session");
		expect(done("ao preview $URL")).toBe("Previewed the page");
		expect(done("for f in a.ts b.ts; do cat src/$f; done")).toBe("Read file");
		expect(done('grep "$PATTERN" src')).toBe("Searched files");
		expect(done("ls $DIR")).toBe("Listed files");
		expect(done("git diff $BASE..HEAD")).toBe("Viewed changes");
		expect(describeCommandStep("git diff $BASE..HEAD").targetTitle).toBeUndefined();
		// A blanked operand leaves no half-named target behind.
		expect(done('cp "$SRC" "$DEST"')).toBe("Copied");
		expect(describeCommandStep('cp "$SRC" "$DEST"').targetTitle).toBeUndefined();
		expect(done('mv "$a" "$b"')).toBe("Moved");
		expect(done('rm "$a" b.txt')).toBe("Deleted 2 items");
		// The fallback keeps the step's own verb: a new branch is not a switch.
		expect(done('git checkout -b "$B"')).toBe("Created branch");
		expect(live('git switch -c "$B"')).toBe("Creating branch");
		expect(done('git checkout -B "$B" origin/main')).toBe("Created branch");
		// No label ends waiting for a target.
		expect(done('echo x >> "$LOG"')).toBe("Appended to file");
		expect(live('git checkout "$BRANCH"')).toBe("Switching branch");
		expect(live('chmod +x "$f"')).toBe("Changing permissions");
		expect(live('which "$BIN"')).toBe("Checking for a command");
		// A variable in an assignment in front of the program leaves the program named.
		expect(done('FOO=$BAR grep "$P" src')).toBe("Searched files");
		expect(done("FOO=$BAR cat src/$f")).toBe("Read file");
		expect(done("A=$B ls $DIR")).toBe("Listed files");
		expect(done("PORT=$PORT ao preview http://localhost:$PORT")).toBe("Previewed the page");
		// Inside a `bash -c` script the script is what gets named again.
		expect(done("bash -lc 'grep \"$PATTERN\" src'")).toBe("Searched files");
		expect(done("bash -lc \"grep '\\$x' src\"")).toBe("Searched for $x");
		// Literal operands still name the step.
		expect(done('ao spawn --name "worker-1" --task x')).toBe("Started worker-1");
		expect(done("ls src")).toBe("Listed src");
	});

	it("names a spawn for the agent it starts", () => {
		const spawn = "ao spawn --project market-place --name 'background config snapshot' --prompt 'Read the config'";
		expect(done(spawn)).toBe("Started background config snapshot");
		expect(live(spawn)).toBe("Starting background config snapshot");
		expect(done("ao spawn --project market-place")).toBe("Started a session");
	});

	it("knows a spawn by `ao spawn` in a command's place, not by the words anywhere", () => {
		expect(runsAOSpawn("ao spawn --project market-place --name 'snapshot'")).toBe(true);
		expect(runsAOSpawn("cd /repo && AO_DEBUG=1 ao spawn --name 'snapshot'")).toBe(true);
		expect(runsAOSpawn("'/Users/me/.ao/bin/ao' spawn --name 'snapshot'")).toBe(true);
		expect(runsAOSpawn("\"/opt/ao tools/ao\" spawn")).toBe(true);
		expect(runsAOSpawn("bash -lc 'ao spawn --name snapshot'")).toBe(true);
		expect(runsAOSpawn("bash -lc 'cd /repo\nao spawn --name snapshot'")).toBe(true);
		expect(runsAOSpawn("zsh -lc \"cd /repo\nexport AO_DEBUG=1\nao spawn --name 'snapshot'\"")).toBe(true);
		expect(runsAOSpawn("bash -lc 'cd /repo\ngrep -rn \"ao spawn\" docs/'")).toBe(false);
		expect(runsAOSpawn("grep -rn 'ao spawn' docs/")).toBe(false);
		expect(runsAOSpawn("echo \"run ao spawn later\"")).toBe(false);
		expect(runsAOSpawn("ao send --session s-1 --message 'ao spawn failed'")).toBe(false);
		expect(runsAOSpawn("ao spawned")).toBe(false);
	});

	it("names a chain of browser steps by the step that acts", () => {
		expect(done('ao preview a.html && ao browser wait --load && ao browser act "Click me" ; ao browser console')).toBe(
			"Interacted with the page",
		);
	});

	it("treats reading Orchestrator's guides and ao --help as plumbing", () => {
		const guide = "/Users/me/.ao/data/skills/using-ao/commands/preview.md";
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `cat ${guide}` } }))).toBe(true);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `sed -n 1,80p ${guide}` } }))).toBe(true);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: "ao browser --help" } }))).toBe(true);
		expect(isOrchestratorPlumbing(toolActivity("Read", "read", { file_path: "/Users/me/.ao/data/skills/using-ao/SKILL.md" }))).toBe(true);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `cat ${guide} README.md` } }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `cat ${guide} notes` } }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `cat ${guide} | cat > guide-copy.md` } }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `cat ${guide} | head -40` } }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `source ./setup.sh && cat ${guide}` } }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `. ./setup.sh; cat ${guide}` } }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `cd /tmp && cat ${guide}` } }))).toBe(true);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `sed -e 'w copy.md' ${guide}` } }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `sed 'w copy.md' ${guide}` } }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: "ao browser --help" }, status: "failed" }))).toBe(false);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: `cat ${guide}` }, status: "running" }))).toBe(true);
		expect(isOrchestratorPlumbing(commandActivity({ detail: { command: "ao preview README.md" } }))).toBe(false);
		expect(isOrchestratorPlumbing(toolActivity("Read", "read", { file_path: "/w/app/README.md" }))).toBe(false);
	});

	it("updates guide visibility when a command or its status changes", () => {
		const activity = commandActivity({ detail: { command: "ao browser --help" } });
		expect(isOrchestratorPlumbing(activity)).toBe(true);
		expect(isOrchestratorPlumbing(activity)).toBe(true);
		for (const status of ["failed", "cancelled"] as const) {
			activity.status = status;
			expect(isOrchestratorPlumbing(activity)).toBe(false);
		}
		activity.status = "running";
		expect(isOrchestratorPlumbing(activity)).toBe(true);
		activity.detail = { command: "ao preview README.md" };
		expect(isOrchestratorPlumbing(activity)).toBe(false);
		expect(isOrchestratorPlumbing(activity)).toBe(false);
		activity.detail.command = "ao session --help";
		expect(isOrchestratorPlumbing(activity)).toBe(true);
		expect(isOrchestratorPlumbing(commandActivity({ id: activity.id, detail: { command: "npm test" } }))).toBe(false);
	});
});

describe("program checks", () => {
	it("names the work after a `command -v` check, and a check on its own", () => {
		expect(done("command -v gh && gh pr list --state open --limit 1 --json number,title")).toBe("Listed pull requests");
		expect(done("which node")).toBe("Checked for node");
		expect(done("command -v gh")).toBe("Checked for gh");
	});
});

describe("activityCommandStep", () => {
	it("reads the command from detail when there is one", () => {
		const step = activityCommandStep(commandActivity({ summary: "ls", detail: { command: "rg TODO" } }));
		expect(text(step, "done")).toBe("Searched for TODO");
	});

	it("uses the provider's description when the command's target is still a shell variable", () => {
		const loop = "for s in 13 14 15; do ao session get agent-orchestrator-$s --json; done";
		const described = commandActivity({ detail: { command: loop, input: { command: loop, description: "Check sessions 13 to 15" } } });
		expect(activityCommandStep(described)).toEqual({ done: "Check sessions 13 to 15", live: "Check sessions 13 to 15", icon: "tool" });
		// Without one, the row still does not claim a session called "agent-orchestrator-$s".
		expect(text(activityCommandStep(commandActivity({ detail: { command: loop } })), "done")).toBe("Checked session");
		expect(text(activityCommandStep(commandActivity({ detail: { command: loop, input: { command: loop, description: "  " } } })), "done")).toBe(
			"Checked session",
		);
		// `$f` is not taken for a file name, so the row names no file and keeps its own label.
		const read = 'for f in a.ts b.ts; do cat "$f"; done';
		expect(text(activityCommandStep(commandActivity({ detail: { command: read, input: { description: "Show both files" } } })), "done")).toBe(
			"Read file",
		);
	});

	it("reads what expands from the wrapped command, not the unwrapped one", () => {
		const row = (rawCommand: string, description?: string) =>
			text(activityCommandStep(commandActivity({ detail: { command: rawCommand, rawCommand, ...(description ? { input: { description } } : {}) } })), "done");
		// The outer double quotes expand `$s` before the script's single quotes apply.
		expect(row(`bash -lc "ao session get 'app-$s'"`)).toBe("Checked session");
		expect(row(`bash -lc "ao session get 'app-$s'"`, "Check the app sessions")).toBe("Check the app sessions");
		expect(row(`bash -lc "grep '$x' src"`, "Search for the pattern")).toBe("Search for the pattern");
		// Escaped for the outer shell, the script's single quotes keep it literal.
		expect(row(`bash -lc "ao session get 'app-\\$s'"`)).toBe("Checked session app-$s");
		// A single-quoted script still has its own variable found inside it.
		expect(row("/bin/zsh -lc 'for s in 1 2; do ao session get app-$s; done'")).toBe("Checked session");
		expect(row("bash -c -- 'ao session get app-$s'")).toBe("Checked session");
		expect(row("bash -c -- 'ao session get app-$s'", "Check the app sessions")).toBe("Check the app sessions");
	});

	it("keeps the command's own name when its target is literal", () => {
		const input = { description: "Look up session 13" };
		expect(text(activityCommandStep(commandActivity({ detail: { command: "ao session get agent-orchestrator-13", input } })), "done")).toBe(
			"Checked session agent-orchestrator-13",
		);
		// A `$` that ends a pattern is a regex anchor, not a variable.
		expect(text(activityCommandStep(commandActivity({ detail: { command: "rg 'TODO$' src", input } })), "done")).toBe("Searched for TODO$");
		expect(text(activityCommandStep(commandActivity({ detail: { command: "cat README.md", input } })), "done")).toBe("Read README.md");
	});

	it("names a Codex web search, which has only a summary", () => {
		const step = activityCommandStep(commandActivity({ summary: "Searched the web for latest stable Node.js version" }));
		expect(step).toMatchObject({ done: "Searched the web for", live: "Searching the web for", target: "latest stable Node.js version", icon: "web" });
		expect(text(activityCommandStep(commandActivity({ summary: "Searched the web" })), "done")).toBe("Searched the web");
		// A web search whose query contains `&&` is never recovered as a shell command.
		const ampSearch = commandActivity({ summary: 'Searched the web for site:example.com "a && b"' });
		expect(summaryShellCommand(ampSearch)).toBeUndefined();
	});

	it("reads a summary that is a known command line", () => {
		expect(text(activityCommandStep(commandActivity({ summary: "`git status`" })), "done")).toBe("Checked git status");
	});

	it("shows a provider's title as written when there is no command line", () => {
		expect(text(activityCommandStep(commandActivity({ summary: "List files in the folder" })), "done")).toBe("List files in the folder");
		// Prose can start with a program's name; only a backticked title is a command.
		expect(text(activityCommandStep(commandActivity({ summary: "make the build pass" })), "done")).toBe("make the build pass");
		expect(text(activityCommandStep(commandActivity({ summary: "touch up README" })), "done")).toBe("touch up README");
		expect(text(activityCommandStep(commandActivity({ summary: "`touch README`" })), "done")).toBe("Created README");
		expect(text(activityCommandStep(commandActivity({ summary: "`docker ps`" })), "done")).toBe("Listed containers");
	});

	it("keeps the generic label for a title that names nothing", () => {
		expect(text(activityCommandStep(commandActivity({ summary: "Ran a command" })), "done")).toBe("Ran command");
		expect(text(activityCommandStep(commandActivity({ summary: "Terminal" })), "done")).toBe("Ran command");
		expect(text(activityCommandStep(commandActivity({ summary: "" })), "done")).toBe("Ran command");
	});
});

/** Claude Code's built-in tools over ACP, with the detail its driver records. */
function toolActivity(providerToolName: string | undefined, toolKind: string, input: unknown, summary = ""): ConversationActivity {
	return commandActivity({
		activityKind: "mcp_tool",
		summary,
		detail: { protocol: "acp", providerToolName, toolKind, input } as ConversationActivity["detail"],
	});
}

describe("activityToolStep", () => {
	it("names untitled ACP calls in words instead of their raw titles", () => {
		const query = '"GitHub Event Streams" "OAuth app" OR "GitHub App"';
		const search = activityToolStep(toolActivity(undefined, "search", { query }, `${JSON.stringify(query)} on Web`))!;
		expect(text(search, "done")).toBe("Searched the web for GitHub Event Streams OAuth app, GitHub App");
		expect(search.targetTitle).toBe(query);
		expect(search.icon).toBe("web");
		// With no input, the query is read from the title with its escapes undone and cleaned.
		expect(activityToolStep(toolActivity(undefined, "search", undefined, '"\\"a b\\" c" on Web'))).toMatchObject({
			target: "a b c",
			targetTitle: '"a b" c',
		});

		const read = activityToolStep(toolActivity(undefined, "read", { Path: "/w/app/docs/DESIGN.md", EndLine: 40 }, "File docs/DESIGN.md"))!;
		expect(text(read, "done")).toBe("Read DESIGN.md");
		expect(activityToolStep(toolActivity(undefined, "read", {}, "File .ao/attachments/shot.png"))).toMatchObject({ target: "shot.png" });

		expect(text(activityToolStep(toolActivity(undefined, "other", { DurationSeconds: 120, toolSummary: "Check the review again" }, "Run schedule"))!, "done")).toBe("Check the review again");
		expect(text(activityToolStep(toolActivity(undefined, "other", { Action: "list" }, "Run manage_task"))!, "done")).toBe("Used manage task");
		expect(text(activityToolStep(toolActivity(undefined, "other", { questions: [] }, "Run ask_question"))!, "done")).toBe("Asked a question");
		// Using or asking stays true when the call fails, so a failed row keeps the past tense.
		expect(pastTenseHoldsOnFailure({ done: "Used" })).toBe(true);
		expect(pastTenseHoldsOnFailure({ done: "Asked a question" })).toBe(true);
		// A search titled with the grep it ran, or ``Find `…` ``, is named from its pattern.
		expect(text(activityToolStep(toolActivity(undefined, "search", { path: "/w/app", pattern: "\\bax\\b" }, 'grep | head -30 --include="*.md" "\\bax\\b"'))!, "done")).toBe("Searched for \\bax\\b");
		expect(text(activityToolStep(toolActivity(undefined, "search", { pattern: "*.jsonl" }, "Find `*.jsonl`"))!, "done")).toBe("Found files *.jsonl");
		// A named tool this does not know keeps its own title.
		expect(text(activityToolStep(toolActivity("ReadFile", "read", { path: "src/app.ts" }, "ReadFile src/app.ts"))!, "done")).toBe("ReadFile src/app.ts");
		// An MCP call keeps its own row, named by server and tool.
		expect(activityToolStep(toolActivity(undefined, "other", { pid: 1 }, "Run mcp_ao_list_windows"))).toBeUndefined();
		expect(mcpToolName(toolActivity(undefined, "other", {}, "Run mcp_ao_list_windows"))).toEqual({ server: "ao", tool: "list_windows" });
	});

	it("names a web search by its query instead of showing the bare query", () => {
		const search = toolActivity("WebSearch", "fetch", { query: "latest stable Node.js version" }, '"latest stable Node.js version"');
		const step = activityToolStep(search)!;
		expect(text(step, "done")).toBe("Searched the web for latest stable Node.js version");
		expect(text(step, "live")).toBe("Searching the web for latest stable Node.js version");
		expect(step.icon).toBe("web");

		// Search operators like site: and OR split into a clean site chip and readable query.
		const raw = 'site:docs.github.com "if: ${{ !cancelled() }}" OR "always()"';
		const scoped = activityToolStep(toolActivity("WebSearch", "fetch", { query: raw }, raw))!;
		expect(scoped).toMatchObject({
			done: "Searched",
			live: "Searching",
			site: "docs.github.com",
			target: "if: ${{ !cancelled() }}, always()",
			targetTitle: raw,
			icon: "web",
		});

		// Long grep alternations collapse to the first pattern plus a remaining count.
		const grep = activityToolStep(toolActivity("Grep", "search", { pattern: "ActivityRow|McpToolActivityRow|GenericActivityRow|AutoReviewRow" }))!;
		expect(grep).toMatchObject({
			done: "Searched for",
			target: "ActivityRow",
			targetTitle: "ActivityRow|McpToolActivityRow|GenericActivityRow|AutoReviewRow",
			extraCount: 3,
			icon: "search",
		});

		// Grok ACP WebSearch without input.query reads query from detail.query or rawOutput.action.
		const grokOutput = JSON.stringify({ action: { type: "search", query: "Go slices", sources: [{ url: "https://go.dev/blog/slices-intro" }] } });
		const grokStep = activityToolStep(commandActivity({
			summary: "Web search:",
			detail: { providerToolName: "WebSearch", toolKind: "fetch", input: { backend: true, variant: "WebSearch" }, output: grokOutput },
		}))!;
		expect(text(grokStep, "done")).toBe("Searched the web for Go slices");
		expect(text(grokStep, "live")).toBe("Searching the web for Go slices");
		expect(grokStep.icon).toBe("web");

		for (const type of ["open_page", "find_in_page"]) {
			const page = activityToolStep(commandActivity({
				summary: "Run browser_step",
				detail: {
					toolKind: "fetch",
					input: {},
					output: JSON.stringify({ action: { type, url: "https://go.dev/blog" } }),
				},
			}))!;
			expect(text(page, "done")).toBe("Fetched go.dev");
		}

		const untypedAction = activityToolStep(commandActivity({
			summary: "Run browser_step",
			detail: {
				toolKind: "fetch",
				input: {},
				output: JSON.stringify({ action: { url: "https://app.test" } }),
			},
		}))!;
		expect(text(untypedAction, "done")).toBe("Used browser step");

		const unrelatedSearch = activityToolStep(commandActivity({
			summary: "Run browser_step",
			detail: {
				toolKind: "other",
				input: {},
				output: JSON.stringify({ action: { type: "search", query: "not a web search" } }),
			},
		}))!;
		expect(text(unrelatedSearch, "done")).toBe("Used browser step");

		const untitledFetchWithQuery = activityToolStep(commandActivity({
			summary: "Run query_docs",
			detail: {
				toolKind: "fetch",
				input: { query: "react hooks" },
			},
		}))!;
		expect(text(untitledFetchWithQuery, "done")).toBe("Used query docs");
		expect(untitledFetchWithQuery.icon).toBe("tool");

		const variantFetchWithQuery = activityToolStep(commandActivity({
			summary: "Run query_docs",
			detail: {
				toolKind: "fetch",
				input: { variant: "WebSearch", query: "react hooks" },
			},
		}))!;
		expect(text(variantFetchWithQuery, "done")).toBe("Searched the web for react hooks");

		const truncated = activityToolStep(commandActivity({
			summary: "Web search:",
			detail: {
				providerToolName: "WebSearch",
				toolKind: "fetch",
				input: { backend: true, variant: "WebSearch" },
				output: grokOutput,
				outputTruncated: true,
			},
		}))!;
		expect(text(truncated, "done")).toBe("Searched the web");

		for (const detail of [
			{ providerToolName: "WebSearch", toolKind: "fetch" as const, input: { backend: true, variant: "WebSearch" }, query: "Go slices" },
			{ providerToolName: "web_search", toolKind: "search" as const, input: { backend: true, variant: "WebSearch" }, query: "Go slices" },
			{ toolKind: "search" as const, input: { backend: true, variant: "WebSearch" }, query: "Go slices" },
		]) {
			const step = activityToolStep(commandActivity({ summary: "Web search:", detail }))!;
			expect(text(step, "done")).toBe("Searched the web for Go slices");
			expect(step.icon).toBe("web");
		}

		// File search remains unaffected.
		expect(text(activityToolStep(toolActivity("Grep", "search", { pattern: "Go slices" }))!, "done")).toBe("Searched for Go slices");
	});

	it("names reads, searches and fetches like the commands that do the same", () => {
		const read = activityToolStep(toolActivity("Read", "read", { file_path: "/w/market-place/README.md", limit: 40 }, "Read README.md (1 - 40)"))!;
		expect(read).toMatchObject({ done: "Read", target: "README.md", targetTitle: "/w/market-place/README.md", icon: "read" });
		const windowsRead = activityToolStep(toolActivity("Read", "read", { file_path: "C:\\repo\\src\\a.ts" }))!;
		expect(windowsRead).toMatchObject({ target: "a.ts", targetTitle: "C:\\repo\\src\\a.ts" });
		expect(text(activityToolStep(toolActivity("LS", "search", { path: "." }))!, "done")).toBe("Listed files");
		expect(activityToolStep(toolActivity("LS", "search", { path: "/w/app/src" }))).toMatchObject({ target: "src", targetTitle: "/w/app/src" });
		expect(text(activityToolStep(toolActivity("Grep", "search", { pattern: "TODO" }))!, "done")).toBe("Searched for TODO");
		expect(text(activityToolStep(toolActivity("Glob", "search", { pattern: "**/*.test.ts" }))!, "done")).toBe("Found files **/*.test.ts");
		const fetch = activityToolStep(toolActivity("WebFetch", "fetch", { url: "https://versionlog.com/nodejs/" }))!;
		expect(fetch).toMatchObject({ done: "Fetched", target: "versionlog.com", targetTitle: "https://versionlog.com/nodejs/" });
		expect(text(activityToolStep(toolActivity("ToolSearch", "other", { query: "select:WebSearch,TaskCreate" }))!, "done")).toBe(
			"Loaded tools WebSearch, TaskCreate",
		);
	});

	it("keeps an MCP server's tool and an unknown tool's title", () => {
		const mcp = commandActivity({ activityKind: "mcp_tool", summary: "search_issues", detail: { server: "linear", toolName: "search_issues" } });
		expect(activityToolStep(mcp)).toBeUndefined();
		expect(activityToolStep(toolActivity("SubagentHandback", "other", {}, "SubagentHandback"))).toBeUndefined();
		// Claude Code names an MCP tool in full, with no separate server field.
		expect(activityToolStep(toolActivity("mcp__linear__get_issue", "read", {}, "mcp__linear__get_issue"))).toBeUndefined();
		expect(isExploratoryTool(toolActivity("mcp__linear__get_issue", "read", {}, "mcp__linear__get_issue"))).toBe(false);
		// Another ACP agent's read keeps its own title and gains only the icon.
		expect(activityToolStep(toolActivity(undefined, "read", {}, "ReadFile src/app.ts"))).toMatchObject({ done: "ReadFile src/app.ts", icon: "read" });
	});

	it("counts reads, searches and fetches as exploring", () => {
		expect(isExploratoryTool(toolActivity("Read", "read", {}))).toBe(true);
		expect(isExploratoryTool(toolActivity("WebSearch", "fetch", {}))).toBe(true);
		expect(isExploratoryTool(toolActivity("ToolSearch", "other", {}))).toBe(false);
		expect(isExploratoryTool(commandActivity({ summary: "cat a.ts", detail: { command: "cat a.ts" } }))).toBe(false);
	});
});

describe("isFileStepCommand", () => {
	it("names a command by its files only when every stage reads, searches, lists or writes", () => {
		for (const command of [
			"cat package.json",
			"cat -n src/lib/money.ts && echo ==== && cat -n supabase/migrations/0001_init.sql",
			"sed -n '1,140p' supabase/migrations/0001_init.sql",
			"head -60 README.md | wc -l",
			"grep -rn \"TODO\" src --exclude-dir=node_modules",
			"rg -n policy supabase",
			"find src -name '*.test.ts'",
			"ls -la src/components",
			"cd src && tree app",
			"tree -L 2 src",
			"cat > notes.md <<'EOF'\nhello\nEOF",
			"echo hi > notes.md",
			"sed -i 's/a/b/' a.ts",
			"/bin/zsh -lc 'cat a.ts'",
			"fd -e png assets",
		]) {
			expect(isFileStepCommand(command), command).toBe(true);
		}
	});

	it("shows anything else as the command", () => {
		for (const command of [
			"fd . -x rm -f",
			"fdfind -e log --exec-batch rm",
			"npm run typecheck",
			"node --version",
			"git status --short",
			"uname -a",
			"go test ./...",
			"cat a.ts && npm install",
			"grep TODO src | python3 -c 'print(1)'",
			"find src -type f | sort",
			"find . -name '*.log' -delete",
			// xargs runs a program of its own, which can delete or edit what was found.
			"find . -name '*.log' | xargs rm -f",
			"grep -rl foo . | xargs sed -i 's/a/b/'",
			"for f in a.ts b.ts; do cat -n \"$f\"; done",
			"cat $(git ls-files)",
			"echo hi",
			// A read or list naming no file or folder has nothing to name the row by.
			"ls -la",
			"ls",
			"tree -L 2",
			"cd src && ls",
			"curl -s https://example.com > page.html",
		]) {
			expect(isFileStepCommand(command), command).toBe(false);
		}
	});
});

describe("unwrapShellCommand", () => {
	it("drops a login-shell wrapper around one whole script", () => {
		expect(unwrapShellCommand("/bin/zsh -lc 'npm run typecheck'")).toBe("npm run typecheck");
		expect(unwrapShellCommand('bash -c "echo \\"hi\\""')).toBe('echo "hi"');
		expect(unwrapShellCommand("bash -lc 'echo '\\''x'\\'''")).toBe("echo 'x'");
	});

	it("joins continued lines in a double-quoted Bash script", () => {
		const script = "printf '%s' 'x\\\ny'";
		expect(unwrapShellCommand(`bash -c -- "${script}"`)).toBe("printf '%s' 'xy'");
	});

	it("keeps a wrapper it cannot read whole", () => {
		expect(unwrapShellCommand("bash -lc 'a' && b")).toBe("bash -lc 'a' && b");
		expect(unwrapShellCommand('bash -c -- "printf \\"ok\\"')).toBe('bash -c -- "printf \\"ok\\"');
		expect(unwrapShellCommand("npm test")).toBe("npm test");
	});
});

describe("ranCommand", () => {
	it("gives the command as it ran, unescaping the wrapper's quoting from the original", () => {
		// The backend drops the wrapper but keeps the quoting inside it in `command`.
		const script = "echo 'hi'";
		const quoted = script.replace(/'/g, "'\\''");
		expect(ranCommand({ command: quoted, rawCommand: `/bin/zsh -lc '${quoted}'` })).toBe(script);
		expect(ranCommand({ command: "npm test" })).toBe("npm test");
		expect(ranCommand({ command: "npm test", rawCommand: "npm test" })).toBe("npm test");
		expect(ranCommand({})).toBeUndefined();
	});

	it("unwraps a complete script after the shell option terminator", () => {
		expect(ranCommand({ command: '-- "printf ok"', rawCommand: 'bash -c -- "printf ok"' })).toBe("printf ok");
		expect(ranCommand({ command: "/bin/sh -lc -- 'printf ok'" })).toBe("printf ok");
	});

	it("uses the normalized command for an unquoted script", () => {
		expect(ranCommand({ command: "pwd", rawCommand: "/bin/zsh -lc pwd" })).toBe("pwd");
	});

	it("keeps the original invocation when -- is the script or the script has arguments", () => {
		for (const rawCommand of ['fish -c -- "printf ok"', 'bash -c -- "printf ok" "arg0"']) {
			const command = rawCommand.slice(rawCommand.indexOf("--"));
			expect(ranCommand({ command, rawCommand })).toBe(rawCommand);
		}
	});

	it("keeps the shell wrapper around a quoted script with positional arguments", () => {
		const command = `'printf "%s" "$1"' ignored hello`;
		const rawCommand = `bash -c ${command}`;
		expect(ranCommand({ command, rawCommand })).toBe(rawCommand);
	});
});
