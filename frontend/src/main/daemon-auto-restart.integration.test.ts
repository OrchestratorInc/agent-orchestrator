// @vitest-environment node
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { daemonExitWasUngraceful, planDaemonAutoRestart } from "./daemon-auto-restart";
import { keepDaemonAlive } from "./daemon-owner";
import { requestDesktopShutdown } from "./desktop-shutdown";
import { createListenPortScanner, parseRunFile } from "../shared/daemon-discovery";
import { resolveDaemonFromPort, resolveDaemonFromRunFile, type DaemonProbe, type DaemonProber } from "../shared/daemon-attach";
import { daemonExitReason } from "../shared/daemon-exit-reason";
import { bundledDaemonIdentityError, bundledDaemonMissingMessage } from "../shared/daemon-launch";
import { canonicalPathInside, sameCanonicalPath } from "../shared/path-identity";
import { childStdioDrained } from "./child-stdio-drained";
import { finishUpdateQuit } from "./update-quit";
import { browserDaemonOwnershipDecision, browserRuntimeRecoveryDecision, keepAliveForReplacement, portHolderPidToReplace, shouldReplaceDaemonForStartup } from "../shared/daemon-takeover";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const functions = new Set([
	"setDaemonStatus", "readDaemonRunFile", "dataDirRecordedPid", "processLiveness", "daemonConflict", "daemonIdentityError", "inspectExistingDaemon",
	"gracefullyReplaceDaemonForBrowser", "shutdownDaemonForDesktopQuit",
	"startDaemon", "startDaemonInner", "killDaemon", "readRunFileState", "cancelDaemonAutoRestart",
	"scheduleDaemonAutoRestart", "daemonAutoRestartMarkerMatches", "stopDaemon", "reportDaemonRestartFailure", "startDaemonForRestart", "restartDaemon",
	"refreshDaemonStatus", "handleBrowserRuntimeRejection", "flushDaemonUsage", "retireSideChatsOnQuit", "shouldPreserveAgentsOnQuit",
]);
const controllerSource = source.statements.filter((node) => {
	if (ts.isFunctionDeclaration(node)) return functions.has(node.name?.text ?? "");
	if (ts.isVariableStatement(node)) return node.declarationList.declarations.every((declaration) =>
		ts.isIdentifier(declaration.name) && (/^daemon/.test(declaration.name.text) || declaration.name.text === "forceReplaceAdoptedRequested"));
	if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return false;
	const call = node.expression;
	const target = call.expression.getText(source);
	const channel = call.arguments[0];
	return ts.isStringLiteral(channel) && (
		(target === "ipcMain.handle" && ["daemon:start", "daemon:stop", "daemon:restart", "daemon:getStatus"].includes(channel.text)) ||
		(target === "app.on" && channel.text === "before-quit")
	);
}).map((node) => node.getText(source)).join("\n");
const controller = ts.transpileModule(controllerSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const probeSource = ts.transpileModule(source.statements.filter((node) =>
	ts.isFunctionDeclaration(node) && node.name?.text === "readDaemonProbe",
).map((node) => node.getText(source)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function readProbeFromMain(request: (url: string, init: { signal: AbortSignal }) => Promise<unknown>) {
	const context = vm.createContext({ AbortController, setTimeout, clearTimeout, fetch: request, DAEMON_PROBE_TIMEOUT_MS: 2_000 });
	vm.runInContext(probeSource, context);
	return vm.runInContext("readDaemonProbe", context) as (
		port: number, endpoint: "healthz" | "readyz", onTimeout?: () => void,
	) => Promise<DaemonProbe | null>;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

function setup(platform: "linux" | "win32" = "linux", launchSource = "dev") {
	let shellEnvReady: Promise<void> = Promise.resolve();
	let marker: string | Error = JSON.stringify({ pid: 42, port: 3001 });
	let lockPid = "";
	const read = vi.fn(async (file?: string) => {
		if (file === path.join("/owned/data", "daemon.lock")) return lockPid;
		if (marker instanceof Error) throw marker;
		return marker;
	});
	const unlink = vi.fn(async (): Promise<void> => { marker = Object.assign(new Error("missing"), { code: "ENOENT" }); });
	const children: Array<EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter; stdin: { on: () => void; end: () => void }; kill: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> }> = [];
	const spawn = vi.fn((_command: string, _args: string[], _options: { env: Record<string, string>; stdio: unknown }) => {
		const child = Object.assign(new EventEmitter(), {
			pid: 42 + children.length, stdout: new EventEmitter(), stderr: new EventEmitter(),
			stdin: { on() {}, end() {} }, kill: vi.fn(), unref: vi.fn(),
		});
		children.push(child);
		return child;
	});
	const ipc = new Map<string, () => Promise<unknown> | unknown>();
	const app = Object.assign(new EventEmitter(), { isPackaged: false, getAppPath: () => "/owned/lab", quit: vi.fn(), exit: vi.fn(), getPath: () => "/owned/electron" });
	const fetch = vi.fn(async (_url: string, _init: RequestInit): Promise<Response> => new Response(null, { status: 204 }));
	const replace = vi.fn(async () => undefined);
	const inspect = vi.fn(async (_launch?: unknown, _probe?: DaemonProber): Promise<unknown> => null);
	const direct = vi.fn(async (_deps?: { expectedPort: number; probe: DaemonProber; identityError: (probe: DaemonProbe) => string | null }): Promise<unknown> => null);
	const probe = vi.fn(async (_port: number, _endpoint: "healthz" | "readyz", _onTimeout?: () => void): Promise<DaemonProbe | null> => null);
	const readProcessStartMs = vi.fn(async (_pid: number): Promise<number | null> => null);
	const kill = vi.fn();
	const processAlive = vi.fn((_pid: number) => true);
	const supervisorDisposed = vi.fn();
	const establishSupervisorLink = vi.fn();
	const daemonEnv = vi.fn((keep: boolean) => ({ AO_OWNER: keep ? "persistent" : "app" }));
	const env: Record<string, string | undefined> = {};
	const lifecycleLog = vi.fn();
	const planDaemonSpawnIsolation = vi.fn(async (): Promise<unknown> => ({ kind: "unchanged", reason: "disabled" }));
	const applyDaemonOomScoreAdj = vi.fn(() => 300);
	const openSync = vi.fn(() => 73);
	let updateRestart = false;
	let quitEventHeld = Promise.resolve();
	const quitTelemetry = { begin: vi.fn(), finish: vi.fn((_result: string) => quitEventHeld) };
	const shutdownDaemonForDesktopQuit = vi.fn(async () => undefined);
	const context = vm.createContext({
		reportDaemonFailure: vi.fn(), clearSideStateBackstop: vi.fn(), onDaemonReady: vi.fn(),
		telemetryIdentity: { flush: vi.fn(), invalidate: vi.fn() },
		establishBrowserRuntimeLink: vi.fn(), establishBrowserStreamLink: vi.fn(),
		sideLaunchRecovery: { setAttachment: vi.fn() }, sideCloseController: { setAttachment: vi.fn() },
		lifecycleLog, planDaemonSpawnIsolation, applyDaemonOomScoreAdj,
		console, Date, AbortSignal, fetch, getShellWebContents: () => null, setTimeout, clearTimeout, setInterval, clearInterval, Buffer, path,
		openSync, closeSync: vi.fn(),
		process: { env, platform, resourcesPath: "/owned/lab", kill },
		os: { homedir: () => "/owned/home" }, app, ipcMain: { handle: (name: string, handler: () => unknown) => ipc.set(name, handler) },
		browserQuitRequested: false, daemonOutput: "", supervisorLink: { dispose: supervisorDisposed }, appRunId: "test-app",
		browserRuntimeRecoveryDecision, browserRuntimeRecoveryAttempted: false,
		forceReplaceAdoptedRequested: false, cachedShellEnv: {}, earlyShellEnvProbe: null,
		repairDevAcpRuntime: async () => undefined, ensureShellEnv: () => shellEnvReady, retryFailedEarlyShellEnvProbe: async () => undefined,
		resolveDaemonLaunch: () => ({ command: "/owned/ao", args: [], cwd: "/owned/app", source: launchSource, shell: launchSource === "configured" }),
		daemonLaunchEnv: () => ({}), inspect, browserDaemonOwnershipDecision,
		shouldReplaceDaemonForStartup, keepAliveForReplacement, replace,
		shouldLinkOnAttach: () => false, establishSupervisorLink, resolveDaemonFromPort: direct,
		resolvedDaemonPort: () => 3001, readDaemonProbe: probe, resolveDaemonFromRunFile, sameCanonicalPath, canonicalPathInside, bundledDaemonIdentityError, desktopDataDir: "/owned/data",
		runFilePath: () => "/owned/running.json", parseRunFile, readFile: read, rm: unlink,
		portHolderPidToReplace, readProcessStartMs, processAlive,
		existsSync: () => true, keepDaemonAlive,
		waitForFile: async () => true, BUNDLED_DAEMON_WAIT_MS: 10_000, bundledDaemonMissingMessage, daemonExitReason,
		childStdioDrained, DAEMON_EXIT_DRAIN_MS: 250,
		spawn, daemonEnv, browserRuntimeToken: "test-only", createListenPortScanner,
		RUN_FILE_FRESHNESS_SKEW_MS: 1000, RUN_FILE_POLL_MS: 100, PORT_DISCOVERY_TIMEOUT_MS: 5000, DAEMON_PROBE_TIMEOUT_MS: 2000,
		DAEMON_RESTART_STOP_TIMEOUT_MS: 5000, appendDaemonOutput: vi.fn(), slowDaemonStartupStatus: () => ({ state: "starting" }),
		planDaemonAutoRestart, daemonExitWasUngraceful, disposeBrowserRuntimeLink: vi.fn(), captureSideChatState: async () => undefined,
		desktopQuit: { handleBeforeQuit: () => false }, exitFeedbackGate: { intercept: () => false }, chatDraftFlushGate: { intercept: () => false }, chatDraftRisks: [], chatDraftQuitConfirmed: false, browserCleanupComplete: true,
		disposeBrowserStreamLink: vi.fn(), trayLifecycle: { dispose: vi.fn() }, launchTiming: { mark: vi.fn() },
		agentQuitCleanupComplete: false, agentQuitCleanupPromise: null, desktopAgentShutdownAccepted: false,
		requestDesktopShutdown, quitShutdown: shutdownDaemonForDesktopQuit,
		browserQuitCleanupPromise: null, sideLaunchState: undefined,
		disposeAllBrowserViewHosts: async () => undefined,
		remoteRegistry: { closeAll: async () => undefined }, cloudAgentProxy: { close: async () => undefined }, cloudDesktopProxy: { close: async () => undefined },
		telemetryPolicyController: null,
		mainWindow: null, writeWindowState: vi.fn(), captureWindowState: vi.fn(),
		BaseWindow: { getAllWindows: () => [] }, hideWindowsForQuit: vi.fn(), finishUpdateQuit,
		isUpdateRestartRequested: () => updateRestart, preserveAgentsOnQuit: false, systemSessionEnding: false,
		quitTelemetry,
	});
	vm.runInContext(controller, context);
	const inspectRunFile = vm.runInContext("inspectExistingDaemon", context);
	const retire = vm.runInContext("gracefullyReplaceDaemonForBrowser", context);
	const shutdown = vm.runInContext("shutdownDaemonForDesktopQuit", context);
	vm.runInContext("shutdownDaemonForDesktopQuit = quitShutdown", context);
	vm.runInContext("gracefullyReplaceDaemonForBrowser = replace", context);
	vm.runInContext("inspectExistingDaemon = inspect", context);
	return {
		useShutdownRequest() {
			replace.mockImplementation(retire);
			shutdownDaemonForDesktopQuit.mockImplementation(shutdown);
		},
		useDiscovery() {
			inspect.mockImplementation(inspectRunFile);
			direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		},
		setLockPid(pid: number) { lockPid = String(pid); },
		processAlive,
		read, unlink, spawn, children, replace, lifecycleLog, planDaemonSpawnIsolation, applyDaemonOomScoreAdj, openSync, inspect, direct, probe, readProcessStartMs, kill, supervisorDisposed, establishSupervisorLink, daemonEnv, env,
		fetch, app,
		enableQuitCleanup() {
			vm.runInContext('browserCleanupComplete = false; daemonStatus = { state: "ready", port: 3001 };', context);
		},
		setShellEnvReady(promise: Promise<void>) { shellEnvReady = promise; },
		setMarker(value: string | Error) { marker = value; },
		quitTelemetry, shutdownDaemonForDesktopQuit,
		setUpdateRestart(value: boolean) { updateRestart = value; },
		markPreserveAgentsOnQuit: () => vm.runInContext("preserveAgentsOnQuit = true", context),
		markSystemSessionEnding: () => vm.runInContext("systemSessionEnding = true", context),
		holdQuitEvent(promise: Promise<void>) { quitEventHeld = promise; },
		start: () => ipc.get("daemon:start")!(), stop: () => ipc.get("daemon:stop")!(), restart: () => ipc.get("daemon:restart")!(),
		status: () => vm.runInContext("daemonStatus", context),
		attachmentGeneration: () => vm.runInContext("daemonAttachmentGeneration", context),
		refresh: () => ipc.get("daemon:getStatus")!(),
		markQuitPastPointOfNoReturn: () => vm.runInContext("browserQuitRequested = true", context),
		scopeLaunchFailed: () => vm.runInContext("daemonScopeLaunchFailed", context),
		rejectRuntime: () => vm.runInContext('handleBrowserRuntimeRejection("invalid-token")', context),
		quit: () => app.emit("before-quit", { preventDefault: vi.fn() }),
		hangBrowserCleanup(mainWindow: { isDestroyed: () => boolean; destroy: () => void }) {
			Object.assign(context, { mainWindow, browserCleanupComplete: false, disposeAllBrowserViewHosts: () => new Promise<void>(() => {}) });
		},
		crash(code: number | null = 1, signal: string | null = null) { children.at(-1)!.emit("exit", code, signal); },
	};
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("main.ts quit telemetry wiring", () => {
	it("records a plain quit as other, and holds the daemon stop for the quit event", async () => {
		const h = setup();
		const event = deferred<void>();
		h.holdQuitEvent(event.promise);
		h.quit();
		expect(h.quitTelemetry.begin).toHaveBeenCalledWith("other");
		expect(h.quitTelemetry.finish).toHaveBeenCalledWith("quit");
		await vi.advanceTimersByTimeAsync(0);
		expect(h.shutdownDaemonForDesktopQuit).not.toHaveBeenCalled();
		event.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.shutdownDaemonForDesktopQuit).toHaveBeenCalledOnce();
	});

	it("leaves no window without browser handlers when quit cleanup hangs, and still exits", async () => {
		const h = setup();
		const mainWindow = { isDestroyed: () => false, destroy: vi.fn() };
		h.hangBrowserCleanup(mainWindow);
		h.quit();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.app.quit).toHaveBeenCalledOnce();
		expect(mainWindow.destroy).not.toHaveBeenCalled();
		h.quit();
		expect(mainWindow.destroy).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(h.app.exit).toHaveBeenCalledExactlyOnceWith(0);
	});

	it("names an update restart and never holds it for the quit event", async () => {
		const h = setup();
		h.setUpdateRestart(true);
		h.holdQuitEvent(new Promise<void>(() => {}));
		h.quit();
		expect(h.quitTelemetry.begin.mock.calls[0]).toEqual(["update_restart"]);
		expect(h.quitTelemetry.finish).toHaveBeenCalledWith("quit");
		await vi.advanceTimersByTimeAsync(0);
		expect(h.shutdownDaemonForDesktopQuit).toHaveBeenCalledOnce();
	});
});

describe("main.ts daemon HTTP probe", () => {
	it("records a stalled request only when its deadline aborts", async () => {
		const onTimeout = vi.fn();
		const probe = readProbeFromMain((_url, { signal }) => new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(new Error("aborted")));
		}));
		const pending = probe(3001, "healthz", onTimeout);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(onTimeout).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await expect(pending).resolves.toBeNull();
		expect(onTimeout).toHaveBeenCalledOnce();
	});

	it("does not mark an immediately refused connection as a timeout", async () => {
		const onTimeout = vi.fn();
		const probe = readProbeFromMain(() => Promise.reject(new Error("ECONNREFUSED")));
		await expect(probe(3001, "healthz", onTimeout)).resolves.toBeNull();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(onTimeout).not.toHaveBeenCalled();
	});
});

