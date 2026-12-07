// @vitest-environment node
import { spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LINUX_RELAUNCH_WATCHDOG_SCRIPT,
	acknowledgeUpdateRelaunch,
	armLinuxRelaunchWatchdog,
	cancelLinuxRelaunchWatchdog,
	consumeUpdateRelaunchFailure,
	recordLinuxRelaunchDestination,
	watchdogImageFilePath,
} from "./update-relaunch-watchdog";

let stateDir: string;
const restartDir = () => path.join(stateDir, "update-restart");
const file = (name: string) => path.join(restartDir(), name);
const hostPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

function stubLinux(): () => void {
	Object.defineProperty(process, "platform", { value: "linux" });
	return () => Object.defineProperty(process, "platform", hostPlatform);
}

function stubPlatform(platform: NodeJS.Platform): () => void {
	Object.defineProperty(process, "platform", { value: platform });
	return () => Object.defineProperty(process, "platform", hostPlatform);
}

function fakeChild(): ChildProcess {
	return { on: vi.fn(), unref: vi.fn() } as unknown as ChildProcess;
}

function arm(overrides: Partial<Parameters<typeof armLinuxRelaunchWatchdog>[0]> = {}) {
	return armLinuxRelaunchWatchdog({
		stateDir,
		version: "1.2.3",
		appImage: "/home/me/Applications/agent-orchestrator.AppImage",
		oldPid: 4321,
		now: 1_000,
		spawnProcess: (() => fakeChild()) as (
			command: string,
			args: readonly string[],
			options: SpawnOptions,
		) => ChildProcess,
		...overrides,
	});
}

type ScriptRun = {
	oldPid: string;
	fallback: string;
	version?: string;
	env?: NodeJS.ProcessEnv;
};

function runScript(run: ScriptRun) {
	return spawnSync(
		"/bin/sh",
		[
			"-c",
			LINUX_RELAUNCH_WATCHDOG_SCRIPT,
			"ao-update-watchdog",
			run.oldPid,
			file("relaunch-ack.json"),
			file("relaunch-failure.json"),
			file("relaunch-watchdog.json"),
			file("relaunch-image"),
			run.fallback,
			file("relaunch-attempted"),
			file("relaunch-cancel"),
			run.version ?? "2.0.0",
		],
		{
			encoding: "utf8",
			env: {
				...process.env,
				AO_WATCHDOG_OLD_POLLS: "2",
				AO_WATCHDOG_ACK_POLLS: "2",
				AO_WATCHDOG_RELAUNCH_POLLS: "2",
				...run.env,
			},
		},
	);
}

