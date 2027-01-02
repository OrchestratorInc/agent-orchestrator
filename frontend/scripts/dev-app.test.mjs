// @vitest-environment node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "vitest";
import { brandDevAppBundle, devAppName, devProcesses, stopProcesses } from "./dev-app.mjs";

describe("devAppName", () => {
	test("adds the worktree number so parallel dev apps can be told apart", () => {
		assert.equal(devAppName("/Users/me/.ao/data/worktrees/agent-orchestrator/agent-orchestrator-787/agent-orchestrator"), "Orchestrator Dev · 787");
		assert.equal(devAppName("/Users/me/.ao/data/worktrees/agent-orchestrator-472"), "Orchestrator Dev · 472");
		assert.equal(devAppName("/Users/me/code/agent-orchestrator"), "Orchestrator Dev");
	});
});

describe("devProcesses", () => {
	const frontend = "/w/agent-orchestrator-788/agent-orchestrator/frontend";
	const electron = `${frontend}/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`;
	const ps = [
		`  101 ${electron} ${frontend}`,
		`  102 ${frontend}/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer) --type=renderer`,
		`  103 /opt/homebrew/bin/node ${frontend}/node_modules/.bin/electron-forge start`,
		`  104 /opt/homebrew/bin/node ${frontend}/node_modules/@electron-forge/cli/dist/electron-forge-start.js`,
		`  201 /w/agent-orchestrator-787/agent-orchestrator/frontend/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /w/agent-orchestrator-787/agent-orchestrator/frontend`,
		`  202 /opt/homebrew/bin/node /w/agent-orchestrator-787/agent-orchestrator/frontend/node_modules/.bin/electron-forge start`,
		"  301 /Applications/Agent Orchestrator.app/Contents/MacOS/agent-orchestrator",
		`  302 /opt/homebrew/bin/node ${frontend}/node_modules/.bin/electron-forge package`,
		`  303 claude -p Inspect ${frontend}/node_modules/.bin/electron-forge start`,
		`  304 claude -p Inspect /opt/homebrew/bin/node ${frontend}/node_modules/.bin/electron-forge start`,
	].join("\n");

	test("finds only this checkout's Electron main process and Forge start, never other worktrees, the installed app or commands that mention Forge", () => {
		assert.deepEqual(devProcesses(ps, frontend, "darwin"), { electron: [101], forge: [103, 104] });
	});

	test("matches Forge start in a checkout path with spaces", () => {
		const spaced = "/tmp/ao work/frontend";
		const lines = [`  401 /opt/homebrew/bin/node ${spaced}/node_modules/.bin/electron-forge start`, `  402 /opt/homebrew/bin/node ${spaced}/node_modules/.bin/electron-forge package`].join("\n");
		assert.deepEqual(devProcesses(lines, spaced, "darwin"), { electron: [], forge: [401] });
	});
});

describe("stopProcesses", () => {
	function fakeProcesses(exitOnTerm) {
		const alive = new Set([1, 2]);
		const signals = [];
		let clock = 0;
		return {
			signals,
			options: {
				kill: (pid, signal) => {
					signals.push(`${pid}:${signal}`);
					if (signal === "SIGKILL" || exitOnTerm.includes(pid)) alive.delete(pid);
				},
				isAlive: (pid) => alive.has(pid),
				sleep: async (ms) => {
					clock += ms;
				},
				now: () => clock,
			},
		};
	}

	test("quits with SIGTERM and never sends SIGKILL to a process that exits", async () => {
		const fake = fakeProcesses([1, 2]);
		const result = await stopProcesses([1, 2], { timeoutMs: 5_000, ...fake.options });
		assert.deepEqual(result, { stopped: [1, 2], killed: [] });
		assert.deepEqual(fake.signals, ["1:SIGTERM", "2:SIGTERM"]);
	});

	test("sends SIGKILL only after the timeout, only to what is still running", async () => {
		const fake = fakeProcesses([1]);
		const result = await stopProcesses([1, 2], { timeoutMs: 5_000, ...fake.options });
		assert.deepEqual(result, { stopped: [1], killed: [2] });
		assert.deepEqual(fake.signals, ["1:SIGTERM", "2:SIGTERM", "2:SIGKILL"]);
	});
});

describe("brandDevAppBundle", () => {
	test("refuses any bundle that is not a checkout's node_modules Electron", () => {
		assert.throws(
			() => brandDevAppBundle({ executablePath: "/Applications/Agent Orchestrator.app/Contents/MacOS/agent-orchestrator", name: "x", icon: "/dev/null" }),
			/refusing/,
		);
	});

	test.runIf(process.platform === "darwin")("sets the dev name and icon once and leaves an already branded bundle alone", () => {
		const root = mkdtempSync(path.join(tmpdir(), "ao-dev-app-"));
		try {
			const contents = path.join(root, "node_modules", "electron", "dist", "Electron.app", "Contents");
			mkdirSync(path.join(contents, "MacOS"), { recursive: true });
			mkdirSync(path.join(contents, "Resources"));
			const plist = path.join(contents, "Info.plist");
			spawnSync("plutil", ["-create", "xml1", plist]);
			for (const [key, value] of [["CFBundleName", "Electron"], ["CFBundleDisplayName", "Electron"], ["CFBundleIconFile", "electron.icns"]]) {
				spawnSync("plutil", ["-insert", key, "-string", value, plist]);
			}
			writeFileSync(path.join(contents, "Resources", "electron.icns"), "electron");
			const icon = path.join(root, "icon-dev.icns");
			writeFileSync(icon, "dev");
			const registered = [];
			const options = { executablePath: path.join(contents, "MacOS", "Electron"), name: "Orchestrator Dev · 788", icon, register: (bundle) => registered.push(bundle) };

			assert.equal(brandDevAppBundle(options).changed, true);
			const read = (key) => spawnSync("plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" }).stdout.trim();
			assert.equal(read("CFBundleName"), "Orchestrator Dev · 788");
			assert.equal(read("CFBundleDisplayName"), "Orchestrator Dev · 788");
			assert.equal(readFileSync(path.join(contents, "Resources", "electron.icns"), "utf8"), "dev");
			assert.equal(brandDevAppBundle(options).changed, false);
			assert.equal(registered.length, 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
