import { buildEnvironment } from "./build-environment.mjs";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, mkdtempSync, rmSync, renameSync } from "node:fs";
import path from "node:path";

function npm(...args) {
	const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], { stdio: "inherit", env: buildEnvironment() });
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!existsSync("node_modules/.package-lock.json")) npm("ci", "--ignore-scripts", "--no-audit", "--no-fund");
const dist = path.resolve("node_modules/electron/dist");
if (!existsSync(dist)) {
	const { zip } = await import("./electron-archive.mjs");
	const { extract } = await import("@electron-internal/extract-zip");
	const stage = mkdtempSync(dist + "-");
	try {
		await extract(zip, { dir: stage });
		renameSync(stage, dist);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}
if (readFileSync(path.join(dist, "version"), "utf8").trim() !== JSON.parse(readFileSync("package.json", "utf8")).devDependencies.electron) throw new Error("Stale Electron runtime. Reinstall dependencies with npm ci --ignore-scripts and run dev:warm.");
npm("run", "build:daemon");
npm("run", "build:desktop");
