// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "ao-release-telemetry-"));
	dirs.push(root);
	mkdirSync(join(root, "frontend/scripts"), { recursive: true });
	mkdirSync(join(root, "backend"));
	mkdirSync(join(root, "bin"));
	writeFileSync(join(root, "frontend/package.json"), JSON.stringify({ version: "1.2.3-rc.1" }));
	writeFileSync(join(root, "backend/go.mod"), "module example.com/test\ngo 1.27.4\n");
	for (const file of ["build-daemon.mjs", "go-version.mjs", "verify-release-telemetry.mjs"]) {
		copyFileSync(resolve("scripts", file), join(root, "frontend/scripts", file));
	}
	const go = join(root, "bin/go");
	writeFileSync(go, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("go version go1.27.4 darwin/arm64"); process.exit(0); }
fs.appendFileSync(process.env.BUILD_LOG, JSON.stringify(args) + "\\n");
const out = args[args.indexOf("-o") + 1]; fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, args.join(" "));
`, { mode: 0o755 });
	return { root, env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, BUILD_LOG: join(root, "build.log"), AO_RELEASE_POSTHOG_KEY: "" } };
}

// The fake Go executable uses a POSIX shebang. Windows checks real builds in CI.
it.skipIf(process.platform === "win32").each([false, true])("injects release flags only when credentials are supplied: %s", (release) => {
	const { root, env } = fixture();
	env.AO_RELEASE_POSTHOG_KEY = release ? "phc_test_release" : "";
	const result = spawnSync(process.execPath, [join(root, "frontend/scripts/build-daemon.mjs")], { env, encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
	const flags = readFileSync(join(root, "build.log"), "utf8");
	expect(flags.includes(".servePostHogKey=phc_test_release")).toBe(release);
	expect(flags.includes(".officialBuild=true")).toBe(release);
});
it.skipIf(process.platform === "win32")("never stamps a dev daemon as official even with a release key in the shell", () => {
	const { root, env } = fixture();
	env.AO_RELEASE_POSTHOG_KEY = "phc_test_release";
	const result = spawnSync(process.execPath, [join(root, "frontend/scripts/build-daemon.mjs"), "--dev"], { env, encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
	expect(readFileSync(join(root, "build.log"), "utf8")).not.toContain(".officialBuild=true");
});
it("release verification fails without credentials and checks all compiled surfaces", () => {
	const { root, env } = fixture();
	const script = join(root, "frontend/scripts/verify-release-telemetry.mjs");
	expect(spawnSync(process.execPath, [script], { env }).status).not.toBe(0);
	env.AO_RELEASE_POSTHOG_KEY = "phc_test_release";
	for (const file of [process.platform === "win32" ? "daemon/ao.exe" : "daemon/ao", ".vite/build/main.js", ".vite/renderer/main_window/assets/index.js"]) {
		const target = join(root, "frontend", file);
		mkdirSync(resolve(target, ".."), { recursive: true });
		writeFileSync(target, env.AO_RELEASE_POSTHOG_KEY);
	}
	expect(spawnSync(process.execPath, [script], { env }).status).toBe(0);
	writeFileSync(join(root, "frontend/.vite/build/main.js"), "no credentials");
	expect(spawnSync(process.execPath, [script], { env }).status).not.toBe(0);
});
