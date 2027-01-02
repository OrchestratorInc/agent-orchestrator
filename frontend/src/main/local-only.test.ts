// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: false } }));

import { readLocalOnly } from "./local-only";

it("follows the daemon's saved choice and environment, and counts an unreadable choice as on", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ao-local-only-"));
	try {
		expect(readLocalOnly({}, dir)).toBe(false);
		expect(readLocalOnly({ AO_LOCAL_ONLY: "off" }, dir)).toBe(false);
		expect(readLocalOnly({ AO_LOCAL_ONLY: "on" }, dir)).toBe(true);
		writeFileSync(path.join(dir, "local_only"), "");
		expect(readLocalOnly({ AO_LOCAL_ONLY: "off" }, dir)).toBe(true);
		expect(readLocalOnly({}, path.join(dir, "local_only", "not-a-folder"))).toBe(process.platform !== "win32");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
