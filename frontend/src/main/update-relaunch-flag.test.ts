// @vitest-environment node
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { watchAppImageRelaunch } from "./linux-update-relaunch";
import { claimDesktopInstance, consumeUpdateRelaunchFlag, markUpdateRelaunch } from "./update-relaunch-flag";

let root: string;
const markerFile = (dir: string) => path.join(dir, "update-restart", "relaunch-flag.json");

beforeEach(async () => {
	root = await mkdtemp(path.join(os.tmpdir(), "ao-relaunch-flag-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("returns true once for a genuine post-update relaunch of the same version", async () => {
	await markUpdateRelaunch({ stateDir: root, version: "1.2.3", pid: 100, now: 1_000 });
	const first = await consumeUpdateRelaunchFlag({ stateDir: root, version: "1.2.3", pid: 200, now: 2_000 });
	expect(first).toBe(true);
	// Consumed: a subsequent normal launch reads false.
	const second = await consumeUpdateRelaunchFlag({ stateDir: root, version: "1.2.3", pid: 200, now: 2_000 });
	expect(second).toBe(false);
});

it("does not publish an abandoned AppImage marker over a later restart", async () => {
	const controller = new AbortController();
	const abandoned = markUpdateRelaunch({ stateDir: root, version: "2.0.0", appImage: true, signal: controller.signal });
	controller.abort();
	const refused = expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
	const active = await markUpdateRelaunch({ stateDir: root, version: "3.0.0", appImage: true });
	await refused;
	expect(await readFile(active.file, "utf8")).toBe(active.contents);
});

it("returns false when the relaunched build reports a different version", async () => {
	await markUpdateRelaunch({ stateDir: root, version: "1.2.3", pid: 100, now: 1_000 });
	expect(await consumeUpdateRelaunchFlag({ stateDir: root, version: "1.2.2", pid: 200, now: 2_000 })).toBe(false);
});

it("returns false and consumes a marker older than its lifetime", async () => {
	await markUpdateRelaunch({ stateDir: root, version: "1.2.3", pid: 100, now: 0 });
	const stale = 31 * 60_000;
	expect(await consumeUpdateRelaunchFlag({ stateDir: root, version: "1.2.3", pid: 200, now: stale })).toBe(false);
	await expect(readFile(markerFile(root), "utf8")).rejects.toThrow();
});

it("returns false when there is no marker", async () => {
	expect(await consumeUpdateRelaunchFlag({ stateDir: root, version: "1.2.3", pid: 200, now: 2_000 })).toBe(false);
});

it("never throws on a marker that is not a JSON object", async () => {
	for (const contents of ["null", "42", '"oops"', "{ truncated", ""]) {
		await mkdir(path.join(root, "update-restart"), { recursive: true });
		await writeFile(markerFile(root), contents);
		await expect(consumeUpdateRelaunchFlag({ stateDir: root, version: "1.2.3", pid: 200, now: 2_000 })).resolves.toBe(
			false,
		);
		await expect(readFile(markerFile(root), "utf8")).rejects.toThrow();
	}
});

it.skipIf(process.platform !== "linux")("rejects a late AppImage retry without consuming a newer attempt", async () => {
	const options = { stateDir: root, version: "2.0.0", appImage: true, now: Date.now() };
	const runFile = path.join(root, "running.json");
	const first = await markUpdateRelaunch(options);
	const next = await markUpdateRelaunch(options);
	try {
		const lock = vi.fn(() => true);
		vi.stubEnv("AO_APPIMAGE_RETRY", first.contents);
		expect(claimDesktopInstance(runFile, lock)).toBe(false);
		expect(lock).not.toHaveBeenCalled();
		vi.stubEnv("AO_APPIMAGE_RETRY", next.contents);
		expect(claimDesktopInstance(runFile, lock)).toBe(true);
		expect(process.env.AO_APPIMAGE_RETRY).toBeUndefined();
		expect(await consumeUpdateRelaunchFlag(options)).toBe(true);
		vi.stubEnv("AO_APPIMAGE_RETRY", next.contents);
		expect(claimDesktopInstance(runFile, lock)).toBe(false);
	} finally {
		vi.unstubAllEnvs();
	}
});

it.skipIf(process.platform !== "linux")("retries the installed image only while its own restart is unacknowledged", async () => {
	const image = path.join(root, "A new 'build'.AppImage");
	const marker = await markUpdateRelaunch({ stateDir: path.relative(process.cwd(), root), version: "2.0.0", appImage: true });
	const launches = path.join(root, "launches");
	await writeFile(image, `#!/bin/sh
echo "$APPIMAGE_SILENT_INSTALL" >> "${launches}"
rm "${marker.file}"
`, { mode: 0o755 });
	const digest = createHash("sha512").update(await readFile(image)).digest("base64");
	const retry = watchAppImageRelaunch(image, marker, digest, 0.25);
	assert(retry?.stdin);
	await new Promise(resolve => setTimeout(resolve, 400));
	await expect(readFile(launches)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await consumeUpdateRelaunchFlag({ stateDir: root, version: "1.0.0" })).toBe(false);
	retry.stdin.end();
	await once(retry, "exit");
	const next = await markUpdateRelaunch({ stateDir: root, version: "3.0.0" });
	const stale = watchAppImageRelaunch(image, marker, digest, 0.25);
	assert(stale?.stdin);
	stale.stdin.end();
	await once(stale, "exit");
	expect(await readFile(launches, "utf8")).toBe("true\n");
	expect(await readFile(next.file, "utf8")).toBe(next.contents);
});
