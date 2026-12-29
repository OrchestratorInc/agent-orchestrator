// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimPreviewServer, inspectStateRecord, readProcessInfo, stopRecordedPreviews } from "./web-capture.mjs";

const children = [];
let ownerDir;
let otherDir;
let stateDir;

async function startProcess(cwd, args) {
	const child = spawn(process.execPath, args, { cwd, stdio: "ignore" });
	children.push(child);
	await once(child, "spawn");
	if (process.platform !== "win32") await expect.poll(() => readProcessInfo(child.pid)?.argv.length).toBeGreaterThan(0);
	return child;
}

function startFakePreview(cwd) {
	mkdirSync(path.join(cwd, "scripts"), { recursive: true });
	writeFileSync(path.join(cwd, "scripts", "web-capture.mjs"), "setInterval(() => {}, 1000);\n");
	return startProcess(cwd, ["./scripts/web-capture.mjs", "--serve"]);
}

function isAlive(child) {
	return child.exitCode === null && child.signalCode === null;
}

function writeRecord(name, record) {
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(path.join(stateDir, name), JSON.stringify({ frontendDir: ownerDir, ...record }));
}

describe.skipIf(process.platform === "win32")("web preview ownership", () => {
	beforeEach(() => {
		ownerDir = mkdtempSync(path.join(tmpdir(), "ao-web-preview-owner-"));
		otherDir = mkdtempSync(path.join(tmpdir(), "ao-web-preview-other-"));
		stateDir = path.join(ownerDir, ".web-preview");
	});

	afterEach(() => {
		for (const child of children.splice(0)) if (isAlive(child)) child.kill("SIGKILL");
		rmSync(ownerDir, { recursive: true, force: true });
		rmSync(otherDir, { recursive: true, force: true });
	});

	it("stops the recorded preview running in this worktree and removes its record", async () => {
		const child = await startFakePreview(ownerDir);
		writeRecord("server.json", { kind: "serve", pid: child.pid, url: "http://127.0.0.1:5999" });
		const exited = once(child, "exit");

		const result = await stopRecordedPreviews({ stateDir, ownerDir });

		await exited;
		expect(child.signalCode).toBe("SIGTERM");
		expect(result.stopped).toEqual([{ file: "server.json", pid: child.pid, url: "http://127.0.0.1:5999" }]);
		expect(existsSync(path.join(stateDir, "server.json"))).toBe(false);
	});

	it("never signals a live process that belongs to another worktree", async () => {
		const foreign = await startFakePreview(otherDir);
		writeRecord("capture-1.json", { kind: "capture", pid: foreign.pid });

		const exactArgv = process.platform === "linux";
		expect(inspectStateRecord({ pid: foreign.pid, frontendDir: ownerDir }, ownerDir)).toBe(exactArgv ? "stale" : "unverified");
		const result = await stopRecordedPreviews({ stateDir, ownerDir });

		expect(result.stopped).toEqual([]);
		expect(isAlive(foreign)).toBe(true);
		expect(existsSync(path.join(stateDir, "capture-1.json"))).toBe(!exactArgv);
	});

	it("never signals a process here that only mentions the script name", async () => {
		const bystander = await startProcess(ownerDir, ["-e", "setInterval(() => {}, 1000)", "scripts/web-capture.mjs"]);
		writeRecord("server.json", { kind: "serve", pid: bystander.pid });

		const result = await stopRecordedPreviews({ stateDir, ownerDir });

		expect(result.stopped).toEqual([]);
		expect(isAlive(bystander)).toBe(true);
	});

	it.each([
		["a preview loaded after an --import hook", ["--import", "./hook.mjs", "./scripts/web-capture.mjs"]],
		["eval code that imports the preview module", ["--import", "./scripts/web-capture.mjs", "-e", "setInterval(() => {}, 1000)"]],
		["eval code that names the preview script", ["-e", 'import("./scripts/web-capture.mjs")']],
	])("keeps the record and never signals %s", async (_label, args) => {
		mkdirSync(path.join(ownerDir, "scripts"), { recursive: true });
		writeFileSync(path.join(ownerDir, "scripts", "web-capture.mjs"), "setInterval(() => {}, 1000);\n");
		writeFileSync(path.join(ownerDir, "hook.mjs"), "");
		const child = await startProcess(ownerDir, args);
		writeRecord("server.json", { kind: "serve", pid: child.pid });

		const result = await stopRecordedPreviews({ stateDir, ownerDir });

		expect(result.unverified.map((entry) => entry.pid)).toEqual([child.pid]);
		expect(isAlive(child)).toBe(true);
		expect(existsSync(path.join(stateDir, "server.json"))).toBe(true);
	});

	it.each([
		["a directory", (prefix) => mkdirSync(prefix)],
		["a file", (prefix) => writeFileSync(prefix, "")],
	])("treats a macOS argv split at a space after %s named web-capture.mjs as unverified", async (_label, makePrefix) => {
		const child = await startProcess(ownerDir, ["-e", "setInterval(() => {}, 1000)"]);
		const prefix = path.join(otherDir, "web-capture.mjs");
		makePrefix(prefix);
		const record = { kind: "serve", pid: child.pid, frontendDir: ownerDir };
		const splitAtSpace = () => ({ argv: ["node", prefix, "copy/frontend/scripts/web-capture.mjs", "--serve"], cwd: ownerDir, exactArgv: false });

		expect(inspectStateRecord(record, ownerDir, splitAtSpace)).toBe("unverified");
	});

	it("stops a preview launched from the repo root after it moves into frontend/", async () => {
		mkdirSync(path.join(ownerDir, "scripts"), { recursive: true });
		writeFileSync(
			path.join(ownerDir, "scripts", "web-capture.mjs"),
			`process.chdir(${JSON.stringify(ownerDir)});\nsetInterval(() => {}, 1000);\n`,
		);
		const launchCwd = path.dirname(ownerDir);
		const child = await startProcess(launchCwd, [`${path.basename(ownerDir)}/scripts/web-capture.mjs`, "--serve"]);
		await expect.poll(() => readProcessInfo(child.pid)?.cwd && realpathSync(readProcessInfo(child.pid).cwd)).toBe(realpathSync(ownerDir));
		writeRecord("server.json", { kind: "serve", pid: child.pid, launchCwd });
		const exited = once(child, "exit");

		const result = await stopRecordedPreviews({ stateDir, ownerDir });

		await exited;
		expect(result.stopped.map((entry) => entry.pid)).toEqual([child.pid]);
	});

	it("drops records whose process has exited, and garbage records", async () => {
		const gone = await startFakePreview(ownerDir);
		gone.kill("SIGKILL");
		await once(gone, "exit");
		writeRecord("server.json", { kind: "serve", pid: gone.pid });
		writeFileSync(path.join(stateDir, "capture-2.json"), "not json");

		const result = await stopRecordedPreviews({ stateDir, ownerDir });

		expect(result.stopped).toEqual([]);
		expect(result.stale).toHaveLength(2);
		expect(existsSync(path.join(stateDir, "server.json"))).toBe(false);
		expect(existsSync(path.join(stateDir, "capture-2.json"))).toBe(false);
	});

	it("leaves a live process and its record alone when ownership cannot be verified", async () => {
		const child = await startFakePreview(ownerDir);
		writeRecord("server.json", { kind: "serve", pid: child.pid });

		const result = await stopRecordedPreviews({ stateDir, ownerDir, inspect: () => null });

		expect(result.unverified.map((entry) => entry.pid)).toEqual([child.pid]);
		expect(isAlive(child)).toBe(true);
		expect(existsSync(path.join(stateDir, "server.json"))).toBe(true);
	});

	it("reuses this worktree's running server and replaces a stale record", async () => {
		const running = await startFakePreview(ownerDir);
		writeRecord("server.json", { kind: "serve", pid: running.pid, url: "http://127.0.0.1:5998", port: 5998 });
		const mine = { kind: "serve", pid: process.pid, frontendDir: ownerDir };

		const reuse = await claimPreviewServer(mine, { stateDir, ownerDir, timeoutMs: 1_000 });
		expect(reuse.existing).toMatchObject({ pid: running.pid, url: "http://127.0.0.1:5998" });

		running.kill("SIGKILL");
		await once(running, "exit");
		const claim = await claimPreviewServer(mine, { stateDir, ownerDir, timeoutMs: 1_000 });
		expect(claim.file).toBe(path.join(stateDir, "server.json"));
		expect(JSON.parse(readFileSync(claim.file, "utf8")).pid).toBe(process.pid);
	});
});
