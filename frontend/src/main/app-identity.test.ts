// @vitest-environment node
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DISPLAY_NAME, appDisplayName, appIconPath } from "./app-identity";

describe("appDisplayName", () => {
	it("keeps the packaged name even when a dev name is in the environment", () => {
		expect(appDisplayName(true, { AO_DEV_APP_NAME: "Orchestrator Dev · 788" })).toBe(APP_DISPLAY_NAME);
	});

	it("names dev runs Orchestrator Dev, with the worktree suffix when Forge provides one", () => {
		expect(appDisplayName(false, {})).toBe("Orchestrator Dev");
		expect(appDisplayName(false, { AO_DEV_APP_NAME: "Orchestrator Dev · 788" })).toBe("Orchestrator Dev · 788");
	});
});

describe("appIconPath", () => {
	const base = { mainDir: "/repo/frontend/.vite/build", resourcesPath: "/App.app/Contents/Resources", exists: () => true };

	it("uses the DEV icon only for unpackaged runs", () => {
		expect(appIconPath({ ...base, packaged: false, platform: "darwin" })).toBe(path.join("/repo/frontend/assets/icon-dev.png"));
		expect(appIconPath({ ...base, packaged: true, platform: "darwin" })).toBe(path.join(base.resourcesPath, "icon.png"));
		expect(appIconPath({ ...base, packaged: true, platform: "win32" })).toBe(path.join(base.resourcesPath, "icon.ico"));
	});
});
