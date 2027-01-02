import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	AgentBrowserRuntime,
	AGENT_BROWSER_UNIX_SOCKET_PATH_MAX_BYTES,
	BROWSER_RUNTIME_RECLAIM_GRACE_MS,
	agentBrowserSocketPath,
	lentRawArgs,
	nativeArgumentsForAction,
	parseAgentBrowserJSON,
	scavengeBrowserRuntime,
	scavengeBrowserSocketAliases,
	validateAgentBrowserArguments,
} from "./agent-browser-runtime";

const shortTempDir = process.platform === "win32" ? os.tmpdir() : "/tmp";

describe("agent-browser command policy", () => {
	it("allows the focused semantic workflow", () => {
		expect(() => validateAgentBrowserArguments(["snapshot", "-i", "--json"])).not.toThrow();
		expect(() => validateAgentBrowserArguments(["find", "role", "button", "click", "--name", "Save"])).not.toThrow();
		expect(() => validateAgentBrowserArguments(["wait", "--text", "Saved"])).not.toThrow();
		expect(() => validateAgentBrowserArguments(["open", "http://localhost:5173"])).not.toThrow();
	});

	it("blocks browser ownership, persistence, arbitrary evaluation, and unsafe navigation", () => {
		for (const args of [
			["connect", "9222"],
			["eval", "document.cookie"],
			["snapshot", "--cdp", "9222"],
			["snapshot", "--profile", "Default"],
			["get", "cdp-url"],
			["get", "--json", "cdp-url"],
			["get", "--annotate", "CDP-URL"],
			["get", "--timeout", "5000", "cdp-url", "--json"],
			["open", "file:///tmp/secret"],
			["network", "route", "*", "--abort"],
		]) {
			expect(() => validateAgentBrowserArguments(args)).toThrow();
		}
	});

	it("blocks session and connection flags an agent's text could carry anywhere in argv", () => {
		for (const args of [
			["fill", "@e3", "--relaunch"],
			["click", "@e1", "--no-auto-connect"],
			["snapshot", "--cdp-headers={\"Authorization\":\"x\"}"],
			["type", "@e3", "--capture=flow"],
		]) {
			expect(() => validateAgentBrowserArguments(args)).toThrow("agent-browser flag is managed by Orchestrator");
		}
	});
});

describe("AO action translation", () => {
	it("maps the public snapshot and ref contract to native arguments", () => {
		expect(nativeArgumentsForAction("snapshot", { interactive: true })).toEqual([
			"snapshot",
			"--interactive",
			"--compact",
		]);
		expect(nativeArgumentsForAction("snapshot", { delta: true })).toEqual(["snapshot", "--compact", "--delta"]);
		expect(nativeArgumentsForAction("snapshot", { interactive: true, delta: true, full: true })).toEqual([
			"snapshot",
			"--interactive",
			"--compact",
			"--delta",
			"--full",
		]);
		expect(nativeArgumentsForAction("snapshot", { full: true })).toEqual(["snapshot", "--compact"]);
		expect(nativeArgumentsForAction("click", { ref: "e2" })).toEqual(["click", "@e2"]);
		expect(nativeArgumentsForAction("click", { ref: "e2", human: true })).toEqual(["click", "@e2", "--human"]);
		expect(nativeArgumentsForAction("dblclick", { ref: "e2", human: true })).toEqual(["dblclick", "@e2"]);
		expect(nativeArgumentsForAction("drag", { ref: "e2", targetRef: "@e5", human: true })).toEqual([
			"drag",
			"@e2",
			"@e5",
			"--human",
		]);
		expect(nativeArgumentsForAction("drag", { ref: "e2", targetRef: "@e5" })).toEqual([
			"drag",
			"@e2",
			"@e5",
		]);
	});

	it("rejects scoped snapshot requests (selector/ref) on the legacy agent-browser runtime", () => {
		for (const args of [
			{ selector: "main" },
			{ ref: "e2" },
			{ selector: "#panel", delta: true },
			{ ref: "@e2", delta: true, full: true },
		]) {
			expect(() => nativeArgumentsForAction("snapshot", args)).toThrowError(
				expect.objectContaining({ code: "BROWSER_SNAPSHOT_SCOPE_UNSUPPORTED" }),
			);
		}
	});

	it("maps waits, tabs, frames, and dialogs without accepting arbitrary evaluation", () => {
		expect(nativeArgumentsForAction("wait", { textGone: "Saving...", timeoutMs: 2_500 })).toEqual([
			"wait",
			"text=Saving...",
			"--state",
			"hidden",
			"--timeout",
			"2500",
		]);
		expect(nativeArgumentsForAction("tab-select", { tabId: "t2" })).toEqual(["tab", "t2"]);
		// agent-browser's `get text` needs a selector; page text reads <body>.
		expect(nativeArgumentsForAction("get", { property: "text" })).toEqual(["get", "text", "body"]);
		expect(nativeArgumentsForAction("get", { property: "text", ref: "e4" })).toEqual(["get", "text", "@e4"]);
		const stableWait = nativeArgumentsForAction("wait", { stableMs: 750, timeoutMs: 2_500 });
		expect(stableWait.slice(0, 2)).toEqual(["wait", "--fn"]);
		expect(stableWait[2]).toContain("750");
		expect(stableWait.slice(-2)).toEqual(["--timeout", "2500"]);
		expect(nativeArgumentsForAction("frame", { target: "e7" })).toEqual(["frame", "@e7"]);
		expect(nativeArgumentsForAction("dialog", { operation: "accept", text: "yes" })).toEqual([
			"dialog",
			"accept",
			"yes",
		]);
		expect(() => nativeArgumentsForAction("eval", { expression: "document.cookie" })).toThrow();
	});
});

