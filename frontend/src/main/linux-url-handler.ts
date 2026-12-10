// Keeps Orchestrator the handler for its own links on Linux: ao-app:// (the
// browser's return from Orchestrator Cloud sign-in, billing returns) and ao://
// (session links). Runs on every start of a packaged Linux build.
//
// On Linux a browser opens such a link with xdg-open, which launches the app a
// desktop entry names. Two things broke that for AppImage users:
// - An AppImage runs from a temporary mount (/tmp/.mount_XXXXXX) whose name
//   changes on every launch, and the app recorded that path as its own
//   (app-state.json), so `ao start` registered it. After the next restart the
//   entry named a file that no longer existed: xdg-open found the entry, could
//   not launch it, and opened the browser instead, a blank window, and sign-in
//   never finished (seen 2026-12-09 on Omarchy after an overnight update).
// - Electron's setAsDefaultProtocolClient names a desktop file an AppImage
//   never installs, so it cannot register an AppImage at all.
//
// So the app writes its own user-level entry, pointing at the stable path (the
// .AppImage file, or the installed binary), and makes it the default for both
// schemes whenever that is not already so. The entry has the name `ao start`
// writes (backend/internal/cli/start.go linuxDesktopEntryName), so the two
// converge on one entry instead of competing.
//
// A URL handler is OS integration metadata, not AO state: freedesktop.org
// puts desktop entries under XDG_DATA_HOME, as `ao start` does.

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const LINUX_URL_HANDLER_ENTRY = "agent-orchestrator-ao-app.desktop";
export const LINUX_URL_SCHEMES = ["ao-app", "ao"] as const;

export type LinuxUrlHandlerStatus = "registered" | "unchanged" | "skipped" | "failed";

export interface LinuxUrlHandlerResult {
	status: LinuxUrlHandlerStatus;
	/** Why it was skipped or failed; never a path. */
	reason?: "temporary_path" | "no_home" | "xdg_mime_missing" | "write_failed" | "not_default";
}

export interface LinuxUrlHandlerDeps {
	env: Record<string, string | undefined>;
	execPath: string;
	homeDir: string;
	fileExists: (file: string) => Promise<boolean>;
	readFile: (file: string) => Promise<string | null>;
	/** Writes the whole file, readable by everyone (desktop entries must be). */
	writeFile: (file: string, contents: string) => Promise<void>;
	/** Runs a command; rejects with code ENOENT when it is not installed. */
	run: (command: string, args: string[]) => Promise<{ code: number; stdout: string }>;
}

/** Whether a path lies inside a mounted AppImage, which changes on every launch. */
export function isAppImageMountPath(file: string): boolean {
	return /(^|\/)\.mount_[^/]+\//.test(file);
}

/**
 * The path that launches this app across restarts: the .AppImage file when it
 * runs as one, else the installed binary. Null when only a temporary mount
 * path is known, which must never be registered.
 */
export async function stableLinuxAppPath(
	env: Record<string, string | undefined>,
	execPath: string,
	fileExists: (file: string) => Promise<boolean>,
): Promise<string | null> {
	const appImage = env.APPIMAGE?.trim();
	if (appImage && path.isAbsolute(appImage) && !isAppImageMountPath(appImage) && (await fileExists(appImage))) {
		return appImage;
	}
	if (!path.isAbsolute(execPath) || isAppImageMountPath(execPath)) return null;
	return execPath;
}

/** Exec= quoting per the Desktop Entry spec, matching `ao start`'s desktopExecPath. */
export function desktopExecPath(appPath: string): string {
	const escaped = appPath
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/`/g, "\\`")
		.replace(/\$/g, "\\$")
		.replace(/%/g, "%%");
	return `"${escaped}"`;
}

export function linuxUrlHandlerEntry(appPath: string): string {
	return [
		"[Desktop Entry]",
		"Type=Application",
		"Name=Orchestrator",
		`Exec=${desktopExecPath(appPath)} %u`,
		"Terminal=false",
		"NoDisplay=true",
		`MimeType=${LINUX_URL_SCHEMES.map((scheme) => `x-scheme-handler/${scheme};`).join("")}`,
		"",
	].join("\n");
}