function writeExecutable(name: string, body: string): string {
	const target = path.join(stateDir, name);
	writeFileSync(target, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return target;
}

beforeEach(() => {
	stateDir = mkdtempSync(path.join(os.tmpdir(), "ao-relaunch-watchdog-"));
	mkdirSync(restartDir(), { recursive: true });
});
afterEach(() => {
	Object.defineProperty(process, "platform", hostPlatform);
	rmSync(stateDir, { recursive: true, force: true });
});

describe("armLinuxRelaunchWatchdog", () => {
	it("does nothing outside Linux", () => {
		const restore = stubPlatform("darwin");
		try {
			const spawnProcess = vi.fn(() => fakeChild());
			expect(arm({ spawnProcess })).toBe(false);
			expect(spawnProcess).not.toHaveBeenCalled();
			expect(existsSync(file("relaunch-watchdog.json"))).toBe(false);
		} finally {
			restore();
		}
	});

	it("records the pending attempt and starts a detached shell watchdog", () => {
		const restore = stubLinux();
		const spawnProcess = vi.fn((_command: string, _args: readonly string[], _options: SpawnOptions) => fakeChild());
		try {
			expect(arm({ spawnProcess })).toBe(true);
			const record = JSON.parse(readFileSync(file("relaunch-watchdog.json"), "utf8"));
			expect(record).toMatchObject({
				version: "1.2.3",
				appImage: "/home/me/Applications/agent-orchestrator.AppImage",
				oldPid: 4321,
				startedAt: 1_000,
			});
			expect(spawnProcess).toHaveBeenCalledTimes(1);
			const [command, args, options] = spawnProcess.mock.calls[0];
			expect(command).toBe("/bin/sh");
			expect(args[0]).toBe("-c");
			expect(args[1]).toBe(LINUX_RELAUNCH_WATCHDOG_SCRIPT);
			expect(args).toContain("1.2.3");
			expect(options).toMatchObject({ detached: true, stdio: "ignore" });
		} finally {
			restore();
		}
	});

	it("clears a stale acknowledgement so an old success cannot certify a new attempt", () => {
		const restore = stubLinux();
		try {
			writeFileSync(file("relaunch-ack.json"), "9.9.9\n");
			expect(arm()).toBe(true);
			expect(existsSync(file("relaunch-ack.json"))).toBe(false);
		} finally {
			restore();
		}
	});

	it("removes the pending record when the spawn throws synchronously", () => {
		const restore = stubLinux();
		try {
			const spawnProcess = vi.fn(() => {
				throw new Error("no /bin/sh");
			});
			expect(arm({ spawnProcess })).toBe(false);
			expect(existsSync(file("relaunch-watchdog.json"))).toBe(false);
		} finally {
			restore();
		}
	});

	it("treats an unremovable stale marker as a failed arm", () => {
		if (typeof process.getuid === "function" && process.getuid() === 0) return;
		const restore = stubLinux();
		const dir = restartDir();
		writeFileSync(file("relaunch-ack.json"), "stale\n");
		chmodSync(dir, 0o555);
		try {
			const spawnProcess = vi.fn(() => fakeChild());
			let result: boolean | undefined;
			expect(() => {
				result = arm({ spawnProcess });
			}).not.toThrow();
			expect(result).toBe(false);
			expect(spawnProcess).not.toHaveBeenCalled();
		} finally {
			chmodSync(dir, 0o755);
			restore();
		}
	});
});

describe("acknowledgeUpdateRelaunch", () => {
	it("acknowledges only the version the watchdog is waiting for", () => {
		const restore = stubLinux();
		try {
			arm();
			expect(acknowledgeUpdateRelaunch({ stateDir, version: "9.9.9" })).toBe(false);
			expect(existsSync(file("relaunch-watchdog.json"))).toBe(true);
			expect(acknowledgeUpdateRelaunch({ stateDir, version: "1.2.3" })).toBe(true);
			expect(existsSync(file("relaunch-watchdog.json"))).toBe(false);
			expect(readFileSync(file("relaunch-ack.json"), "utf8")).toBe("1.2.3\n");
		} finally {
			restore();
		}
	});

	it("is a no-op for an ordinary launch", () => {
		expect(acknowledgeUpdateRelaunch({ stateDir, version: "1.2.3" })).toBe(false);
		expect(existsSync(file("relaunch-ack.json"))).toBe(false);
	});
});

describe("consumeUpdateRelaunchFailure", () => {
	it("returns the failed version and clears every stale marker", () => {
		writeFileSync(file("relaunch-failure.json"), "2.0.0\n");
		writeFileSync(file("relaunch-watchdog.json"), "{}");
		writeFileSync(file("relaunch-ack.json"), "2.0.0\n");
		writeFileSync(file("relaunch-image"), "/install/New.AppImage");
		writeFileSync(file("relaunch-attempted"), "");
		writeFileSync(file("relaunch-flag.json"), "{}");
		writeFileSync(path.join(stateDir, "staged-update.json"), "{}");

		expect(consumeUpdateRelaunchFailure(stateDir)).toEqual({ version: "2.0.0" });
		for (const name of [
			"relaunch-failure.json",
			"relaunch-watchdog.json",
			"relaunch-ack.json",
			"relaunch-image",
			"relaunch-attempted",
			"relaunch-flag.json",
		]) {
			expect(existsSync(file(name))).toBe(false);
		}
		expect(existsSync(path.join(stateDir, "staged-update.json"))).toBe(false);
		// One-shot: a second read sees nothing.
		expect(consumeUpdateRelaunchFailure(stateDir)).toBeUndefined();
	});

	it("leaves state alone when there was no failure", () => {
		writeFileSync(file("relaunch-watchdog.json"), "{}");
		writeFileSync(file("relaunch-flag.json"), "{}");
		expect(consumeUpdateRelaunchFailure(stateDir)).toBeUndefined();
		expect(existsSync(file("relaunch-watchdog.json"))).toBe(true);
		expect(existsSync(file("relaunch-flag.json"))).toBe(true);
	});
});

describe("cancelLinuxRelaunchWatchdog", () => {
	it("signals the script to stop and drops the pending attempt", () => {
		const restore = stubLinux();
		try {
			arm();
			cancelLinuxRelaunchWatchdog(stateDir);
			expect(readFileSync(file("relaunch-cancel"), "utf8")).toBe("cancel\n");
			expect(existsSync(file("relaunch-watchdog.json"))).toBe(false);
			expect(existsSync(file("relaunch-ack.json"))).toBe(false);
		} finally {
			restore();
		}
	});
});

describe("recordLinuxRelaunchDestination", () => {
	it("writes the path electron-updater installed to", () => {
		const target = watchdogImageFilePath(stateDir);
		recordLinuxRelaunchDestination(target, "/install/Agent Orchestrator-2.0.0.AppImage");
		expect(readFileSync(target, "utf8")).toBe("/install/Agent Orchestrator-2.0.0.AppImage");
	});
});

describe.skipIf(process.platform === "win32")("Linux relaunch watchdog script", () => {
	it("succeeds once the updated app writes its acknowledgement", () => {
		writeFileSync(file("relaunch-ack.json"), "2.0.0\n");
		const result = runScript({ oldPid: "2147483647", fallback: "/nonexistent/AppImage" });
		expect(result.status).toBe(0);
		expect(existsSync(file("relaunch-ack.json"))).toBe(false);
		expect(existsSync(file("relaunch-failure.json"))).toBe(false);
	});

	it("relaunches the installed image when electron-updater's spawn never started it", () => {
		const ack = file("relaunch-ack.json");
		const target = writeExecutable("fake.AppImage", `printf '2.0.0\\n' > '${ack}'`);
		const result = runScript({
			oldPid: "2147483647",
			fallback: target,
			env: { AO_WATCHDOG_ACK_POLLS: "2", AO_WATCHDOG_RELAUNCH_POLLS: "40" },
		});
		expect(result.status).toBe(0);
		expect(existsSync(file("relaunch-failure.json"))).toBe(false);
		expect(existsSync(file("relaunch-attempted"))).toBe(false);
	});

	it("writes a one-shot failure when the replacement never acknowledges", () => {
		const target = writeExecutable("noop.AppImage", "exit 0");
		const result = runScript({ oldPid: "2147483647", fallback: target, version: "2.0.0" });
		expect(result.status).toBe(1);
		expect(readFileSync(file("relaunch-failure.json"), "utf8")).toBe("2.0.0\n");
		expect(existsSync(file("relaunch-watchdog.json"))).toBe(false);
		expect(existsSync(file("relaunch-attempted"))).toBe(false);
	});

	it("exits without failing when the old process never quit", () => {
		const result = runScript({ oldPid: String(process.pid), fallback: "/nonexistent/AppImage" });
		expect(result.status).toBe(0);
		expect(existsSync(file("relaunch-failure.json"))).toBe(false);
	});

	it("honours a cancellation marker", () => {
		writeFileSync(file("relaunch-cancel"), "cancel\n");
		const result = runScript({ oldPid: String(process.pid), fallback: "/nonexistent/AppImage" });
		expect(result.status).toBe(0);
		expect(existsSync(file("relaunch-failure.json"))).toBe(false);
	});
});