describe("main.ts desktop quit daemon cleanup", () => {
	it("holds shutdown for the quit event and runs both daemon requests in parallel", async () => {
		const h = setup();
		h.enableQuitCleanup();
		const event = deferred<void>();
		h.holdQuitEvent(event.promise);
		const retired = deferred<Response>();
		const flushed = deferred<Response>();
		h.fetch.mockImplementation((url) => {
			if (url.endsWith("/side-chats/launch/retire")) return retired.promise;
			if (url.endsWith("/telemetry/usage-flush")) return flushed.promise;
			throw new Error(`Unexpected quit request: ${url}`);
		});

		h.quit();
		h.quit();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.shutdownDaemonForDesktopQuit).not.toHaveBeenCalled();
		expect(h.fetch.mock.calls.map(([url]) => new URL(url).pathname).sort()).toEqual([
			"/api/v1/side-chats/launch/retire", "/internal/telemetry/usage-flush",
		]);
		const retireRequest = h.fetch.mock.calls.find(([url]) => url.endsWith("/retire"))![1];
		expect(JSON.parse(retireRequest.body as string)).toEqual({ appRunId: "test-app" });

		retired.resolve(new Response(null, { status: 204 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.shutdownDaemonForDesktopQuit).not.toHaveBeenCalled();

		flushed.resolve(new Response(null, { status: 204 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.shutdownDaemonForDesktopQuit).not.toHaveBeenCalled();

		event.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.shutdownDaemonForDesktopQuit).toHaveBeenCalledOnce();
		expect(h.app.quit).toHaveBeenCalledOnce();

		h.quit();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.fetch).toHaveBeenCalledTimes(2);
		expect(h.app.quit).toHaveBeenCalledTimes(2);
	});

	it.each(["update restart", "explicit preserve"] as const)("flushes usage but does not retire side chats on %s", async (transition) => {
		const h = setup();
		h.enableQuitCleanup();
		if (transition === "update restart") h.setUpdateRestart(true);
		else h.markPreserveAgentsOnQuit();
		const flushed = deferred<Response>();
		h.fetch.mockImplementation(() => flushed.promise);

		h.quit();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
			"/internal/telemetry/usage-flush",
		]);
		expect(h.shutdownDaemonForDesktopQuit).not.toHaveBeenCalled();
		flushed.resolve(new Response(null, { status: 204 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.shutdownDaemonForDesktopQuit).toHaveBeenCalledOnce();
	});

	it("does not wait for quit telemetry on OS shutdown", async () => {
		const h = setup("win32");
		h.enableQuitCleanup();
		h.markSystemSessionEnding();
		h.holdQuitEvent(new Promise<void>(() => {}));
		h.quit();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.quitTelemetry.finish).toHaveBeenCalledWith("quit");
		expect(h.fetch).toHaveBeenCalledTimes(2);
		expect(h.shutdownDaemonForDesktopQuit).toHaveBeenCalledOnce();
	});

	it("still requests shutdown when both cleanup requests fail", async () => {
		const h = setup();
		h.enableQuitCleanup();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			h.fetch.mockRejectedValue(new Error("connection refused"));
			h.quit();
			await vi.advanceTimersByTimeAsync(0);
			expect(h.fetch).toHaveBeenCalledTimes(2);
			expect(h.shutdownDaemonForDesktopQuit).toHaveBeenCalledOnce();
			expect(h.app.quit).toHaveBeenCalledOnce();
		} finally {
			warn.mockRestore();
		}
	});
});