function applicationsDir(env: Record<string, string | undefined>, homeDir: string): string | null {
	const dataHome = env.XDG_DATA_HOME?.trim();
	if (dataHome && path.isAbsolute(dataHome)) return path.join(dataHome, "applications");
	if (!homeDir || !path.isAbsolute(homeDir)) return null;
	return path.join(homeDir, ".local", "share", "applications");
}

async function defaultHandler(deps: LinuxUrlHandlerDeps, scheme: string): Promise<string> {
	const result = await deps.run("xdg-mime", ["query", "default", `x-scheme-handler/${scheme}`]);
	return result.code === 0 ? result.stdout.trim() : "";
}

function isMissingCommand(error: unknown): boolean {
	return (error as { code?: unknown } | null)?.code === "ENOENT";
}

/**
 * Writes the entry when it is missing or names another path, and makes it the
 * default handler for each scheme it is not yet the default for. Never throws.
 */
export async function ensureLinuxUrlHandler(deps: LinuxUrlHandlerDeps): Promise<LinuxUrlHandlerResult> {
	const appPath = await stableLinuxAppPath(deps.env, deps.execPath, deps.fileExists);
	if (!appPath) return { status: "skipped", reason: "temporary_path" };
	const directory = applicationsDir(deps.env, deps.homeDir);
	if (!directory) return { status: "skipped", reason: "no_home" };

	const target = path.join(directory, LINUX_URL_HANDLER_ENTRY);
	const entry = linuxUrlHandlerEntry(appPath);
	let changed = false;
	try {
		if ((await deps.readFile(target)) !== entry) {
			await deps.writeFile(target, entry);
			changed = true;
		}
	} catch {
		return { status: "failed", reason: "write_failed" };
	}

	try {
		if (changed) {
			// Refreshes the MIME cache some launchers read; optional, so a missing tool is fine.
			await deps.run("update-desktop-database", [directory]).catch(() => undefined);
		}
		for (const scheme of LINUX_URL_SCHEMES) {
			if ((await defaultHandler(deps, scheme)) === LINUX_URL_HANDLER_ENTRY) continue;
			await deps.run("xdg-mime", ["default", LINUX_URL_HANDLER_ENTRY, `x-scheme-handler/${scheme}`]);
			changed = true;
		}
		for (const scheme of LINUX_URL_SCHEMES) {
			if ((await defaultHandler(deps, scheme)) !== LINUX_URL_HANDLER_ENTRY) {
				return { status: "failed", reason: "not_default" };
			}
		}
	} catch (error) {
		return { status: "failed", reason: isMissingCommand(error) ? "xdg_mime_missing" : "not_default" };
	}
	return { status: changed ? "registered" : "unchanged" };
}

/**
 * The environment for xdg-mime and update-desktop-database: this process's,
 * without the library overrides an AppImage's launcher may set for the app's
 * own bundled libraries, which system tools (gio, kreadconfig) must not load.
 */
export function systemToolEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	if (!env.APPDIR) return env;
	const { LD_LIBRARY_PATH: _libraryPath, LD_PRELOAD: _preload, ...rest } = env;
	return rest;
}

/** The real dependencies, for main.ts. */
export async function nodeLinuxUrlHandlerDeps(): Promise<LinuxUrlHandlerDeps> {
	const toolEnv = systemToolEnv(process.env);
	return {
		env: process.env,
		execPath: process.execPath,
		homeDir: os.homedir(),
		fileExists: async (file) => {
			try {
				await access(file, constants.F_OK);
				return true;
			} catch {
				return false;
			}
		},
		readFile: async (file) => {
			try {
				return await readFile(file, "utf8");
			} catch (error) {
				if ((error as { code?: unknown }).code === "ENOENT") return null;
				throw error;
			}
		},
		writeFile: async (file, contents) => {
			await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
			const temporary = `${file}.tmp-${process.pid}`;
			await writeFile(temporary, contents, { mode: 0o644 });
			await chmod(temporary, 0o644);
			await rename(temporary, file);
		},
		run: (command, args) =>
			new Promise((resolve, reject) => {
				execFile(command, args, { env: toolEnv, timeout: 10_000, windowsHide: true }, (error, stdout) => {
					if (error && (error as { code?: unknown }).code === "ENOENT") {
						reject(error);
						return;
					}
					const code = error ? (typeof (error as { code?: unknown }).code === "number" ? Number((error as { code?: unknown }).code) : 1) : 0;
					resolve({ code, stdout: String(stdout ?? "") });
				});
			}),
	};
}