describe("agent-browser runtime lifecycle", () => {
	const provider = {
		listTargets: () => [],
		createTarget: async () => {
			throw new Error("unexpected target creation");
		},
		activateTarget: () => undefined,
		closeTarget: () => undefined,
	};

	async function fixture(overrides: {
		start?: () => Promise<string>;
		close?: () => Promise<void>;
		platform?: NodeJS.Platform;
		processRunner?: (...args: unknown[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
		socketDir?: string;
	} = {}) {
		const dataDir = await mkdtemp(path.join(shortTempDir, "ao-browser-runtime-test-"));
		const bridge = {
			start: vi.fn(overrides.start ?? (async () => "ws://127.0.0.1:1/fixture-endpoint")),
			close: vi.fn(overrides.close ?? (async () => undefined)),
			reconcileTargets: vi.fn(),
			beginCommand: vi.fn(async () => undefined),
			endCommand: vi.fn(async () => undefined),
		};
		const processRunner = vi.fn(
			overrides.processRunner ?? (async () => ({ stdout: "", stderr: "", exitCode: 0 })),
		);
		const runtime = new AgentBrowserRuntime({
			binaryPath: process.execPath,
			dataDir,
			...(overrides.socketDir ? { socketDir: overrides.socketDir } : {}),
			...(overrides.platform ? { platform: overrides.platform } : {}),
			bridgeFactory: () => bridge,
			processRunner: processRunner as never,
			processAlive: () => false,
		});
		return { dataDir, bridge, processRunner, runtime };
	}

	async function cleanup(dataDir: string): Promise<void> {
		await rm(dataDir, { recursive: true, force: true });
	}

	it("resolves AO tab identity separately from native tab numbering and verifies the selected target", async () => {
		const { dataDir, runtime, processRunner } = await fixture({
			processRunner: async (_binary, rawArgs) => {
				const args = rawArgs as string[];
				const data = args[1] === "list"
					? { tabs: [{ tabId: "t2", targetId: "t3" }] }
					: { tabId: "t2", targetId: "t4" };
				return { stdout: JSON.stringify({ success: true, data }), stderr: "", exitCode: 0 };
			},
		});
		try {
			await expect(runtime.runAction("session-1", "tab-select", { tabId: "t3" }, provider)).rejects.toMatchObject({
				code: "AGENT_BROWSER_COMMAND_FAILED",
				message: "Browser automation did not target Orchestrator tab t3",
			});
			expect(processRunner.mock.calls.some(([, args]) => JSON.stringify(args) === JSON.stringify(["tab", "t2", "--json"]))).toBe(true);
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it.each([
		undefined,
		[],
		[{ tabId: "t2", targetId: "t4" }],
		[{ tabId: "--help", targetId: "t3" }],
		[{ tabId: "t2", targetId: "t3" }, { tabId: "t3", targetId: "t3" }],
	])("rejects unavailable or malformed native tab mappings before dispatch: %j", async (tabs) => {
		const { dataDir, runtime, processRunner } = await fixture({
			processRunner: async () => ({ stdout: JSON.stringify({ success: true, data: { tabs } }), stderr: "", exitCode: 0 }),
		});
		try {
			await expect(runtime.runAction("session-1", "tab-select", { tabId: "t3" }, provider)).rejects.toMatchObject({
				code: "AGENT_BROWSER_COMMAND_FAILED",
			});
			expect(processRunner.mock.calls.some(([, args]) => (args as string[])[0] === "tab" && (args as string[])[1] !== "list")).toBe(false);
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	// agent-browser exits 1 for a failed --json command, envelope on stdout.
	it.each([
		{
			action: "click",
			args: { ref: "e2" },
			stdout: JSON.stringify({
				success: false,
				data: null,
				error: "Ref @e2 is from a document that is no longer loaded (the page navigated or the frame was removed). Take a new snapshot and use a fresh ref.",
			}),
			stderr: "",
			expected: {
				code: "STALE_REFERENCE",
				message: "Ref @e2 is from a document that is no longer loaded (the page navigated or the frame was removed). Take a new snapshot and use a fresh ref.",
			},
		},
		{
			action: "wait",
			args: { text: "Saved", timeoutMs: 200 },
			stdout: JSON.stringify({ success: false, data: null, error: "Wait timed out after 200ms" }),
			stderr: "",
			expected: { code: "AGENT_BROWSER_WAIT_TIMEOUT", message: "Wait timed out after 200ms" },
		},
		{
			action: "click",
			args: { ref: "e2" },
			stdout: JSON.stringify({ success: false, data: null, error: "Element is disabled" }),
			stderr: "",
			expected: { code: "AGENT_BROWSER_COMMAND_FAILED", message: "Element is disabled" },
		},
		{
			action: "click",
			args: { ref: "e2" },
			stdout: "",
			stderr: "daemon exited unexpectedly",
			expected: { code: "AGENT_BROWSER_COMMAND_FAILED", message: "daemon exited unexpectedly" },
		},
	])("classifies a nonzero $action exit as $expected.code", async ({ action, args, stdout, stderr, expected }) => {
		const { dataDir, runtime } = await fixture({
			processRunner: async (_binary, rawArgs) =>
				(rawArgs as string[])[0] === "stream"
					? { stdout: "", stderr: "", exitCode: 0 }
					: { stdout, stderr, exitCode: 1 },
		});
		try {
			await expect(runtime.runAction("session-1", action, args, provider)).rejects.toMatchObject(expected);
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("brackets every native command so the bridge can hide Runtime between commands", async () => {
		const { dataDir, runtime, bridge } = await fixture({
			processRunner: async (...args: unknown[]) =>
				(args[1] as string[])[0] === "snapshot"
					? { stdout: "", stderr: "boom", exitCode: 1 }
					: { stdout: "", stderr: "", exitCode: 0 },
		});
		try {
			await runtime.run("session-1", ["get", "url"], provider);
			expect(bridge.beginCommand).toHaveBeenCalledOnce();
			expect(bridge.endCommand).toHaveBeenCalledOnce();
			await expect(runtime.run("session-1", ["snapshot"], provider)).rejects.toMatchObject({
				code: "AGENT_BROWSER_COMMAND_FAILED",
			});
			expect(bridge.beginCommand).toHaveBeenCalledTimes(2);
			expect(bridge.endCommand).toHaveBeenCalledTimes(2);
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("closes only the requested AO target without using native numeric IDs", async () => {
		const { dataDir, runtime, bridge, processRunner } = await fixture();
		const closeTarget = vi.fn();
		const closeProvider = {
			...provider,
			listTargets: () => ["t1", "t3", "t4"].map((id) => ({ id, url: "about:blank", title: id, debugger: {} as never })),
			closeTarget,
		};
		try {
			await runtime.run("session-1", ["snapshot"], closeProvider);
			processRunner.mockClear();
			bridge.reconcileTargets.mockClear();
			expect(await runtime.runAction("session-1", "tab-close", { tabId: "t3" }, closeProvider)).toMatchObject({
				tabId: "t3", targetId: "t3", closed: true,
			});
			expect(closeTarget).toHaveBeenCalledOnce();
			expect(closeTarget).toHaveBeenCalledWith("t3");
			expect(bridge.reconcileTargets).toHaveBeenCalledOnce();
			expect(processRunner).not.toHaveBeenCalled();
			await expect(runtime.runAction("session-1", "tab-close", { tabId: "t2" }, closeProvider)).rejects.toMatchObject({
				code: "AGENT_BROWSER_COMMAND_FAILED",
			});
			await expect(runtime.runAction("session-1", "tab-close", { tabId: "t4" }, closeProvider, AbortSignal.abort())).rejects.toMatchObject({
				code: "AGENT_BROWSER_CANCELLED",
			});
			expect(closeTarget).toHaveBeenCalledTimes(1);
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("serializes concurrent initialization and removes the owned run root", async () => {
		const { dataDir, bridge, runtime } = await fixture();
		try {
			await Promise.all([
				runtime.run("session-1", ["snapshot"], provider),
				runtime.run("session-1", ["snapshot"], provider),
			]);
			expect(bridge.start).toHaveBeenCalledTimes(1);

			await runtime.dispose();
			expect(await readdir(dataDir)).toEqual([]);
		} finally {
			await cleanup(dataDir);
		}
	});

	it("uses a private explicit socket directory and a bounded namespace", async () => {
		const { dataDir, processRunner, runtime } = await fixture();
		try {
			await runtime.run("session-1", ["snapshot"], provider);
			const environment = (processRunner.mock.calls[0] as unknown[])[2] as NodeJS.ProcessEnv;
			const namespace = environment.AGENT_BROWSER_NAMESPACE!;
			const socketDir = environment.AGENT_BROWSER_SOCKET_DIR!;
			if (process.platform === "win32") {
				expect(socketDir).toContain(path.join(dataDir, "r-"));
				expect(socketDir).toMatch(/[\\/]s$/);
			} else {
				expect(socketDir).toMatch(/^\/tmp\/ao-br-/);
			}
			expect(namespace).toMatch(/^ao-[0-9a-f]{4}-[0-9a-f]{12}$/);
			const socketPath = agentBrowserSocketPath(socketDir, namespace);
			expect(Buffer.byteLength(socketPath, "utf8")).toBeLessThanOrEqual(
				process.platform === "win32" ? Number.MAX_SAFE_INTEGER : AGENT_BROWSER_UNIX_SOCKET_PATH_MAX_BYTES,
			);
			if (process.platform !== "win32") {
				expect((await stat(socketDir)).mode & 0o777).toBe(0o700);
			}
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("passes only the native runtime allowlist and AO-scoped variables", async () => {
		vi.stubEnv("AWS_SECRET_ACCESS_KEY", "should-not-cross-process");
		vi.stubEnv("HTTP_PROXY", "http://user:secret@example.test:8080");
		const { dataDir, processRunner, runtime } = await fixture();
		try {
			await runtime.run("session-1", ["snapshot"], provider);
			const environment = (processRunner.mock.calls[0] as unknown[])[2] as NodeJS.ProcessEnv;
			expect(environment.AWS_SECRET_ACCESS_KEY).toBeUndefined();
			expect(environment.HTTP_PROXY).toBeUndefined();
			expect(environment.AGENT_BROWSER_CDP).toBe("ws://127.0.0.1:1/fixture-endpoint");
			expect(environment.AGENT_BROWSER_NO_VERSION_CHECK).toBe("1");
			expect(environment.HOME).toContain(path.join(dataDir, "r-"));
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
			vi.unstubAllEnvs();
		}
	});

	it("passes --annotate through screenshot and returns the native annotations", async () => {
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		);
		const annotations = [{ number: 1, ref: "e1", role: "button", name: "Save", box: { x: 1, y: 2, width: 3, height: 4 } }];
		const commands: string[][] = [];
		let unreadableAnnotations = false;
		let failAnnotations = false;
		const { dataDir, runtime } = await fixture({
			processRunner: async (...args) => {
				const command = args[1] as string[];
				commands.push(command);
				if (command[0] !== "screenshot") return { stdout: "", stderr: "", exitCode: 0 };
				if (failAnnotations) {
					return {
						stdout: JSON.stringify({ success: false, error: "annotation overlay injection failed" }),
						stderr: "",
						exitCode: 0,
					};
				}
				await writeFile(command[1], png);
				if (unreadableAnnotations) return { stdout: "not json", stderr: "", exitCode: 0 };
				return {
					stdout: JSON.stringify({
						success: true,
						_boundary: { nonce: "n1", origin: "http://localhost:3000/" },
						data: { path: command[1], annotations },
					}),
					stderr: "",
					exitCode: 0,
				};
			},
		});
		try {
			const plain = await runtime.screenshot("session-1", provider);
			expect(commands.at(-1)).not.toContain("--annotate");
			expect(plain.annotations).toBeUndefined();

			const annotated = await runtime.screenshot("session-1", provider, undefined, { annotate: true });
			expect(commands.at(-1)).toContain("--annotate");
			expect(annotated).toMatchObject({
				width: 1,
				height: 1,
				annotations,
				_boundary: { nonce: "n1", origin: "http://localhost:3000/" },
			});

			failAnnotations = true;
			await expect(runtime.screenshot("session-1", provider, undefined, { annotate: true })).rejects.toThrow(
				"annotation overlay injection failed",
			);
			failAnnotations = false;

			unreadableAnnotations = true;
			const unreadable = await runtime.screenshot("session-1", provider, undefined, { annotate: true });
			expect(unreadable).toMatchObject({ width: 1, height: 1, annotationsUnavailable: true });
			expect(unreadable.annotations).toBeUndefined();
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("re-disables streaming before every command across native daemon replacement", async () => {
		let streamingEnabled = true;
		const calls: string[][] = [];
		const { dataDir, runtime } = await fixture({
			processRunner: async (...args) => {
				const command = args[1] as string[];
				calls.push(command);
				if (command[0] === "stream" && command[1] === "disable") {
					streamingEnabled = false;
					return { stdout: "", stderr: "", exitCode: 0 };
				}
				if (command[0] === "close") return { stdout: "", stderr: "", exitCode: 0 };
				if (streamingEnabled) return { stdout: "", stderr: "streaming remained enabled", exitCode: 1 };
				// Simulate the native daemon expiring after this command. Its next
				// generation starts with the input-capable stream enabled again.
				streamingEnabled = true;
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		});
		try {
			await runtime.run("session-1", ["snapshot"], provider);
			await runtime.run("session-1", ["get", "url"], provider);
			expect(calls).toEqual([
				["stream", "disable"],
				["snapshot"],
				["stream", "disable"],
				["get", "url"],
			]);
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("bounds screenshot capture below the default command timeout", async () => {
		const timeouts: unknown[] = [];
		const { dataDir, runtime } = await fixture({
			processRunner: async (...args) => {
				const command = args[1] as string[];
				if (command[0] === "screenshot") {
					timeouts.push(args[4]);
					await writeFile(
						command[1],
						Buffer.from(
							"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
							"base64",
						),
					);
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		});
		try {
			const screenshot = await runtime.screenshot("session-1", provider);
			expect(screenshot).toMatchObject({ width: 1, height: 1 });
			expect(timeouts).toEqual([30_000]);
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("runs a lent screenshot into a private directory and returns the file by the agent's path", async () => {
		const target = path.join(shortTempDir, `ao-lent-${process.pid}-${Date.now()}.png`);
		let written = "";
		const { dataDir, runtime } = await fixture({
			processRunner: async (...args) => {
				const command = args[1] as string[];
				if (command[0] === "screenshot") {
					written = command[1];
					await writeFile(written, "png-bytes");
					return { stdout: `Screenshot saved to ${written}`, stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		});
		try {
			const result = await runtime.runRaw("session-1", ["screenshot", target], provider);
			expect(written).not.toBe(target);
			await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
			await expect(stat(written)).rejects.toMatchObject({ code: "ENOENT" });
			expect(result).toEqual({ output: `Screenshot saved to ${target}`, files: { [target]: Buffer.from("png-bytes").toString("base64") } });
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("keeps the session's private endpoint out of what a command returns", async () => {
		const endpoint = "ws://127.0.0.1:1/fixture-token";
		let streamFails = false;
		const { dataDir, runtime } = await fixture({
			start: async () => endpoint,
			processRunner: async (...args) => {
				const command = args[1] as string[];
				if (command[0] === "stream") return { stdout: "", stderr: streamFails ? `lost ${endpoint}` : "", exitCode: streamFails ? 1 : 0 };
				if (command[0] === "click") return { stdout: "", stderr: `cannot reach ${endpoint}`, exitCode: 1 };
				return {
					stdout: JSON.stringify({ success: true, data: { url: "http://example.test/", lifecycle: { requested: endpoint } } }),
					stderr: `connected to ${endpoint}`,
					exitCode: 0,
				};
			},
		});
		try {
			const result = await runtime.run("session-1", ["get", "url", "--json"], provider);
			expect(result.stdout).toContain("http://example.test/");
			expect(result.stdout + result.stderr).not.toContain("fixture-token");
			expect((await runtime.runRaw("session-1", ["get", "url", "--json"], provider)).output).not.toContain("fixture-token");
			const failure = await runtime.run("session-1", ["click", "@e1"], provider).catch((error: Error) => error);
			expect(failure).toMatchObject({ code: "AGENT_BROWSER_COMMAND_FAILED" });
			expect((failure as Error).message).not.toContain("fixture-token");
			streamFails = true;
			const startFailure = await runtime.run("session-1", ["get", "url"], provider).catch((error: Error) => error);
			expect(startFailure).toMatchObject({ code: "AGENT_BROWSER_START_FAILED" });
			expect((startFailure as Error).message).not.toContain("fixture-token");
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("runs tab new when streaming is already disabled", async () => {
		const calls: string[][] = [];
		const { dataDir, runtime } = await fixture({
			processRunner: async (...args) => {
				const command = args[1] as string[];
				calls.push(command);
				if (command[0] === "stream" && command[1] === "disable") {
					return {
						stdout: "",
						stderr: "Streaming is not enabled for this session",
						exitCode: 1,
					};
				}
				return { stdout: '{"success":true}', stderr: "", exitCode: 0 };
			},
		});
		try {
			const result = await runtime.run("session-1", ["tab", "new", "https://theuselessweb.com", "--json"], provider);
			expect(result.exitCode).toBe(0);
			expect(calls).toEqual([
				["stream", "disable"],
				["tab", "new", "https://theuselessweb.com", "--json"],
			]);
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("does not hide genuine stream-disable failures", async () => {
		const { dataDir, runtime } = await fixture({
			processRunner: async () => ({ stdout: "", stderr: "daemon transport failed", exitCode: 1 }),
		});
		try {
			await expect(
				runtime.run("session-1", ["tab", "new", "https://theuselessweb.com", "--json"], provider),
			).rejects.toMatchObject({
				code: "AGENT_BROWSER_START_FAILED",
				message: "daemon transport failed",
			});
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
		}
	});

	it("rejects an oversized Unix socket path before starting the bridge", async () => {
		const socketBase = await mkdtemp(path.join(os.tmpdir(), "ao-browser-runtime-long-path-test-"));
		const socketDir = path.join(socketBase, "x".repeat(120));
		const { dataDir, runtime, bridge } = await fixture({ platform: "darwin", socketDir });
		try {
			await expect(runtime.run("session-1", ["snapshot"], provider)).rejects.toMatchObject({
				code: "AGENT_BROWSER_START_FAILED",
			});
			expect(bridge.start).not.toHaveBeenCalled();
		} finally {
			await runtime.dispose();
			await cleanup(dataDir);
			await cleanup(socketBase);
		}
	});

	it("makes dispose await a close already started by session destruction", async () => {
		let releaseClose!: () => void;
		const closeFinished = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		const { dataDir, processRunner, runtime } = await fixture({
			processRunner: async (...args) => {
				if (Array.isArray(args[1]) && args[1][0] === "close") await closeFinished;
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		});
		try {
			await runtime.run("session-1", ["snapshot"], provider);
			const closing = runtime.closeSession("session-1");
			await vi.waitFor(() => expect(processRunner).toHaveBeenCalledWith(
				process.execPath,
				["close"],
				expect.any(Object),
				undefined,
				10_000,
			));
			const disposing = runtime.dispose();
			let disposed = false;
			void disposing.then(() => {
				disposed = true;
			});
			await Promise.resolve();
			expect(disposed).toBe(false);
			releaseClose();
			await Promise.all([closing, disposing]);
			expect(await readdir(dataDir)).toEqual([]);
		} finally {
			releaseClose();
			await cleanup(dataDir);
		}
	});

	it("removes the session directory even when bridge close fails", async () => {
		const { dataDir, bridge, runtime } = await fixture({
			close: async () => {
				throw new Error("bridge already closed");
			},
		});
		try {
			await runtime.run("session-1", ["snapshot"], provider);
			await runtime.dispose();
			expect(bridge.close).toHaveBeenCalledTimes(1);
			expect(await readdir(dataDir)).toEqual([]);
		} finally {
			await cleanup(dataDir);
		}
	});

	it("recovers only confirmed-dead marked run roots", async () => {
		const dataDir = await mkdtemp(path.join(os.tmpdir(), "ao-browser-scavenge-test-"));
		try {
			const dead = path.join(dataDir, "run-101-aaaaaaaaaaaa");
			const shortDead = path.join(dataDir, "r-eeeeeeeeee");
			const alive = path.join(dataDir, "run-202-bbbbbbbbbbbb");
			const malformed = path.join(dataDir, "run-303-cccccccccccc");
			const empty = path.join(dataDir, "run-404-dddddddddddd");
			const legacy = path.join(dataDir, "ao-legacy-session");
			await Promise.all([mkdir(dead), mkdir(shortDead), mkdir(alive), mkdir(malformed), mkdir(empty), mkdir(legacy)]);
			const deadOwnerPath = path.join(dead, "owner.json");
			const shortDeadOwnerPath = path.join(shortDead, "owner.json");
			await writeFile(
				deadOwnerPath,
				JSON.stringify({ marker: "AO_BROWSER_RUNTIME_V1", pid: 101, startedAt: new Date().toISOString(), token: "a".repeat(32) }),
			);
			await writeFile(
				shortDeadOwnerPath,
				JSON.stringify({ marker: "AO_BROWSER_RUNTIME_V1", pid: 101, startedAt: new Date().toISOString(), token: "e".repeat(32) }),
			);
			const staleAt = new Date(Date.now() - BROWSER_RUNTIME_RECLAIM_GRACE_MS - 1_000);
			await Promise.all([utimes(deadOwnerPath, staleAt, staleAt), utimes(shortDeadOwnerPath, staleAt, staleAt)]);
			await writeFile(
				path.join(alive, "owner.json"),
				JSON.stringify({ marker: "AO_BROWSER_RUNTIME_V1", pid: 202, startedAt: new Date().toISOString(), token: "b".repeat(32) }),
			);
			await writeFile(path.join(malformed, "owner.json"), "not-json");
			await writeFile(path.join(legacy, "config.json"), "{}\n");

			await scavengeBrowserRuntime(dataDir, (pid) => pid === 202);

			expect((await readdir(dataDir)).sort()).toEqual([
				"ao-legacy-session",
				"run-202-bbbbbbbbbbbb",
				"run-303-cccccccccccc",
				"run-404-dddddddddddd",
			]);
			expect(await readFile(path.join(legacy, "config.json"), "utf8")).toBe("{}\n");
		} finally {
			await cleanup(dataDir);
		}
	});

	it.skipIf(process.platform === "win32")("removes only confirmed-dead socket aliases owned by this data root", async () => {
		const dataDir = await mkdtemp(path.join(shortTempDir, "ao-browser-alias-data-"));
		const aliasRoot = await mkdtemp(path.join(shortTempDir, "ao-browser-alias-root-"));
		const foreignRoot = await mkdtemp(path.join(shortTempDir, "ao-browser-alias-foreign-"));
		try {
			const deadTarget = path.join(dataDir, "r-aaaaaaaaaa", "s");
			const liveTarget = path.join(dataDir, "r-bbbbbbbbbb", "s");
			const foreignTarget = path.join(foreignRoot, "r-cccccccccc", "s");
			await Promise.all([
				mkdir(deadTarget, { recursive: true }),
				mkdir(liveTarget, { recursive: true }),
				mkdir(foreignTarget, { recursive: true }),
			]);
			await Promise.all([
				symlink(deadTarget, path.join(aliasRoot, "ao-br-101-aaaaaaaaaaaa"), "dir"),
				symlink(liveTarget, path.join(aliasRoot, "ao-br-202-bbbbbbbbbbbb"), "dir"),
				symlink(foreignTarget, path.join(aliasRoot, "ao-br-303-cccccccccccc"), "dir"),
				symlink(deadTarget, path.join(aliasRoot, "ao-br-not-owned"), "dir"),
			]);

			await scavengeBrowserSocketAliases(dataDir, (pid) => pid === 202, undefined, aliasRoot);

			expect((await readdir(aliasRoot)).sort()).toEqual([
				"ao-br-202-bbbbbbbbbbbb",
				"ao-br-303-cccccccccccc",
				"ao-br-not-owned",
			]);
		} finally {
			await Promise.all([
				rm(aliasRoot, { recursive: true, force: true }),
				rm(dataDir, { recursive: true, force: true }),
				rm(foreignRoot, { recursive: true, force: true }),
			]);
		}
	});
});

describe("agent-browser structured output", () => {
	it("preserves the native root content boundary metadata", () => {
		const result = parseAgentBrowserJSON(
			JSON.stringify({
				success: true,
				data: { snapshot: "page text", _boundary: { nonce: "page-spoof", origin: "page" } },
				_boundary: { nonce: "native-nonce", origin: "https://example.test/" },
			}),
		);
		expect(result).toMatchObject({
			snapshot: "page text",
			_boundary: { nonce: "native-nonce", origin: "https://example.test/" },
			untrustedExternalContent: true,
		});
	});

	it("does not treat a page-shaped boundary field as trusted metadata", () => {
		const result = parseAgentBrowserJSON(JSON.stringify({ success: true, data: { value: "page", _boundary: "spoof" } }));
		expect(result._boundary).toBeUndefined();
		expect(result.untrustedExternalContent).toBe(true);
	});

	it("keeps non-stale native command failures on the generic recovery code", () => {
		let thrown: unknown;
		try {
			parseAgentBrowserJSON(
				JSON.stringify({ success: false, error: { code: "TAB_NOT_FOUND", message: "Tab t2 not found" } }),
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: "AGENT_BROWSER_COMMAND_FAILED", message: "Tab t2 not found" });
	});

	it("preserves the stale-reference code used by act retry", () => {
		let thrown: unknown;
		try {
			parseAgentBrowserJSON(
				JSON.stringify({ success: false, error: { code: "STALE_REFERENCE", message: "Reference expired" } }),
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: "STALE_REFERENCE", message: "Reference expired" });
	});

	it("preserves the native wait-timeout distinction for postcondition observation", () => {
		let thrown: unknown;
		try {
			parseAgentBrowserJSON(JSON.stringify({ success: false, error: "Wait timed out after 2500ms" }));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: "AGENT_BROWSER_WAIT_TIMEOUT", message: "Wait timed out after 2500ms" });
	});

	it.each([
		"Unknown ref: e99",
		"Could not locate element with role=button name=Sign In",
		"Ref @e2 is from a document that is no longer loaded (the page navigated or the frame was removed). Take a new snapshot and use a fresh ref.",
		"Stale ref for role=button name=Go: the page changed since the snapshot. Run snapshot again and use a fresh ref.",
		"Stale ref for role=button name=Go cannot be recovered: several elements now match. Run snapshot again and use a fresh ref.",
	])("maps the native string error %j to the stale-reference retry code", (message) => {
		let thrown: unknown;
		try {
			parseAgentBrowserJSON(JSON.stringify({ success: false, data: null, error: message }));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: "STALE_REFERENCE", message });
	});

	it("keeps unrelated native string errors on the generic recovery code", () => {
		let thrown: unknown;
		try {
			parseAgentBrowserJSON(JSON.stringify({ success: false, data: null, error: "Tab t2 not found" }));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: "AGENT_BROWSER_COMMAND_FAILED", message: "Tab t2 not found" });
	});
});

const nativeBinary = process.env.AO_AGENT_BROWSER_TEST_BINARY;
describe.skipIf(!nativeBinary)("agent-browser native compatibility", () => {
	it("blocks every global option of the pinned binary on lent commands except the safe set", () => {
		const help = execFileSync(nativeBinary as string, ["--help"], { encoding: "utf8" }).split("\n");
		const from = help.indexOf("Snapshot Options:");
		const to = help.indexOf("Configuration:");
		expect(from).toBeGreaterThan(0);
		expect(to).toBeGreaterThan(from);
		const globals = help.slice(from, to).flatMap((line) => line.match(/^  (-[a-zA-Z], )?--[a-z][a-z-]*/)?.[0].trim().split(", ") ?? []);
		expect(globals.length).toBeGreaterThan(40);
		const accepted = globals.filter((flag) => {
			try {
				lentRawArgs(["snapshot", flag], "/tmp/lent");
				return true;
			} catch {
				return false;
			}
		});
		expect(accepted.sort()).toEqual([
			"--annotate", "--compact", "--content-boundaries", "--depth", "--interactive", "--json", "--max-output",
			"--screenshot-format", "--screenshot-quality", "--selector", "-c", "-d", "-i", "-s",
		].sort());
	});

	function setupNativeFixture() {
		class DebuggerFixture extends EventEmitter {
			attached = false;
			constructor(private readonly url = "http://localhost:5173/") {
				super();
			}
			attach() {
				this.attached = true;
			}
			detach() {
				this.attached = false;
				this.emit("detach");
			}
			isAttached() {
				return this.attached;
			}
			async sendCommand(method: string) {
				if (method === "Runtime.evaluate") {
					return { result: { type: "string", value: this.url } };
				}
				if (method === "Accessibility.getFullAXTree") {
					return {
						nodes: [
							{
								nodeId: "1",
								ignored: false,
								role: { type: "role", value: "button" },
								name: { type: "computedString", value: this.url === "http://localhost:5173/" ? "Save" : "Popup action" },
								childIds: [],
							},
						],
					};
				}
				if (method === "Page.captureScreenshot") {
					return {
						data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
					};
				}
				return {};
			}
		}
		const targets = [
			{
				id: "t1",
				url: "http://localhost:5173/",
				title: "Fixture",
				debugger: new DebuggerFixture(),
			},
		];
		const provider = {
			listTargets: () => targets,
			createTarget: async (url: string) => {
				const target = {
					id: `t${targets.length + 1}`,
					url,
					title: "New tab",
					debugger: new DebuggerFixture(url),
				};
				targets.push(target);
				return target;
			},
			activateTarget: () => undefined,
			closeTarget: (targetId: string) => {
				const index = targets.findIndex((target) => target.id === targetId);
				if (index >= 0) targets.splice(index, 1);
			},
		};
		const runtime = new AgentBrowserRuntime({
			binaryPath: nativeBinary!,
			dataDir: path.join(shortTempDir, "ao-agent-browser-native-test"),
		});
		return { runtime, provider, targets, DebuggerFixture };
	}

	it("connects the pinned native daemon and keeps native tab lifecycle commands aligned", async () => {
		const { runtime, provider, targets } = setupNativeFixture();
		try {
			const result = await runtime.runAction("native-fixture", "get", { property: "url" }, provider);
			expect(result.url).toBe("http://localhost:5173/");
			const created = await runtime.runAction("native-fixture", "tab-new", {}, provider);
			expect(created.tabId).toBe("t2");
			expect(targets.map((target) => target.id)).toEqual(["t1", "t2"]);
			await runtime.runAction("native-fixture", "tab-close", { tabId: "t2" }, provider);
			expect(targets.map((target) => target.id)).toEqual(["t1"]);
			const screenshot = await runtime.screenshot("native-fixture", provider);
			expect(screenshot).toMatchObject({ width: 1, height: 1 });
			const baseline = await runtime.runAction("native-fixture", "snapshot", { delta: true, full: true }, provider);
			expect(baseline.snapshot).toMatchObject({ kind: "full", revision: expect.any(Number), tree: expect.any(String) });
			const baselineRevision = (baseline.snapshot as { revision: number }).revision;
			const next = (await runtime.runAction("native-fixture", "snapshot", { delta: true }, provider)).snapshot as {
				kind: string;
				revision: number;
				baseRevision?: number;
			};
			expect(["full", "unchanged", "delta"]).toContain(next.kind);
			expect(next.revision).toBeGreaterThan(baselineRevision);
			if (next.kind !== "full") expect(next.baseRevision).toBe(baselineRevision);
		} finally {
			await runtime.dispose();
		}
	});

	it("discovers externally opened tabs and forgets externally closed tabs without renumbering", async () => {
		const { runtime, provider, targets, DebuggerFixture } = setupNativeFixture();
		const sessionId = "native-external-tabs";
		try {
			expect(await runtime.runAction(sessionId, "get", { property: "url" }, provider)).toMatchObject({
				url: "http://localhost:5173/",
			});
			for (const tabId of ["t2", "t3"]) {
				const url = `http://localhost:5173/${tabId}`;
				// Electron registers a page-opened popup without Target.createTarget.
				targets.push({ id: tabId, url, title: `Popup ${tabId}`, debugger: new DebuggerFixture(url) });
				await runtime.runAction(sessionId, "tab-select", { tabId }, provider);
				expect(await runtime.runAction(sessionId, "tabs", {}, provider)).toMatchObject({
					tabs: [
						{ tabId: "t1", targetId: "t1", active: false },
						{ tabId, targetId: tabId, active: true, url },
					],
				});
				expect(await runtime.runAction(sessionId, "get", { property: "url" }, provider)).toMatchObject({ url });
				expect(await runtime.runAction(sessionId, "snapshot", {}, provider)).toMatchObject({
					snapshot: expect.stringContaining('button "Popup action"'),
				});
				targets.splice(1, 1);
				expect(await runtime.runAction(sessionId, "tabs", {}, provider)).toMatchObject({
					tabs: [{ tabId: "t1", targetId: "t1", active: true }],
				});
			}
		} finally {
			await runtime.dispose();
		}
	});

	it("selects and closes AO targets when a vanished popup leaves a gap in target IDs", async () => {
		const { runtime, provider, targets, DebuggerFixture } = setupNativeFixture();
		const sessionId = "native-target-id-gap";
		// AO's ephemeral t2 disappeared before native discovery. Native IDs will
		// be t1,t2,t3 for these physical AO targets t1,t3,t4.
		for (const tabId of ["t3", "t4"]) {
			const url = `http://localhost:5173/${tabId}`;
			targets.push({ id: tabId, url, title: `Popup ${tabId}`, debugger: new DebuggerFixture(url) });
		}
		try {
			expect(await runtime.runAction(sessionId, "tabs", {}, provider)).toMatchObject({
				tabs: [
					{ tabId: "t1", targetId: "t1" },
					{ tabId: "t2", targetId: "t3" },
					{ tabId: "t3", targetId: "t4" },
				],
			});
			expect(await runtime.runAction(sessionId, "tab-select", { tabId: "t3" }, provider)).toMatchObject({
				tabId: "t3", targetId: "t3",
			});
			expect(await runtime.runAction(sessionId, "get", { property: "url" }, provider)).toMatchObject({
				url: "http://localhost:5173/t3",
			});
			expect(await runtime.runAction(sessionId, "tab-close", { tabId: "t3" }, provider)).toMatchObject({
				tabId: "t3", targetId: "t3", closed: true,
			});
			expect(targets.map((target) => target.id)).toEqual(["t1", "t4"]);
			await runtime.runAction(sessionId, "tab-select", { tabId: "t4" }, provider);
			expect(await runtime.runAction(sessionId, "get", { property: "url" }, provider)).toMatchObject({
				url: "http://localhost:5173/t4",
			});
		} finally {
			await runtime.dispose();
		}
	});
});

describe("lent raw args", () => {
	const dir = "/private/run/lend-x";

	it("refuses flags that read or write a path on the lending Mac", () => {
		for (const argv of [
			["diff", "snapshot", "--baseline", "/etc/hosts"],
			["diff", "snapshot", "--baseline=/etc/hosts"],
			["diff", "snapshot", "-b", "/etc/hosts"],
			["diff", "snapshot", "-o", "x"],
			["diff", "snapshot", "--output=x"],
			["screenshot", "--screenshot-dir", "/tmp"],
		]) {
			expect(() => lentRawArgs(argv, dir), argv.join(" ")).toThrow(expect.objectContaining({ code: "AGENT_BROWSER_COMMAND_BLOCKED" }));
		}
	});

	it("moves screenshot paths into the private directory and records each one", () => {
		const absolute = lentRawArgs(["screenshot", "/tmp/x.png"], dir);
		expect(absolute.argv).toEqual(["screenshot", `${dir}/x.png`]);
		expect([...absolute.captures]).toEqual([["/tmp/x.png", `${dir}/x.png`]]);
		expect(lentRawArgs(["screenshot", "~/.zshrc"], dir).argv).toEqual(["screenshot", `${dir}/.zshrc`]);
		const selector = lentRawArgs(["screenshot", "#main"], dir);
		expect(selector.argv).toEqual(["screenshot", "#main", `${dir}/screenshot.png`]);
		expect([...selector.captures]).toEqual([["screenshot.png", `${dir}/screenshot.png`]]);
		expect(lentRawArgs(["click", "@e2"], dir)).toEqual({ argv: ["click", "@e2"], captures: new Map() });
	});

	it("moves the output path after a selector, even with no extension", () => {
		const named = lentRawArgs(["screenshot", "body", "package.json"], dir);
		expect(named.argv).toEqual(["screenshot", "body", `${dir}/package.json`]);
		expect([...named.captures]).toEqual([["package.json", `${dir}/package.json`]]);
		expect(lentRawArgs(["screenshot", "--threshold", "0.1", "body", "out"], dir).argv)
			.toEqual(["screenshot", "--threshold", "0.1", "body", `${dir}/out`]);
		expect(lentRawArgs(["screenshot", "--full", "--threshold=0.1", "--json", "out.png"], dir).argv)
			.toEqual(["screenshot", "--full", "--threshold", "0.1", "--json", `${dir}/out.png`]);
	});

	it("refuses screenshot flags it cannot read, so no value hides the output path", () => {
		for (const argv of [
			["screenshot", "--max-output", "100", "--user-agent", "AO", "/tmp/lend-probe.png"],
			["screenshot", "-d", "1", "/tmp/x.png"],
			["screenshot", "--threshold", "--full", "/tmp/x.png"],
			["screenshot", "--threshold", "2", "/tmp/x.png"],
			["screenshot", "--screenshot-quality=high", "/tmp/x.png"],
			["screenshot", "--screenshot-format", "--json", "/tmp/x.png"],
			["screenshot", "--screenshot-format=gif", "/tmp/x.png"],
			["screenshot", "body", "/tmp/x.png", "/tmp/y.png"],
		]) {
			expect(() => lentRawArgs(argv, dir), argv.join(" ")).toThrow(expect.objectContaining({ code: "AGENT_BROWSER_COMMAND_BLOCKED" }));
		}
	});

	it("refuses global options that reach the Mac's files or browser setup on any lent command", () => {
		for (const argv of [
			["snapshot", "--config", "/Users/me/.ssh/config"],
			["snapshot", "--config=/tmp/c.json"],
			["open", "https://example.com", "--allow-file-access"],
			["click", "@e1", "--ca-cert", "/tmp/ca.pem"],
			["wait", "1000", "--action-policy", "/tmp/p.json"],
			["get", "url", "--download-path=/tmp"],
			["snapshot", "-p", "ios"],
			["snapshot", "--engine", "firefox"],
		]) {
			expect(() => lentRawArgs(argv, dir), argv.join(" ")).toThrow(expect.objectContaining({ code: "AGENT_BROWSER_COMMAND_BLOCKED" }));
		}
		expect(lentRawArgs(["snapshot", "-i", "-c", "--depth", "3", "--json"], dir).argv).toEqual(["snapshot", "-i", "-c", "--depth", "3", "--json"]);
		expect(lentRawArgs(["select", "@e2", "--by", "label", "Two"], dir).argv).toEqual(["select", "@e2", "--by", "label", "Two"]);
	});

	it("rebuilds a lent screenshot with exactly one private output path", () => {
		expect(lentRawArgs(["screenshot", "--screenshot-format", "jpeg", "--screenshot-quality=80", "#main", "/etc/shot.jpg"], dir).argv)
			.toEqual(["screenshot", "--screenshot-format", "jpeg", "--screenshot-quality", "80", "#main", `${dir}/shot.jpg`]);
	});
});
