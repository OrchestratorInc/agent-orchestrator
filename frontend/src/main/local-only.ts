import { app } from "electron";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDesktopDataDir } from "./telemetry-policy-file";

export function readLocalOnly(env: Record<string, string | undefined>, dataDir: string): boolean {
	if (["on", "true", "1", "yes"].includes(env.AO_LOCAL_ONLY?.trim().toLowerCase() ?? "")) return true;
	try {
		statSync(path.join(dataDir, "local_only"));
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

export const localOnly = readLocalOnly(process.env, resolveDesktopDataDir(process.env, os.homedir(), process.cwd(), app.isPackaged));

export const telemetryEnv: Record<string, string | undefined> = localOnly ? { ...process.env, AO_TELEMETRY_RENDERER: "off" } : process.env;

if (localOnly && process.platform !== "darwin") app.on("session-created", (created) => created.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:1/"));
