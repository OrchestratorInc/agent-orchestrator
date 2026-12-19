// @vitest-environment node
import { describe, expect, it } from "vitest";
import { startsDaemonBeforeAppReady } from "./early-daemon-start";

describe("startsDaemonBeforeAppReady", () => {
	it("starts early on Linux", () => {
		expect(startsDaemonBeforeAppReady({ platform: "linux", isPackaged: true, inApplicationsFolder: () => false })).toBe(true);
	});

	it("starts early on macOS from /Applications", () => {
		expect(startsDaemonBeforeAppReady({ platform: "darwin", isPackaged: true, inApplicationsFolder: () => true })).toBe(true);
	});

	it("waits for the relocation check on a packaged macOS build outside /Applications", () => {
		expect(startsDaemonBeforeAppReady({ platform: "darwin", isPackaged: true, inApplicationsFolder: () => false })).toBe(false);
	});

	it("starts early on a macOS dev build, which never relocates", () => {
		let asked = false;
		const early = startsDaemonBeforeAppReady({
			platform: "darwin",
			isPackaged: false,
			inApplicationsFolder: () => {
				asked = true;
				return false;
			},
		});
		expect(early).toBe(true);
		expect(asked).toBe(false);
	});

	it("keeps Windows on the ready path", () => {
		expect(startsDaemonBeforeAppReady({ platform: "win32", isPackaged: true, inApplicationsFolder: () => true })).toBe(false);
	});
});
