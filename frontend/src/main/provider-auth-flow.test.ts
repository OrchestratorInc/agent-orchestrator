// @vitest-environment node
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AGY_OAUTH_CLIENT_ID,
	buildAgyAuthorizeUrl,
	findCodexAuthFile,
	firstExecutable,
	providerAuthFlow,
	resolveViaLoginShell,
} from "./provider-auth-flow";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

describe("Codex cloud login", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.mocked(spawn).mockReset();
	});

	it("does not launch a CLI if cancelled before binary discovery finishes", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-codex-cancel-"));
		try {
			await writeFile(path.join(dir, "codex"), "", { mode: 0o755 });
			vi.stubEnv("PATH", dir);
			const cancellation = new AbortController();
			const login = providerAuthFlow("codex").authenticate(dir, cancellation.signal);
			cancellation.abort();
			await expect(login).rejects.toThrow("cancelled");
			expect(spawn).not.toHaveBeenCalled();
			expect(await readdir(dir)).toEqual(["codex"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("ignores a cancelled child's late exit and accepts only the new login's file", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-codex-retry-"));
		try {
			await writeFile(path.join(dir, "codex"), "", { mode: 0o755 });
			vi.stubEnv("PATH", dir);
			const start = async () => {
				const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
				const ready = new Promise<string>((resolve) => {
					vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
						resolve(options!.env!.CODEX_HOME!);
						return child as unknown as ChildProcess;
					});
				});
				const cancellation = new AbortController();
				const login = providerAuthFlow("codex").authenticate(dir, cancellation.signal);
				return { child, cancellation, login, home: await ready };
			};
			const first = await start();
			first.cancellation.abort();
			await expect(first.login).rejects.toThrow("cancelled");
			expect(first.child.kill).toHaveBeenCalledTimes(1);
			const retry = await start();
			expect(retry.home).not.toBe(first.home);
			first.child.emit("exit", 1);
			const secret = JSON.stringify({ tokens: { access_token: "mock" } });
			await writeFile(path.join(retry.home, "auth.json"), secret);
			retry.child.emit("exit", 0);
			await expect(retry.login).resolves.toEqual({ provider: "codex", credentialType: "auth_json", secret });
			expect(await readdir(dir)).toEqual(["codex"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

// firstExecutable is the core of the GUI-launched-app PATH fix: it must locate an
// agent CLI in an install directory that a Finder-launched app's minimal inherited
// PATH would never include, and must ignore a same-named non-executable file.
describe("firstExecutable", () => {
	const dirs: string[] = [];

	afterEach(async () => {
		await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
		dirs.length = 0;
	});

	async function tempDir(): Promise<string> {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-binresolve-"));
		dirs.push(dir);
		return dir;
	}

	it("finds an executable binary in a searched directory", async () => {
		const dir = await tempDir();
		const bin = path.join(dir, "claude");
		await writeFile(bin, "#!/bin/sh\n");
		await chmod(bin, 0o755);
		expect(await firstExecutable("claude", [dir])).toBe(bin);
	});

	it("returns null when no directory contains the binary", async () => {
		const dir = await tempDir();
		expect(await firstExecutable("claude", [dir, "/nonexistent-ao-dir"])).toBeNull();
	});

	it("skips a same-named file that is not executable", async () => {
		const dir = await tempDir();
		const notExec = path.join(dir, "claude");
		await writeFile(notExec, "not a program");
		await chmod(notExec, 0o644);
		expect(await firstExecutable("claude", [dir])).toBeNull();
	});

	it("returns the first match and tolerates empty/duplicate dirs", async () => {
		const first = await tempDir();
		const second = await tempDir();
		for (const dir of [first, second]) {
			const bin = path.join(dir, "codex");
			await writeFile(bin, "#!/bin/sh\n");
			await chmod(bin, 0o755);
		}
		expect(await firstExecutable("codex", ["", first, first, second])).toBe(path.join(first, "codex"));
	});
});

describe("buildAgyAuthorizeUrl", () => {
	it("emits the loopback PKCE authorize URL agy's Google client expects", () => {
		const url = new URL(buildAgyAuthorizeUrl("http://127.0.0.1:54321/oauth-callback", "CHALLENGE_abc", "STATE_xyz"));
		expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(url.searchParams.get("client_id")).toBe(AGY_OAUTH_CLIENT_ID);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:54321/oauth-callback");
		expect(url.searchParams.get("scope")?.split(" ")).toEqual(expect.arrayContaining([
			"https://www.googleapis.com/auth/cloud-platform",
			"https://www.googleapis.com/auth/userinfo.email",
			"https://www.googleapis.com/auth/aicode",
			"openid",
		]));
		expect(url.searchParams.get("code_challenge")).toBe("CHALLENGE_abc");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("access_type")).toBe("offline");
		expect(url.searchParams.get("prompt")).toBe("consent");
		expect(url.searchParams.get("state")).toBe("STATE_xyz");
	});
});

describe("findCodexAuthFile", () => {
	const dirs: string[] = [];
	afterEach(async () => {
		await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
		dirs.length = 0;
	});
	async function tempDir(): Promise<string> {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-codexauth-"));
		dirs.push(dir);
		return dir;
	}

	it("finds auth.json directly under CODEX_HOME", async () => {
		const home = await tempDir();
		const auth = path.join(home, "auth.json");
		await writeFile(auth, "{}");
		expect(await findCodexAuthFile(home)).toBe(auth);
	});

	it("finds a nested auth.json one level down", async () => {
		const home = await tempDir();
		await mkdir(path.join(home, "store"), { recursive: true });
		const auth = path.join(home, "store", "auth.json");
		await writeFile(auth, "{}");
		expect(await findCodexAuthFile(home)).toBe(auth);
	});

	it("returns null when no auth.json exists", async () => {
		const home = await tempDir();
		expect(await findCodexAuthFile(home)).toBeNull();
	});
});

describe.skipIf(process.platform === "win32")("resolveViaLoginShell", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function shellDouble() {
		const stdout = new EventEmitter();
		const child = Object.assign(new EventEmitter(), { pid: 4242, stdout, kill: vi.fn() }) as unknown as ChildProcess;
		return { child, stdout, spawnProcess: vi.fn(() => child), killProcess: vi.fn() };
	}

	it("runs the interactive shell detached and kills its process group on timeout", async () => {
		vi.useFakeTimers();
		const { stdout, spawnProcess, killProcess } = shellDouble();
		const result = resolveViaLoginShell("codex", { spawnProcess, killProcess, platform: "linux" });
		expect(spawnProcess).toHaveBeenCalledWith(
			expect.any(String),
			["-lic", "command -v codex 2>/dev/null"],
			expect.objectContaining({ detached: true }),
		);
		stdout.emit("data", Buffer.from("/home/me/.nvm/bin/codex\n"));
		vi.advanceTimersByTime(4000);

		await expect(result).resolves.toBeNull();
		expect(killProcess).toHaveBeenCalledWith(-4242, "SIGKILL");
	});

	it.each([0, 1])("returns the absolute path printed after profile output (exit %i)", async (exitCode) => {
		const { child, stdout, spawnProcess } = shellDouble();
		const result = resolveViaLoginShell("codex", { spawnProcess, platform: "linux" });
		stdout.emit("data", Buffer.from("Welcome back\n/home/me/.nvm/bin/codex\n"));
		child.emit("exit", exitCode, null);

		await expect(result).resolves.toBe("/home/me/.nvm/bin/codex");
	});
});
