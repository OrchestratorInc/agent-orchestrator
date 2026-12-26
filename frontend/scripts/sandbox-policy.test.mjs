// @vitest-environment node
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { allowsDownload, githubRepo } from "../acp-runtime/sandbox-policy.mjs";

const source = fileURLToPath(new URL("../acp-runtime", import.meta.url));
const modules = fileURLToPath(new URL("../resources/acp-runtime/node_modules", import.meta.url));

// CI has no macOS lane for this file: run it on a Mac after `npm run build:acp-runtime`.
it.skipIf(process.platform !== "darwin" || !existsSync(modules))("keeps localhost and system data out of the wall", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "wall-")));
	let reached = 0;
	const server = createServer((socket) => {
		reached++;
		socket.destroy();
	});
	try {
		const [state, worktree, runtime] = ["state", "worktree", "runtime"].map((name) => join(root, name));
		mkdirSync(state);
		mkdirSync(worktree);
		cpSync(source, runtime, { recursive: true });
		symlinkSync(modules, join(runtime, "node_modules"));
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address();
		const box = { state, worktree, origin: "", git: { common: worktree, borrowed: worktree, write: [], deny: [] } };
		const script = `
			echo ok > inside && cat inside
			(exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null && echo "connected"
			curl -s -m 5 --noproxy "" http://127.0.0.1:${port}/ >/dev/null
			for dir in "/Library/Application Support" /private/var/log; do ls "$dir" >/dev/null 2>&1 && echo "read $dir"; done
			exit 0`;
		const { stdout } = await promisify(execFile)(process.execPath, [join(runtime, "sandbox-launcher.mjs"), JSON.stringify(box), "/bin/bash", "-c", script], {
			env: { ...process.env, GH_TOKEN: "unused", ANTHROPIC_BASE_URL: "" },
		});
		expect(stdout).toBe("ok\n");
		expect(reached).toBe(0);
	} finally {
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);

it.each([
	["GET", "https://registry.npmjs.org/left-pad"],
	["HEAD", "http://proxy.golang.org/github.com/google/uuid/@v/list"],
	["GET", "http://sum.golang.org/latest"],
	["GET", "https://storage.googleapis.com/proxy-golang-org-prod/58b3-github.com:klauspost:compress-v1.18.0.zip?Expires=1"],
])("allows %s %s", (method, url) => {
	expect(allowsDownload(method, url)).toBe(true);
});

it.each([
	["PUT", "https://registry.npmjs.org/left-pad"],
	["POST", "https://storage.googleapis.com/proxy-golang-org-prod/a.zip"],
	["PUT", "https://storage.googleapis.com/proxy-golang-org-prod/a.zip"],
	["GET", "https://storage.googleapis.com/"],
	["GET", "https://storage.googleapis.com/other-bucket/a.zip"],
	["GET", "https://storage.googleapis.com/proxy-golang-org-prod-evil/a.zip"],
	["GET", "https://storage.googleapis.com/proxy-golang-org-prod/../other-bucket/a.zip"],
	["GET", "https://storage.googleapis.com/proxy-golang-org-prod/%2e%2e/other-bucket/a.zip"],
	["GET", "https://proxy-golang-org-prod.storage.googleapis.com/a.zip"],
	["GET", "https://example.com/proxy-golang-org-prod/a.zip"],
])("refuses %s %s", (method, url) => {
	expect(allowsDownload(method, url)).toBe(false);
});

it.each([
	["https://github.com/Owner/repo.git", "owner/repo"],
	["https://token@github.com/owner/repo", "owner/repo"],
	["git@github.com:owner/repo.git", "owner/repo"],
	["ssh://git@github.com/owner/repo.git", "owner/repo"],
	["ssh://git@github.com:22/owner/repo.git", "owner/repo"],
	["https://example.net/github.com/owner/repo", undefined],
	["https://github.com.example.net/owner/repo", undefined],
	["https://notgithub.com/owner/repo", undefined],
	["https://github.com@example.net/owner/repo", undefined],
	["git@example.net:github.com/owner/repo", undefined],
	["/tmp/github.com/owner/repo", undefined],
	["", undefined],
	[undefined, undefined],
])("reads the GitHub repository of %s", (origin, repo) => {
	expect(githubRepo(origin)).toBe(repo);
});
