// @vitest-environment node
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonOutputForwarder, defaultDaemonLogLevel } from "./daemon-output-log";
import { createDesktopLogWriter, initializeDesktopLog } from "./desktop-log";

// Windows reports no separate owner, group and other permission bits.
const posix = process.platform !== "win32";
const dirs: string[] = [];
const dataDir = () => { const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-log-test-")); dirs.push(dir); return dir; };
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe("desktop.log", () => {
	it("writes private log entries under the data directory", () => {
		const dir = dataDir(); const write = createDesktopLogWriter(dir);
		write("warn", ["problem %s", "details", { reason: 1 }]);
		expect(readFileSync(path.join(dir, "desktop.log"), "utf8")).toContain("[warn] problem details { reason: 1 }");
		if (posix) expect(statSync(path.join(dir, "desktop.log")).mode & 0o777).toBe(0o600);
	});
	it("caps entries at 5 MiB and keeps exactly one backup", () => {
		const dir = dataDir(); const write = createDesktopLogWriter(dir);
		write("log", ["x".repeat(6 * 1024 * 1024)]);
		expect(statSync(path.join(dir, "desktop.log")).size).toBe(5 * 1024 * 1024);
		write("warn", ["second"]); write("error", ["y".repeat(6 * 1024 * 1024)]);
		expect(readdirSync(dir).sort()).toEqual(["desktop.log", "desktop.log.1"]);
		expect(readFileSync(path.join(dir, "desktop.log.1"), "utf8")).toContain("second");
		for (const file of readdirSync(dir)) {
			expect(statSync(path.join(dir, file)).size).toBeLessThanOrEqual(5 * 1024 * 1024);
			if (posix) expect(statSync(path.join(dir, file)).mode & 0o777).toBe(0o600);
		}
	});
	it("rotates an existing full log and tightens existing permissions", () => {
		const dir = dataDir(); const file = path.join(dir, "desktop.log");
		writeFileSync(file, Buffer.alloc(5 * 1024 * 1024)); chmodSync(file, 0o644);
		createDesktopLogWriter(dir)("log", ["next"]);
		if (posix) expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600);
		expect(readFileSync(file, "utf8")).toContain("next");
	});
	it("records console output and uncaught errors while retaining the original console", () => {
		const dir = dataDir();
		const originals = ["log", "warn", "error"].map((level) => vi.spyOn(console, level as "log").mockImplementation(() => undefined));
		const on = vi.spyOn(process, "on").mockReturnValue(process);
		initializeDesktopLog(dir);
		console.log("hello"); console.warn("warning"); console.error(new Error("failure"));
		const listener = on.mock.calls.find(([event]) => event === "uncaughtExceptionMonitor")?.[1];
		expect(listener).toBeDefined(); listener?.(new Error("uncaught"));
		const text = readFileSync(path.join(dir, "desktop.log"), "utf8");
		for (const word of ["hello", "warning", "failure", "uncaught"]) expect(text).toContain(word);
		for (const original of originals) expect(original).toHaveBeenCalledOnce();
	});
});
describe("daemon output in desktop.log", () => {
	const forward = (chunks: string[]) => {
		const logged: string[] = [];
		const forwarder = createDaemonOutputForwarder((text) => logged.push(text));
		for (const chunk of chunks) forwarder.write(chunk);
		forwarder.flush();
		return logged;
	};
	const slog = (level: string) => `time=2026-12-18T10:00:00.000+05:30 level=${level} msg="x"\n`;
	it("leaves every daemon log line to daemon.log", () => {
		const out = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "DEBUG-2", "INFO+2"].map(slog).join("");
		expect(forward([out.slice(0, 50), out.slice(50)])).toEqual([]);
	});
	it("keeps every line of a panic split across chunks", () => {
		const logged = forward([slog("DEBUG") + "panic: boom\n\ngorout", "ine 1 [running]:\nmain.main()\r\n", "\tmain.go:5"]);
		expect(logged.join("\n")).toBe("panic: boom\ngoroutine 1 [running]:\nmain.main()\n\tmain.go:5");
	});
	it("defaults packaged daemons to info and source runs to trace unless a level is set", () => {
		expect(defaultDaemonLogLevel({ isPackaged: true, env: {} })).toBe("info");
		expect(defaultDaemonLogLevel({ isPackaged: false, env: {} })).toBe("trace");
		expect(defaultDaemonLogLevel({ isPackaged: true, env: { AO_LOG_LEVEL: "debug" } })).toBeUndefined();
		expect(defaultDaemonLogLevel({ isPackaged: true, env: {}, shellEnv: { AO_LOG_LEVEL: "warn" } })).toBeUndefined();
	});
});
