import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { allowsDownload, DOWNLOAD_HOSTS } from "./sandbox-policy.mjs";

const run = promisify(execFile);
const PLACEHOLDER = "added-outside-the-sandbox";
const SMART_HTTP = /^\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/(?:info\/refs|git-upload-pack|git-receive-pack)$/i;
const LOCALHOST_RULE = '(allow network-outbound (remote ip "localhost:*"))';
const KEPT_ENV = /^(PATH|USER|LOGNAME|SHELL|LANG|LC_.*|TERM|TZ|COLORTERM|NVM_DIR|VOLTA_HOME|FNM_DIR|PYENV_ROOT|RBENV_ROOT|RUSTUP_HOME|JAVA_HOME|GOROOT|ANTHROPIC_(BASE_URL|MODEL|DEFAULT_.*|SMALL_FAST_MODEL)|CLAUDE_CODE_(EXECUTABLE|EFFORT_LEVEL|AUTO_COMPACT_WINDOW|MAX_.*))$/;

const [boxJSON, command, ...args] = process.argv.slice(2);
const box = JSON.parse(boxJSON);
const home = userInfo().homedir;
const env = { ...process.env };
const model = new URL(env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").hostname;
const repo = (() => {
	try {
		const origin = execFileSync("git", ["config", "--file", join(box.git.common, "config"), "--get", "remote.origin.url"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
		return /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(origin)?.[1].toLowerCase();
	} catch {
		return undefined;
	}
})();

function savedClaudeLogin() {
	const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR;
	const service = "Claude Code-credentials" + (dir ? "-" + createHash("sha256").update(dir.normalize("NFC")).digest("hex").slice(0, 8) : "");
	let raw;
	try {
		raw = execFileSync("/usr/bin/security", ["find-generic-password", "-s", service, "-w"], { stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		const file = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), ".credentials.json");
		if (!existsSync(file)) return undefined;
		raw = readFileSync(file);
	}
	return JSON.parse(raw).claudeAiOauth;
}

async function renewClaudeLogin() {
	await run(env.CLAUDE_CODE_EXECUTABLE || "claude", ["-p", "Reply with OK.", "--model", "haiku", "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"], { cwd: tmpdir(), env, timeout: 60_000 });
}

let cached = { until: 0 };
async function claudeHeaders() {
	if (env.ANTHROPIC_API_KEY) return [["x-api-key", env.ANTHROPIC_API_KEY]];
	const token = env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN;
	if (token) return [["authorization", `Bearer ${token}`]];
	if (Date.now() > cached.until) {
		cached = { until: Date.now() + 60_000, login: (async () => {
			let login = savedClaudeLogin();
			if (login?.refreshToken && login.expiresAt < Date.now() + 300_000) {
				await renewClaudeLogin();
				login = savedClaudeLogin();
			}
			if (!login?.accessToken) throw new Error("Claude is not signed in on this computer");
			return [["authorization", `Bearer ${login.accessToken}`]];
		})() };
		cached.login.catch(() => (cached.until = 0));
	}
	return cached.login;
}

const githubToken = await (async () => {
	if (env.GH_TOKEN || env.GITHUB_TOKEN) return env.GH_TOKEN || env.GITHUB_TOKEN;
	try {
		return (await run("gh", ["auth", "token", "--hostname", "github.com"], { env })).stdout.trim();
	} catch {}
	try {
		const ask = execFileSync("git", ["credential", "fill"], { cwd: tmpdir(), input: "protocol=https\nhost=github.com\n\n", env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" }, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
		return /^password=(.*)$/m.exec(ask)?.[1];
	} catch {}
	return undefined;
})();

async function filterRequest(request) {
	const { hostname, pathname } = new URL(request.url);
	const drop = ["authorization", "x-api-key"];
	if (hostname === model) return { action: "allow", removeHeaders: drop, setHeaders: await claudeHeaders() };
	if (hostname === "github.com" && repo && SMART_HTTP.exec(pathname)?.[1].toLowerCase() === repo) {
		const setHeaders = githubToken ? [["authorization", "Basic " + Buffer.from(`x-access-token:${githubToken}`).toString("base64")]] : [];
		return { action: "allow", removeHeaders: drop, setHeaders };
	}
	if (allowsDownload(request.method, request.url)) return { action: "allow", removeHeaders: drop };
	return { action: "deny", reason: "This sandbox reaches only Claude, git for its own GitHub repository, and package registries." };
}

const config = join(box.state, "config");
const inner = join(box.state, "home");
for (const dir of [config, inner]) mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const dir of ["tmp", ".claude"]) mkdirSync(join(inner, dir), { recursive: true });

const readGit = (key) => {
	try {
		return execFileSync("git", ["config", "--global", "--get", key], { cwd: tmpdir(), env, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
	} catch {
		return "";
	}
};
const gitconfig = join(config, "gitconfig");
writeFileSync(gitconfig, "");
const setGit = (...pair) => execFileSync("git", ["config", "--file", gitconfig, "--add", ...pair], { cwd: tmpdir() });
for (const key of ["user.name", "user.email", "core.autocrlf", "init.defaultBranch"]) if (readGit(key)) setGit(key, readGit(key));
setGit("credential.helper", "");
setGit("credential.helper", `!f() { echo username=x; echo password=${PLACEHOLDER}; }; f`);
for (const ssh of ["git@github.com:", "ssh://git@github.com/"]) setGit("url.https://github.com/.insteadOf", ssh);

const xcrun = (...query) => {
	try {
		return execFileSync("/usr/bin/xcrun", query, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
	} catch {
		return "";
	}
};
const developerDirs = ["git", "clang"].map((tool) => dirname(xcrun("--find", tool))).filter((dir) => dir !== ".");
const toolDirs = [".local/bin", ".local/share/claude", ".nvm", ".volta", ".fnm", ".pyenv", ".rbenv", ".rustup", ".cargo/bin", ".bun/bin", "sdk", ".local/share/mise", ".asdf"].map((d) => join(home, d)).filter(existsSync);
await SandboxManager.initialize({
	network: {
		allowedDomains: [model, "github.com", ...DOWNLOAD_HOSTS],
		deniedDomains: [],
		allowLocalBinding: true,
		allowMachLookup: ["com.apple.FSEvents"],
		tlsTerminate: {},
		filterRequest,
		refuseOpaqueTunnels: true,
		requireHostMatch: true,
	},
	filesystem: {
		denyRead: ["/Users", "/Volumes", "/Library/Keychains", "/private/tmp", "/private/var/folders", box.state],
		allowRead: [box.worktree, box.git.common, box.git.borrowed, config, inner, dirname(realpathSync(fileURLToPath(import.meta.url))), ...toolDirs],
		allowWrite: [box.worktree, inner, ...box.git.write],
		denyWrite: box.git.deny,
	},
});
let sandboxed = await SandboxManager.wrapWithSandbox('export TMPDIR="$HOME/tmp"; exec "$@"', "/bin/bash");
if (!sandboxed.includes(LOCALHOST_RULE)) throw new Error("the sandbox profile has no localhost rule to tighten");
sandboxed = sandboxed.replace(LOCALHOST_RULE, [LOCALHOST_RULE, "(deny process-info*)", "(allow process-info* (target same-sandbox))", ...box.denyPorts.map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`)].join("\n"));

const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => KEPT_ENV.test(name)));
Object.assign(childEnv, {
	HOME: inner,
	AO_WORKTREE_PATH: box.worktree,
	CLAUDE_CODE_TMPDIR: join(inner, "tmp"),
	PATH: env.PATH.split(":").flatMap((dir) => (dir === "/usr/bin" ? [...developerDirs, dir] : [dir])).join(":"),
	SDKROOT: xcrun("--show-sdk-path"),
	GIT_CONFIG_GLOBAL: gitconfig,
	GOPROXY: "http://proxy.golang.org",
	GOSUMDB: "sum.golang.org http://sum.golang.org",
	[env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"]: PLACEHOLDER,
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	DISABLE_AUTOUPDATER: "1",
	ENABLE_CLAUDEAI_MCP_SERVERS: "false",
});
const child = spawn("/bin/bash", ["-c", sandboxed + ` sandbox "$@"`, "sandbox", command, ...args], { cwd: box.worktree, env: childEnv, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("exit", async (code, signal) => {
	await SandboxManager.reset().catch(() => {});
	process.exit(signal ? 1 : code);
});
