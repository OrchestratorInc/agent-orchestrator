import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Windows lets a user make a symbolic link only with Developer Mode or an admin
// shell. Every other system can. Tests that need a link skip when this is false,
// so they still run on Linux and macOS.
export const canSymlink = (() => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ao-link-check-"));
	try {
		writeFileSync(path.join(dir, "target"), "");
		symlinkSync(path.join(dir, "target"), path.join(dir, "link"));
		return true;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
})();