describe("main.ts daemon lifecycle wiring with controlled I/O", () => {
	it.each(["absent", "stale", "matching"] as const)("leaves another data directory alone with a %s run file, including on retry", async (marker) => {
		const h = setup();
		h.useDiscovery();
		h.setMarker(marker === "absent" ? new Error("missing") : JSON.stringify({
			pid: marker === "matching" ? 42 : 99, port: 3001, owner: "app", appRunId: "test-app",
		}));
		h.probe.mockImplementation(async (_port, endpoint) => ({
			status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/other/data",
		}));
		for (const action of [h.start, h.refresh, h.restart]) {
			await action();
			expect(h.status()).toMatchObject({ state: "error", code: "identity_mismatch", message: expect.stringContaining("Another Orchestrator") });
		}
		expect(h.replace).not.toHaveBeenCalled();
		expect(h.establishSupervisorLink).not.toHaveBeenCalled();
		expect(h.spawn).not.toHaveBeenCalled();
		expect(h.kill).not.toHaveBeenCalled();
		expect(h.unlink).not.toHaveBeenCalled();
	});

	it("leaves a different bundled install in the same data folder running", async () => {
		const h = setup("linux", "bundled");
		h.useDiscovery();
		h.probe.mockImplementation(async (_port, endpoint) => ({
			status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42,
			workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app", executablePath: "/other/ao",
		}));
		await h.start();
		expect(h.status()).toMatchObject({ state: "error", code: "identity_mismatch" });
		expect(h.replace).not.toHaveBeenCalled();
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("checks the checkout of a custom command even with shared data and run file", async () => {
		const h = setup("linux", "configured");
		h.useDiscovery();
		h.probe.mockImplementation(async (_port, endpoint) => ({
			status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42,
			workingDirectory: "/owned/data", startupWorkingDirectory: "/other/app",
		}));
		await h.start();
		expect(h.status()).toMatchObject({ state: "error", code: "identity_mismatch" });
		expect(h.status().details).toBe("AO_DAEMON_COMMAND");
		expect(h.replace).not.toHaveBeenCalled();
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("fills in a wrapped daemon's PID and IPv6 support after an early listen line", async () => {
		const h = setup("linux", "configured");
		await h.start();
		h.children[0].stderr.emit("data", Buffer.from('msg="daemon listening" addr=127.0.0.1:3001\n'));
		expect(h.status()).toMatchObject({ state: "ready", port: 3001 });
		const generation = h.attachmentGeneration();
		expect(generation).toBeGreaterThan(0);
		const marker = { pid: 73, port: 3001, startedAt: new Date().toISOString(), appRunId: "test-app" };
		h.setMarker(JSON.stringify({ ...marker, port: 4000 }));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.status().pid).toBeUndefined();
		h.probe.mockResolvedValue({ service: "agent-orchestrator-daemon", status: "ok", pid: 73, ipv6Loopback: true });
		h.setMarker(JSON.stringify(marker));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.status()).toMatchObject({ state: "ready", port: 3001, pid: 73, ipv6Loopback: true });
		expect(h.attachmentGeneration()).toBe(generation);
		expect(h.establishSupervisorLink).toHaveBeenCalledOnce();
	});

	it("recovers a wrapped keep-alive daemon that crashes before the first run-file poll", async () => {
		const h = setup("linux", "configured");
		h.env.AO_KEEP_DAEMON = "1";
		await h.start();
		h.setMarker(JSON.stringify({ pid: 73, port: 3001, startedAt: new Date().toISOString(), appRunId: "test-app" }));
		h.crash(1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_spawn", expect.objectContaining({ crashedPid: 73 }));
		expect(h.spawn).toHaveBeenCalledTimes(2);
	});

	it("identifies the daemon after a shell reports its port and ignores the crash marker on respawn", async () => {
		const h = setup("linux", "configured");
		await h.start();
		h.children[0].stdout.emit("data", Buffer.from('msg="daemon listening" addr=127.0.0.1:3001\n'));
		expect(h.status()).toMatchObject({ state: "ready", port: 3001 });
		const marker = { pid: 73, port: 3001, startedAt: new Date().toISOString(), appRunId: "test-app" };
		h.setMarker(JSON.stringify(marker));
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(1100);
		expect(h.spawn).toHaveBeenCalledTimes(2);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_spawn", expect.objectContaining({ crashedPid: 73 }));
		expect(h.status().state).toBe("starting");
		h.setMarker(JSON.stringify({ ...marker, pid: 74, startedAt: new Date().toISOString() }));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.status()).toMatchObject({ state: "ready", port: 3001, pid: 74 });
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(3);
	});

	it("ignores another daemon's fresh run file while waiting for the child to bind", async () => {
		const h = setup();
		await h.start();
		const startedAt = new Date().toISOString();
		h.setMarker(JSON.stringify({ pid: 99, port: 4000, startedAt }));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.status().state).toBe("starting");
		expect(h.establishSupervisorLink).not.toHaveBeenCalled();
		h.setMarker(JSON.stringify({ pid: h.children[0].pid, port: 3001, startedAt }));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.status()).toMatchObject({ state: "ready", port: 3001 });
	});

	it("discovers the persistent daemon inside a scope by launch ID and tracks its PID across a crash", async () => {
		const h = setup();
		h.env.AO_KEEP_DAEMON = "1";
		h.planDaemonSpawnIsolation.mockResolvedValueOnce({
			kind: "scope", unit: "u", slice: "app-ao.slice",
			launch: { command: "/usr/bin/systemd-run", args: ["--scope", "--", "/owned/ao"], cwd: "/owned/data", source: "dev", shell: false },
		});
		await h.start();
		const info = { pid: 73, port: 3001, startedAt: new Date().toISOString(), owner: "persistent" };
		h.setMarker(JSON.stringify({ ...info, appRunId: "another-app" }));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.status().state).toBe("starting");
		h.setMarker(JSON.stringify({ ...info, appRunId: "test-app" }));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.status()).toMatchObject({ state: "ready", port: 3001, pid: 73 });
		expect(h.establishSupervisorLink).not.toHaveBeenCalled();
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn).toHaveBeenCalledTimes(2);
	});

	it.each([true, false])("does not signal a successor after a graceful replacement (answering: %s)", async (answering) => {
		const h = setup();
		h.useDiscovery();
		h.setMarker(JSON.stringify({ pid: 42, port: 3001, owner: "app", appRunId: "old-app" }));
		h.probe.mockImplementation(async (_port, endpoint) => ({
			status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app",
		}));
		h.replace.mockImplementation(async () => {
			h.setMarker(JSON.stringify({ pid: 73, port: 3001, owner: "persistent", startedAt: new Date().toISOString() }));
			h.setLockPid(73);
			h.readProcessStartMs.mockResolvedValue(Date.now());
			h.probe.mockResolvedValue(answering ? {
				status: "ok", service: "agent-orchestrator-daemon", pid: 73, workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app",
			} : null);
		});
		await h.start();
		expect(h.replace).toHaveBeenCalledOnce();
		expect(h.status()).toMatchObject({ state: "error", code: "identity_mismatch" });
		expect(h.kill).not.toHaveBeenCalled();
		expect(h.unlink).not.toHaveBeenCalled();
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("does not take over a process the desktop cannot signal even if the data folder matches", async () => {
		const h = setup();
		h.useDiscovery();
		h.processAlive.mockReturnValue(false);
		h.probe.mockImplementation(async (_port, endpoint) => ({
			status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app",
		}));
		await h.start();
		expect(h.status()).toMatchObject({ state: "error", code: "identity_mismatch" });
		expect(h.replace).not.toHaveBeenCalled();
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("recovers its own daemon despite a stale run file without inheriting the stale launch ID", async () => {
		const h = setup();
		h.useDiscovery();
		h.setMarker(JSON.stringify({ pid: 99, port: 3001, owner: "app", appRunId: "test-app" }));
		h.setLockPid(42);
		h.probe.mockImplementation(async (_port, endpoint) => ({
			status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app",
		}));
		h.replace.mockImplementation(async () => { h.probe.mockResolvedValue(null); });
		await h.start();
		expect(h.replace).toHaveBeenCalledWith(expect.objectContaining({ state: "ready", pid: 42 }));
		expect(h.spawn).toHaveBeenCalledOnce();
		expect(h.kill).not.toHaveBeenCalled();
		expect(h.spawn.mock.calls[0][2].env.AO_OWNER).toBe("app");
	});

	it.each([false, true])("uses the retiring daemon's keepAlive=%s through update quit when only the lock identifies it", async (keepAlive) => {
		const h = setup();
		h.useShutdownRequest();
		h.env.AO_KEEP_DAEMON = keepAlive ? "0" : "1";
		h.setMarker(new Error("missing"));
		h.setLockPid(73);
		h.direct.mockResolvedValue({ state: "ready", pid: 73, port: 3001 });
		h.fetch.mockResolvedValue(Response.json({ pid: 73, keepAlive }, { status: 202 }));
		await h.start();
		expect(JSON.parse(h.fetch.mock.calls[0][1].body as string)).toEqual({ expectedPid: 73 });
		expect(h.spawn.mock.calls[0][2].env.AO_OWNER).toBe(keepAlive ? "persistent" : "app");

		h.setMarker(JSON.stringify({
			pid: h.children[0].pid, port: 3001, startedAt: new Date().toISOString(),
			appRunId: "test-app", owner: keepAlive ? "persistent" : "app",
		}));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.status().state).toBe("ready");
		h.fetch.mockReset();
		h.setUpdateRestart(true);
		h.quit();
		await vi.advanceTimersByTimeAsync(0);
		const requests = h.fetch.mock.calls.filter(([url]) => url.endsWith("/shutdown"));
		expect(requests.map(([, init]) => JSON.parse(init.body as string))).toEqual(
			keepAlive ? [] : [{ stopAgents: false, appRunId: "test-app", expectedPid: h.children[0].pid }],
		);
	});

	it("keeps a legacy daemon persistent when neither the marker nor the shutdown reply gives its lifetime", async () => {
		const h = setup();
		h.useShutdownRequest();
		h.setMarker(new Error("missing"));
		h.setLockPid(73);
		h.direct.mockResolvedValue({ state: "ready", pid: 73, port: 3001 });
		h.fetch.mockResolvedValue(Response.json({ pid: 73, status: "shutting_down" }, { status: 202 }));
		await h.start();
		expect(h.spawn.mock.calls[0][2].env.AO_OWNER).toBe("persistent");
	});

	it.each([
		{ code: "ESRCH", successor: "none", starts: true },
		{ code: "ESRCH", successor: "port", starts: false },
		{ code: "ESRCH", successor: "run file", starts: false },
		{ code: "EPERM", successor: "none", starts: false },
	])("checks a silent lock holder after $code (successor: $successor)", async ({ code, successor, starts }) => {
		const h = setup();
		h.setLockPid(42);
		h.setMarker(JSON.stringify({ pid: 42, port: 3001, startedAt: "2023-11-14T22:13:20.000Z" }));
		h.readProcessStartMs.mockResolvedValue(1_699_999_992_000);
		h.processAlive.mockReturnValue(false);
		h.kill.mockImplementation(() => {
			if (successor === "run file") h.setMarker(JSON.stringify({ pid: 73, port: 4000 }));
			throw Object.assign(new Error(code), { code });
		});
		if (successor === "port") h.probe.mockResolvedValueOnce(null).mockResolvedValue({
			status: "ok", service: "agent-orchestrator-daemon", pid: 73, workingDirectory: "/other/data",
		});
		await h.start();
		expect(h.spawn).toHaveBeenCalledTimes(starts ? 1 : 0);
		expect(h.status()).toMatchObject(starts ? { state: "starting" } : { code: "identity_mismatch" });
		expect(h.kill.mock.calls).toEqual([[42, 0]]);
		expect(h.unlink).not.toHaveBeenCalled();
	});

	it.each(["late response", "silent process"])("never signals a foreign orphan with a %s", async (kind) => {
		const h = setup();
		h.setMarker(JSON.stringify({ pid: 42, port: 3001, startedAt: "2023-11-14T22:13:20.000Z" }));
		h.readProcessStartMs.mockResolvedValue(1_699_999_992_000);
		if (kind === "late response") h.probe.mockResolvedValueOnce({
			status: "ok", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/other/data",
		});
		await h.start();
		expect(h.status()).toMatchObject({ state: "error", code: "identity_mismatch" });
		expect(h.kill).not.toHaveBeenCalled();
		expect(h.unlink).not.toHaveBeenCalled();
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it.each([false, true])("stops after one Windows stalled listener timeout (run-file probe: %s)", async (runFileProbe) => {
		const h = setup("win32");
		if (runFileProbe) h.inspect.mockImplementation(async (_launch, probe) => {
			await probe!(3001, "healthz");
			return null;
		});
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		h.probe.mockImplementation((_port, _endpoint, onTimeout) => new Promise((resolve) => {
			setTimeout(() => { onTimeout?.(); resolve(null); }, 2_000);
		}));
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.probe).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(h.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await starting;
		expect(h.probe).toHaveBeenCalledTimes(1);
		expect(h.spawn).not.toHaveBeenCalled();
		expect(h.status()).toMatchObject({ state: "error", code: "not_ready", message: expect.stringContaining("did not answer /healthz") });
	});

	it("spawns promptly on Windows when the expected port refuses connections", async () => {
		const h = setup("win32");
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		await h.start();
		expect(h.probe).toHaveBeenCalledTimes(2); // direct probe, then late orphan check
		expect(h.spawn).toHaveBeenCalledTimes(1);
	});

	it("waits for the selected shell, not the closed port, on a Windows cold start", async () => {
		const h = setup("win32");
		h.setMarker(Object.assign(new Error("missing"), { code: "ENOENT" }));
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		h.setShellEnvReady(new Promise((resolve) => { setTimeout(resolve, 3_000); }));
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.probe).toHaveBeenCalledTimes(1);
		expect(h.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2_999);
		expect(h.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await starting;
		expect(h.probe).toHaveBeenCalledTimes(2);
		expect(h.spawn).toHaveBeenCalledOnce();
	});

	it("reports a stalled Windows run-file listener before a slow shell finishes", async () => {
		const h = setup("win32");
		h.inspect.mockImplementation(async (_launch, probe) => {
			await probe!(3001, "healthz");
			return null;
		});
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		h.probe.mockImplementation((_port, _endpoint, onTimeout) => new Promise((resolve) => {
			setTimeout(() => { onTimeout?.(); resolve(null); }, 2_000);
		}));
		h.setShellEnvReady(new Promise((resolve) => { setTimeout(resolve, 3_000); }));
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2_000);
		await starting;
		expect(h.probe).toHaveBeenCalledOnce();
		expect(h.status()).toMatchObject({ state: "error", code: "not_ready" });
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("attaches to a valid live Windows daemon without spawning", async () => {
		const h = setup("win32");
		h.setMarker(JSON.stringify({ pid: 42, port: 3001, owner: "app", appRunId: "test-app" }));
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		h.probe.mockImplementation(async (_port, endpoint) => ({
			status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app",
		}));
		await h.start();
		expect(h.probe).toHaveBeenCalledTimes(2);
		expect(h.status()).toMatchObject({ state: "ready", port: 3001, pid: 42 });
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("keeps a slow Windows readiness response visible without spawning", async () => {
		const h = setup("win32");
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		h.probe.mockImplementation((_port, endpoint, onTimeout) => endpoint === "healthz"
			? Promise.resolve({ status: "ok", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app" })
			: new Promise((resolve) => { setTimeout(() => { onTimeout?.(); resolve(null); }, 2_000); }));
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2_000);
		await starting;
		expect(h.probe).toHaveBeenCalledTimes(2);
		expect(h.status()).toMatchObject({ state: "error", code: "not_ready", port: 3001 });
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("uses a live expected port after a different run-file port times out", async () => {
		const h = setup("win32");
		h.setMarker(JSON.stringify({ pid: 42, port: 3001, owner: "app", appRunId: "test-app" }));
		h.inspect.mockImplementation(async (_launch, probe) => {
			await probe!(4000, "healthz");
			return null;
		});
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		h.probe.mockImplementation((port, endpoint, onTimeout) => port === 4000
			? new Promise((resolve) => { setTimeout(() => { onTimeout?.(); resolve(null); }, 2_000); })
			: Promise.resolve({ status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app" }));
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2_000);
		await starting;
		expect(h.status()).toMatchObject({ state: "ready", port: 3001, pid: 42 });
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("spawns when a stale run-file port times out but the expected port is free", async () => {
		const h = setup("win32");
		h.setMarker(JSON.stringify({ pid: 42, port: 4000, startedAt: "2023-11-14T22:13:20.000Z", owner: "app", appRunId: "previous-app" }));
		h.readProcessStartMs.mockResolvedValue(1_699_999_992_000);
		h.inspect.mockImplementation(async (_launch, probe) => {
			await probe!(4000, "healthz");
			return null;
		});
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		h.probe.mockImplementation((port, _endpoint, onTimeout) => port === 4000
			? new Promise((resolve) => { setTimeout(() => { onTimeout?.(); resolve(null); }, 2_000); })
			: Promise.resolve(null));
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2_000);
		await starting;
		expect(h.kill).not.toHaveBeenCalled();
		expect(h.readProcessStartMs).not.toHaveBeenCalled();
		expect(h.probe.mock.calls.map(([port]) => port)).toEqual([4000, 3001, 3001]);
		expect(h.replace).not.toHaveBeenCalled();
		expect(h.spawn).toHaveBeenCalledOnce();
		expect(h.status()).toMatchObject({ state: "starting" });
	});

	it("retains non-Windows orphan replacement after the configured port changes", async () => {
		const h = setup("linux");
		h.setLockPid(42);
		h.setMarker(JSON.stringify({ pid: 42, port: 4000, startedAt: "2023-11-14T22:13:20.000Z" }));
		h.readProcessStartMs.mockResolvedValue(1_699_999_992_000);
		await h.start();
		expect(h.readProcessStartMs).toHaveBeenCalledWith(42);
		expect(h.kill).toHaveBeenCalledWith(-42, "SIGTERM");
		expect(h.spawn).toHaveBeenCalledOnce();
	});

	it("finishes replacing a live daemon after a different run-file port times out", async () => {
		const h = setup("win32");
		h.setMarker(JSON.stringify({ pid: 42, port: 3001, owner: "app", appRunId: "previous-app" }));
		h.inspect.mockImplementation(async (_launch, probe) => {
			await probe!(4000, "healthz");
			return null;
		});
		h.direct.mockImplementation((deps) => resolveDaemonFromPort(deps!));
		let serving = true;
		h.replace.mockImplementation(async () => { serving = false; });
		h.probe.mockImplementation((port, endpoint, onTimeout) => port === 4000
			? new Promise((resolve) => { setTimeout(() => { onTimeout?.(); resolve(null); }, 2_000); })
			: Promise.resolve(serving
				? { status: endpoint === "healthz" ? "ok" : "ready", service: "agent-orchestrator-daemon", pid: 42, workingDirectory: "/owned/data", startupWorkingDirectory: "/owned/app" }
				: null));
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2_000);
		await starting;
		expect(h.replace).toHaveBeenCalledOnce();
		expect(h.spawn).toHaveBeenCalledOnce();
		expect(h.status()).toMatchObject({ state: "starting" });
	});

	it("restarts a crashed child through the actual startup path", async () => {
		const h = setup();
		await h.start();
		h.crash();
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn).toHaveBeenCalledTimes(2);
	});

	it.each(["stop", "restart", "quit"] as const)("invalidates an exit-classification read on %s", async (action) => {
		const h = setup();
		await h.start();
		const held = deferred<string>();
		h.read.mockImplementationOnce(() => held.promise);
		h.crash();
		await h[action]();
		const starts = h.spawn.mock.calls.length;
		held.resolve(JSON.stringify({ pid: 42, port: 3001 }));
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(starts);
	});

	it.each(["stop", "restart", "quit"] as const)("invalidates a timer read on %s", async (action) => {
		const h = setup();
		await h.start();
		h.crash();
		await vi.advanceTimersByTimeAsync(0);
		const held = deferred<string>();
		h.read.mockImplementationOnce(() => held.promise);
		await vi.advanceTimersByTimeAsync(1000);
		await h[action]();
		const starts = h.spawn.mock.calls.length;
		held.resolve(JSON.stringify({ pid: 42, port: 3001 }));
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn).toHaveBeenCalledTimes(starts);
	});

	it("does not resurrect after stop while stale-marker removal is in flight", async () => {
		const h = setup();
		await h.start();
		const held = deferred<void>();
		h.unlink.mockImplementationOnce(() => held.promise);
		h.planDaemonSpawnIsolation.mockImplementationOnce(async () => { await held.promise; return { kind: "unchanged", reason: "disabled" }; });
		h.crash();
		await vi.advanceTimersByTimeAsync(1000);
		h.stop();
		held.resolve();
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.unlink).not.toHaveBeenCalled();
		expect(h.status()).toEqual({ state: "stopped" });
	});

	it("records the observed exit and the restart decision before respawning", async () => {
		const h = setup();
		await h.start();
		h.crash(null, "SIGBUS");
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn).toHaveBeenCalledTimes(2);
		const calls = h.lifecycleLog.mock.calls;
		const exitIndex = calls.findIndex(([event]) => event === "daemon_exit");
		const decisionIndex = calls.findIndex(([event]) => event === "daemon_restart_decision");
		expect(calls[exitIndex][1]).toMatchObject({ daemonPid: 42, code: null, signal: "SIGBUS", current: true, requestedStop: false });
		expect(calls[decisionIndex][1]).toMatchObject({
			daemonPid: 42, signal: "SIGBUS", runFilePresent: true, runFilePid: 42,
			cause: "ungraceful_exit", decision: "restart", attempt: 1, delayMs: 1000,
		});
		const decisionOrder = h.lifecycleLog.mock.invocationCallOrder[decisionIndex];
		expect(decisionOrder).toBeLessThan(h.spawn.mock.invocationCallOrder[1]);
		const respawn = calls.findIndex(([event, fields], index) => index > decisionIndex && event === "daemon_spawn" && fields.trigger === "auto_restart");
		expect(calls[respawn][1]).toMatchObject({ crashedPid: 42 });
		expect(h.lifecycleLog.mock.invocationCallOrder[respawn]).toBeLessThan(h.spawn.mock.invocationCallOrder[1]);
	});

	it("spawns through the isolation plan and records it", async () => {
		const h = setup();
		h.planDaemonSpawnIsolation.mockResolvedValueOnce({
			kind: "scope", unit: "ao-daemon-1-x", slice: "app-ao.slice",
			launch: { command: "/usr/bin/systemd-run", args: ["--user", "--scope", "--", "/owned/ao"], cwd: "/owned/data", source: "override", shell: false },
		});
		await h.start();
		expect(h.spawn.mock.calls[0][0]).toBe("/usr/bin/systemd-run");
		expect(h.spawn.mock.calls[0][1]).toEqual(["--user", "--scope", "--", "/owned/ao"]);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_spawn", expect.objectContaining({ isolation: "scope", scopeUnit: "ao-daemon-1-x" }));
		expect(h.applyDaemonOomScoreAdj).not.toHaveBeenCalled();
		h.planDaemonSpawnIsolation.mockResolvedValueOnce({ kind: "oom_score_adj", reason: "user_manager_unavailable", adjustment: 300 });
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn.mock.calls[1][0]).toBe("/owned/ao");
		expect(h.applyDaemonOomScoreAdj).toHaveBeenCalledWith(43, 300);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_spawned", expect.objectContaining({ daemonPid: 43, oomScoreAdj: 300 }));
	});

	it("opens no keep-alive log descriptor when a stop lands during isolation planning", async () => {
		const h = setup();
		h.env.AO_KEEP_DAEMON = "1";
		const held = deferred<unknown>();
		h.planDaemonSpawnIsolation.mockImplementationOnce(() => held.promise);
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.planDaemonSpawnIsolation).toHaveBeenCalledTimes(1);
		h.stop();
		held.resolve({ kind: "unchanged", reason: "disabled" });
		await starting;
		expect(h.openSync).not.toHaveBeenCalled();
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("does not spawn from a normal start when quit proceeds during isolation planning", async () => {
		const h = setup();
		const held = deferred<unknown>();
		h.planDaemonSpawnIsolation.mockImplementationOnce(() => held.promise);
		const starting = h.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.planDaemonSpawnIsolation).toHaveBeenCalledTimes(1);
		h.markQuitPastPointOfNoReturn();
		held.resolve({ kind: "unchanged", reason: "disabled" });
		await starting;
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("does not respawn when a successor writes the marker during isolation planning", async () => {
		const h = setup();
		await h.start();
		const held = deferred<unknown>();
		h.planDaemonSpawnIsolation.mockImplementationOnce(() => held.promise);
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.planDaemonSpawnIsolation).toHaveBeenCalledTimes(2);
		h.setMarker(JSON.stringify({ pid: 99, port: 3001 }));
		held.resolve({ kind: "unchanged", reason: "disabled" });
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
	});

	it("retries once without the scope when a scoped launch exits before it is ready", async () => {
		const h = setup();
		const scopePlan = {
			kind: "scope", unit: "ao-daemon-1-x", slice: "app-ao.slice",
			launch: { command: "/usr/bin/systemd-run", args: ["--user", "--scope", "--", "/owned/ao"], cwd: "/owned/data", source: "override", shell: false },
		};
		h.planDaemonSpawnIsolation.mockResolvedValueOnce(scopePlan);
		await h.start();
		h.setMarker(Object.assign(new Error("missing"), { code: "ENOENT" }));
		h.crash(1, null);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.scopeLaunchFailed()).toBe(true);
		expect(h.spawn).toHaveBeenCalledTimes(2);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_restart_decision", expect.objectContaining({ code: 1, decision: "restart", cause: "scope_launch_failed", fallback: "oom_score_adj" }));
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_spawn", expect.objectContaining({ trigger: "scope_fallback" }));
		// The retry is not a scoped launch, so a second early exit is an ordinary failure.
		h.crash(1, null);
		await vi.advanceTimersByTimeAsync(5000);
		expect(h.spawn).toHaveBeenCalledTimes(2);
	});

	it("keeps an automatic restart's intent when its scoped launch falls back", async () => {
		const h = setup();
		const scopePlan = {
			kind: "scope", unit: "u", slice: "app-ao.slice",
			launch: { command: "/usr/bin/systemd-run", args: ["--", "/owned/ao"], cwd: "/owned/data", source: "override", shell: false },
		};
		await h.start();
		h.planDaemonSpawnIsolation.mockResolvedValueOnce(scopePlan);
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn).toHaveBeenCalledTimes(2);
		expect(h.spawn.mock.calls[1][0]).toBe("/usr/bin/systemd-run");
		// A successor daemon now owns running.json, so automatic recovery must decline.
		h.setMarker(JSON.stringify({ pid: 99, port: 3001 }));
		h.crash(1, null);
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_restart_decision", expect.objectContaining({ cause: "scope_launch_failed" }));
		expect(h.spawn).toHaveBeenCalledTimes(2);
	});

	it("keeps the failed launch's keep-alive choice in the scope fallback", async () => {
		const h = setup();
		h.env.AO_KEEP_DAEMON = "1";
		h.planDaemonSpawnIsolation.mockResolvedValueOnce({
			kind: "scope", unit: "u", slice: "app-ao.slice",
			launch: { command: "/usr/bin/systemd-run", args: ["--", "/owned/ao"], cwd: "/owned/data", source: "override", shell: false },
		});
		await h.start();
		expect(h.daemonEnv).toHaveBeenLastCalledWith(true);
		delete h.env.AO_KEEP_DAEMON;
		h.setMarker(Object.assign(new Error("missing"), { code: "ENOENT" }));
		h.crash(1, null);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.spawn).toHaveBeenCalledTimes(2);
		expect(h.daemonEnv).toHaveBeenLastCalledWith(true);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_spawn", expect.objectContaining({ trigger: "scope_fallback", keepAlive: true }));
	});

	it("treats a signal death of a scoped daemon as an ordinary crash", async () => {
		const h = setup();
		h.planDaemonSpawnIsolation.mockResolvedValueOnce({
			kind: "scope", unit: "u", slice: "app-ao.slice",
			launch: { command: "/usr/bin/systemd-run", args: ["--", "/owned/ao"], cwd: "/owned/data", source: "override", shell: false },
		});
		await h.start();
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.scopeLaunchFailed()).toBe(false);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_restart_decision", expect.objectContaining({ cause: "ungraceful_exit", decision: "restart" }));
	});

	it("labels a nonzero exit without a run file distinctly from a graceful one", async () => {
		const h = setup();
		await h.start();
		h.setMarker(Object.assign(new Error("missing"), { code: "ENOENT" }));
		h.crash(1, null);
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_restart_decision", expect.objectContaining({
			code: 1, decision: "no_restart", cause: "nonzero_exit_without_run_file",
		}));
	});

	it("waits for the daemon's stderr to close before reporting its exit", async () => {
		const h = setup();
		await h.start();
		h.setMarker(Object.assign(new Error("missing"), { code: "ENOENT" }));
		const stderr = Object.assign(h.children.at(-1)!.stderr, { readableEnded: false });
		h.crash(1, null);
		expect(h.status()).not.toMatchObject({ code: "exited" });
		stderr.emit("close");
		await vi.advanceTimersByTimeAsync(0);
		expect(h.status()).toMatchObject({ state: "stopped", code: "exited", exitCode: 1, exitReason: "unknown" });
	});

	it("records a graceful exit as no restart", async () => {
		const h = setup();
		await h.start();
		h.setMarker(Object.assign(new Error("missing"), { code: "ENOENT" }));
		h.crash(0, null);
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_restart_decision", expect.objectContaining({
			code: 0, runFilePresent: false, decision: "no_restart", cause: "graceful_exit",
		}));
	});

	it("records giving up once the restart window is exhausted", async () => {
		const h = setup();
		await h.start();
		for (let attempt = 0; attempt < 7; attempt++) {
			h.setMarker(JSON.stringify({ pid: h.children.at(-1)!.pid, port: 3001 }));
			h.crash(2, null);
			await vi.advanceTimersByTimeAsync(31_000);
		}
		expect(h.lifecycleLog).toHaveBeenCalledWith("daemon_restart_decision", expect.objectContaining({ decision: "give_up", cause: "ungraceful_exit" }));
	});

	it("recovers a signal crash whose marker was initially absent", async () => {
		const h = setup();
		await h.start();
		h.setMarker(Object.assign(new Error("missing"), { code: "ENOENT" }));
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn).toHaveBeenCalledTimes(2);
	});

	it.each(["removed", "successor", "malformed", "unreadable"])("stands down when the crash marker becomes %s", async (state) => {
		const h = setup();
		await h.start();
		h.crash(null, "SIGKILL");
		await vi.advanceTimersByTimeAsync(0);
		h.setMarker(state === "successor" ? JSON.stringify({ pid: 99, port: 3001 }) : state === "malformed" ? "{" : Object.assign(new Error(state), { code: state === "removed" ? "ENOENT" : "EACCES" }));
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.unlink).not.toHaveBeenCalled();
		expect(h.replace).not.toHaveBeenCalled();
	});

	it("does not treat an unreadable or malformed initial marker as missing on signal", async () => {
		for (const marker of ["{", Object.assign(new Error("denied"), { code: "EACCES" })]) {
			const h = setup();
			await h.start();
			h.setMarker(marker);
			h.crash(null, "SIGKILL");
			await vi.advanceTimersByTimeAsync(2000);
			expect(h.spawn).toHaveBeenCalledTimes(1);
		}
	});

	it("honors a graceful nonzero CLI stop", async () => {
		const h = setup();
		await h.start();
		h.setMarker(Object.assign(new Error("missing"), { code: "ENOENT" }));
		h.crash(1);
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
	});

	it("manual Start cancels a pending timer and resets the crash budget", async () => {
		const h = setup();
		await h.start();
		h.crash();
		await vi.advanceTimersByTimeAsync(0);
		await h.start();
		h.setMarker(JSON.stringify({ pid: 43, port: 3001 }));
		h.crash();
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn).toHaveBeenCalledTimes(3);
	});

	it("does not replace a successor discovered after the timer validation", async () => {
		const h = setup();
		await h.start();
		h.inspect.mockResolvedValueOnce({ status: { state: "ready", port: 3001 }, owner: "app", appRunId: "successor" });
		h.crash();
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.replace).not.toHaveBeenCalled();
	});

	it("manual Start supersedes an automatic startup awaiting I/O", async () => {
		const h = setup();
		await h.start();
		const held = deferred<void>();
		h.planDaemonSpawnIsolation.mockImplementationOnce(async () => { await held.promise; return { kind: "unchanged", reason: "disabled" }; });
		h.crash();
		await vi.advanceTimersByTimeAsync(1000);
		const manualStart = h.start();
		held.resolve();
		await manualStart;
		await vi.advanceTimersByTimeAsync(0);
		expect(h.spawn).toHaveBeenCalledTimes(2);
	});

	it("uses the full bounded backoff through repeated actual child exits", async () => {
		const h = setup();
		await h.start();
		for (const delay of [1000, 2000, 4000, 8000, 16000, 30000]) {
			h.setMarker(JSON.stringify({ pid: h.children.at(-1)!.pid, port: 3001 }));
			h.crash();
			const count = h.spawn.mock.calls.length;
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(h.spawn).toHaveBeenCalledTimes(count);
			await vi.advanceTimersByTimeAsync(1);
			expect(h.spawn).toHaveBeenCalledTimes(count + 1);
		}
		h.setMarker(JSON.stringify({ pid: h.children.at(-1)!.pid, port: 3001 }));
		h.crash();
		await vi.advanceTimersByTimeAsync(30000);
		expect(h.spawn).toHaveBeenCalledTimes(7);
	});

	it("never replaces a direct-probe successor", async () => {
		const h = setup();
		await h.start();
		h.direct.mockResolvedValueOnce({ state: "ready", port: 3001 });
		h.crash();
		await vi.advanceTimersByTimeAsync(1000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.replace).not.toHaveBeenCalled();
	});

	it("revalidates the marker after asynchronous startup preparation", async () => {
		const h = setup();
		await h.start();
		const held = deferred<void>();
		h.planDaemonSpawnIsolation.mockImplementationOnce(async () => { await held.promise; return { kind: "unchanged", reason: "disabled" }; });
		h.crash();
		await vi.advanceTimersByTimeAsync(1000);
		h.setMarker(JSON.stringify({ pid: 99, port: 3001 }));
		held.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.unlink).not.toHaveBeenCalled();
	});

	it.each(["stop", "restart", "quit"] as const)("invalidates the final pre-spawn read on %s", async (action) => {
		const h = setup();
		await h.start();
		const held = deferred<string>();
		h.planDaemonSpawnIsolation.mockImplementationOnce(async () => { h.read.mockImplementationOnce(() => held.promise); return { kind: "unchanged", reason: "disabled" }; });
		h.crash();
		await vi.advanceTimersByTimeAsync(1000);
		await h[action]();
		const count = h.spawn.mock.calls.length;
		held.resolve(JSON.stringify({ pid: 42, port: 3001 }));
		await vi.advanceTimersByTimeAsync(0);
		expect(h.spawn).toHaveBeenCalledTimes(count);
	});

	it("status polling after a crash does not take over a successor", async () => {
		const h = setup();
		await h.start();
		h.crash();
		await vi.advanceTimersByTimeAsync(0);
		h.inspect.mockResolvedValue({ status: { state: "ready", port: 3001, pid: 99 }, owner: "app", appRunId: "successor" });
		h.setMarker(JSON.stringify({ pid: 99, port: 3001 }));
		await h.refresh();
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.replace).not.toHaveBeenCalled();
		expect(h.status()).toEqual({ state: "ready", port: 3001, pid: 99 });
	});

	it("automatic runtime rejection recovery after a crash does not take over a successor", async () => {
		const h = setup();
		await h.start();
		h.crash();
		await vi.advanceTimersByTimeAsync(0);
		h.setMarker(JSON.stringify({ pid: 99, port: 3001 }));
		h.rejectRuntime();
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.replace).not.toHaveBeenCalled();
	});

	it("preserves normal startup takeover before any owned child has crashed", async () => {
		const h = setup();
		h.inspect.mockResolvedValue({ status: { state: "ready", port: 3001, pid: 99 }, owner: "app", appRunId: "previous-launch" });
		await h.refresh();
		expect(h.replace).toHaveBeenCalledTimes(1);
		expect(h.spawn).toHaveBeenCalledTimes(1);
	});

	it("disposes the dead child's supervisor reconnect loop before classifying its exit", async () => {
		const h = setup();
		await h.start();
		const held = deferred<string>();
		h.read.mockImplementationOnce(() => held.promise);
		h.crash();
		expect(h.supervisorDisposed).toHaveBeenCalledTimes(1);
		held.resolve(JSON.stringify({ pid: 99, port: 3001 }));
		await vi.advanceTimersByTimeAsync(2000);
		expect(h.spawn).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ name: "inherited persistent", inherit: true, owner: "persistent", initialEnv: undefined, nextEnv: undefined, keep: true },
		{ name: "inherited headless", inherit: true, owner: undefined, initialEnv: undefined, nextEnv: undefined, keep: true },
		{ name: "environment-selected persistent", inherit: false, owner: undefined, initialEnv: "1", nextEnv: "1", keep: true },
		{ name: "ordinary app-owned", inherit: false, owner: undefined, initialEnv: undefined, nextEnv: undefined, keep: false },
		{ name: "persistent after its environment flag is removed", inherit: false, owner: undefined, initialEnv: "1", nextEnv: undefined, keep: true },
		{ name: "app-owned after its environment flag is enabled", inherit: false, owner: undefined, initialEnv: undefined, nextEnv: "1", keep: false },
	])("preserves captured $name launch mode through automatic recovery", async ({ inherit, owner, initialEnv, nextEnv, keep }) => {
		const h = setup();
		h.env.AO_KEEP_DAEMON = initialEnv;
		if (inherit) h.inspect.mockResolvedValueOnce({ status: { state: "ready", port: 3001, pid: 99 }, owner, appRunId: "previous-launch" });
		await h.start();
		h.setMarker(JSON.stringify({ pid: 42, port: 3001, startedAt: new Date().toISOString() }));
		await vi.advanceTimersByTimeAsync(100);
		h.env.AO_KEEP_DAEMON = nextEnv;
		h.crash();
		await vi.advanceTimersByTimeAsync(1000);
		h.setMarker(JSON.stringify({ pid: 43, port: 3001, startedAt: new Date().toISOString() }));
		await vi.advanceTimersByTimeAsync(100);
		expect(h.spawn).toHaveBeenCalledTimes(2);
		expect(h.daemonEnv.mock.calls.map(([value]) => value)).toEqual([keep, keep]);
		for (const [, , options] of h.spawn.mock.calls) {
			expect(options.env.AO_OWNER).toBe(keep ? "persistent" : "app");
			expect(options.stdio).toEqual(keep ? ["pipe", 73, 73] : "pipe");
		}
		for (const child of h.children) expect(child.unref).toHaveBeenCalledTimes(keep ? 1 : 0);
		expect(h.establishSupervisorLink).toHaveBeenCalledTimes(keep ? 0 : 2);
	});
});
