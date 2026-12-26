import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildPilotUpdate, checkPilotUpdate, isPilotMode, pilotDir, relaunchArgs, startPilotInstall, type PilotUpdateDeps } from "./pilot-updater";

function deps(run: PilotUpdateDeps["run"], env: NodeJS.ProcessEnv = {}): PilotUpdateDeps {
	return { env: { AO_QUEUE_WORKER_CONFIG: "/c.json", AO_PILOT_HOST_ID: "pc", AO_DATA_DIR: "/d", ...env }, platform: "linux",
		execPath: "/home/u/.ao/task-pilot/desktop/app/ao", pid: 4242, run };
}

describe("pilot updater", () => {
	it("needs both pilot settings", () => {
		expect(isPilotMode({ AO_QUEUE_WORKER_CONFIG: "x", AO_PILOT_HOST_ID: "pc" })).toBe(true);
		expect(isPilotMode({ AO_QUEUE_WORKER_CONFIG: "x" })).toBe(false);
	});
	it("finds the pilot folder above the app folder, or from AO_PILOT_DIR", () => {
		expect(pilotDir(deps(async () => ""))).toBe(path.resolve("/home/u/.ao/task-pilot"));
		expect(pilotDir(deps(async () => "", { AO_PILOT_DIR: "/p" }))).toContain("p");
	});
	it("maps the check answer", async () => {
		const d = deps(async () => JSON.stringify({ current: "aaa", target: "bbb", newer: true, message: "m" }));
		expect(await checkPilotUpdate(d)).toEqual({ current: "aaa", target: "bbb", newer: true, message: "m" });
		await expect(checkPilotUpdate(deps(async () => "{}"))).rejects.toThrow("unexpected");
	});
	it("builds with the GUI flag", async () => {
		const calls: string[][] = [];
		const d = deps(async (_f, a) => { calls.push(a); return JSON.stringify({ target: "bbb", alreadyCurrent: false }); });
		expect(await buildPilotUpdate(d)).toEqual({ target: "bbb", alreadyCurrent: false });
		expect(calls[0]).toContain("--gui");
	});
	it("writes only allowed settings and never a session variable to the helper", async () => {
		const seen: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
		const d = deps(async (_f, args, env) => { seen.push({ args, env }); return ""; },
			{ AO_SESSION_ID: "s", AO_SHELL_TERMINAL: "1", AO_AUTH_TOKEN: "secret", AO_PORT: "9" });
		await startPilotInstall(d);
		expect(seen.map((s) => s.args[1])).toEqual(["relaunch", "apply"]);
		expect(seen[1].args).toContain("--detach");
		const flat = seen[0].args.join(" ");
		expect(flat).toContain("AO_DATA_DIR=/d");
		expect(flat).toContain("AO_PORT=9");
		expect(flat).not.toContain("secret");
		for (const s of seen) {
			expect(s.env.AO_SESSION_ID).toBeUndefined();
			expect(s.env.AO_SHELL_TERMINAL).toBeUndefined();
		}
		expect(relaunchArgs(d)).toContain("4242");
	});
	it("does not start apply when relaunch fails", async () => {
		const calls: string[] = [];
		const d = deps(async (_f, a) => { calls.push(a[1]); if (a[1] === "relaunch") throw new Error("no"); return ""; });
		await expect(startPilotInstall(d)).rejects.toThrow("no");
		expect(calls).toEqual(["relaunch"]);
	});
});
