// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { daemonClient, daemonDestination, desktopProfile, permittedPageRequest, previewOrigin, readEndpoint } from "./local-security";

import { scriptApproval } from "./script-approval";

const scratch: string[] = [];
function home() {
	const root = mkdtempSync(join(tmpdir(), "local-security-"));
	scratch.push(root);
	return root;
}
afterEach(() => {
	vi.unstubAllGlobals();
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("isolates preview content, the desktop origin and non-local redirects", () => {
	expect(daemonDestination("ws://127.0.0.1:8421/terminal", 8421)).toBe(true);
	expect(daemonDestination("http://127.0.0.1:8421/api/v1/sessions", 8421, true)).toBe(false);
	expect(previewOrigin("http://localhost:8263/app", 8421)).toBe("http://localhost:8263");
	expect(previewOrigin("http://localhost:8421/api/v1/sessions", 8421)).toBeUndefined();
	for (const url of ["file:///a", "https://blocked.invalid", "http://127.0.0.1.blocked.invalid:8421", "http://user@127.0.0.1:8421"]) {
		expect(daemonDestination(url, 8421)).toBe(false);
		expect(previewOrigin(url, 8421)).toBeUndefined();
	}
});

it("purges only the known legacy queue on repeat migration", () => {
	const dir = home();
	const { profile } = desktopProfile(undefined, dir);
	const queue = join(profile, "sentry", "queue");
	const original = join(dir, ".ao", "electron", "sentry", "queue");
	for (const path of [queue, original]) mkdirSync(path, { recursive: true });
	writeFileSync(join(profile, "history"), "fixture");
	for (let i = 0; i < 2; i++) desktopProfile(undefined, dir);
	expect(existsSync(queue)).toBe(false);
	expect(existsSync(original)).toBe(true);
	expect(existsSync(join(profile, "history"))).toBe(true);
	expect(() => desktopProfile(join(dir, ".ao"), dir)).toThrow();
	expect(() => desktopProfile(join(dir, ".ao", "electron"), dir)).toThrow();
});

it("passes the discovery secret only to the verified API port", async () => {
	const file = join(home(), "running.json");
	const localToken = "e".repeat(64);
	writeFileSync(file, JSON.stringify({ pid: process.pid, port: 8421, localToken }), { mode: 0o600 });
	const send = vi.fn(async () => new Response());
	vi.stubGlobal("fetch", send);
	const request = daemonClient(file);
	await expect(request("http://127.0.0.1:8123/")).rejects.toThrow();
	await expect(request("http://blocked.invalid:8421/")).rejects.toThrow();
	await request("http://127.0.0.1:8421/healthz");
	expect(send).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:8421/healthz", { redirect: "error", headers: new Headers({ "X-AO-Local-Token": localToken }) });
	if (process.platform === "win32") return;
	symlinkSync(file, file + "-link");
	expect(readEndpoint(file + "-link")).toBeUndefined();
	chmodSync(file, 0o644);
	expect(readEndpoint(file)).toBeUndefined();
});


it("binds approval to the project, ordered scripts, symlinks and environment", () => {
	const input = { id: "p", path: "/repo", postCreate: ["a", "b"], preRemove: ["c"], symlinks: ["d"], env: { Z: "z", A: "a" } };
	const accepted = scriptApproval(input);
	expect(scriptApproval({ ...input, env: { A: "a", Z: "z" } }).digest).toBe(accepted.digest);
	for (const change of [{ id: "q" }, { path: "/other" }, { postCreate: ["b", "a"] }, { preRemove: [] }, { symlinks: ["e"] }, { env: { A: "b", Z: "z" } }]) {
		expect(scriptApproval({ ...input, ...change }).digest).not.toBe(accepted.digest);
	}
	expect(() => scriptApproval({ ...input, postCreate: ["cmd\0hidden"] })).toThrow();
	expect(scriptApproval({ ...input, preRemove: ["cmd\u202ehidden"] }).detail).toContain("\\u202e");
});


it("keeps a renderer iframe on the document or artifact files of its own session", () => {
	const base = "http://127.0.0.1:8421/api/v1/sessions/";
	const page = base + "p/artifact-files/index.html";
	expect(permittedPageRequest(base + "p/artifact-files/style.css", page)).toBe(true);
	expect(permittedPageRequest(base + "other/artifact-files/secret", page)).toBe(false);
	expect(permittedPageRequest(base + "p", page)).toBe(false);
	expect(permittedPageRequest(base + "p/artifact-files/index.html", "about:blank")).toBe(false);
});
