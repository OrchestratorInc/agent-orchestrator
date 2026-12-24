// Keeps an AppImage the Linux handler for ao-app:// and ao://; see "Writes outside ~/.ao" in AGENTS.md.

import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const LINUX_URL_HANDLER_ENTRY = "agent-orchestrator-ao-app.desktop";
export const LINUX_URL_SCHEMES = ["ao-app", "ao"] as const;

export type LinuxUrlHandlerStatus = "registered" | "unchanged" | "removed_stale" | "skipped" | "failed";

export interface LinuxUrlHandlerResult {
	status: LinuxUrlHandlerStatus;
	reason?: "not_appimage" | "unsafe_path" | "no_home" | "xdg_mime_missing" | "write_failed" | "not_default";
}

export interface LinuxUrlHandlerDeps {
	env: Record<string, string | undefined>;
	execPath: string;
	homeDir: string;
	fileExists: (file: string) => Promise<boolean>;
	readFile: (file: string) => Promise<string | null>;
	writeFile: (file: string, contents: string) => Promise<void>;
	removeFile: (file: string) => Promise<void>;
	/** Rejects with code ENOENT when the command is not installed. */
	run: (command: string, args: string[]) => Promise<{ code: number; stdout: string }>;
}

export function isAppImageMountPath(file: string): boolean {
	return /(^|\/)\.mount_[^/]+\//.test(file);
}

/**
 * The .AppImage file this process runs from, or null when it is not an AppImage.
 * APPIMAGE alone is not enough: another AppImage's launcher passes it on to
 * anything it starts, so the executable must also sit inside a mount.
 */
export function runningAppImagePath(
	env: Record<string, string | undefined>,
	execPath: string,
	exists: (file: string) => boolean = existsSync,
): string | null {
	if (!isAppImageMountPath(execPath)) return null;
	const appImage = env.APPIMAGE?.trim();
	if (!appImage || !path.isAbsolute(appImage) || isAppImageMountPath(appImage) || !exists(appImage)) return null;
	return appImage;
}

/** Whether this process is a packaged Linux AppImage, which registers its own link handler. */
export function isLinuxAppImage(platform: NodeJS.Platform = process.platform, isPackaged = true): boolean {
	return platform === "linux" && isPackaged && runningAppImagePath(process.env, process.execPath) !== null;
}

// No Exec line holds a control character, and GLib checks the program exists before it
// un-escapes %%, so it ignores an entry whose path has a %.
const UNSAFE_EXEC_PATH = /[\u0000-\u001f\u007f%]/;
const NEEDS_EXEC_QUOTES = /[ \t\n"'`\\$<>~|&;*?#()%]/;

/**
 * Exec= quoting per the Desktop Entry spec, in its two layers: the quoting
 * rule escapes " ` $ \ inside the double quotes, then the string rule escapes
 * every backslash again (so a literal $ is \\$ and a backslash is \\\\).
 * Matches `ao start`'s desktopExecPath.
 * Quotes only a path that needs them: xdg-open on Hyprland reads them as part of the file name.
 */
export function desktopExecPath(appPath: string): string {
	if (!NEEDS_EXEC_QUOTES.test(appPath)) return appPath;
	const quoted = appPath.replace(/[\\"`$]/g, (c) => `\\${c}`);
	const stringEscaped = quoted.replace(/\\/g, "\\\\");
	return `"${stringEscaped.replace(/%/g, "%%")}"`;
}

/** Reverses desktopExecPath for an Exec line this module wrote; null for anything else. */
export function execPathFromEntry(entry: string): string | null {
	const line = entry.split("\n").find((l) => l.startsWith("Exec="));
	const plain = line?.match(/^Exec=(\/[^ ]*) %u$/);
	if (plain) return plain[1];
	const match = line?.match(/^Exec="(.*)" %u$/);
	if (!match) return null;
	const unstrung = match[1].replace(/%%/g, "%").replace(/\\\\/g, "\\");
	return unstrung.replace(/\\([\\"`$])/g, "$1");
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

function isOurEntry(entry: string): boolean {
	const lines = entry.split("\n");
	return (
		lines[0] === "[Desktop Entry]" &&
		lines.includes("Name=Orchestrator") &&
		lines.includes("NoDisplay=true") &&
		lines.some((l) => l.startsWith("MimeType=") && l.includes("x-scheme-handler/ao-app;"))
	);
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
 * An AppImage writes the entry when it is missing or names another path, and
 * makes it the default for each scheme. Any other build (deb/rpm) keeps the
 * package's own registration and only removes an entry of ours whose
 * executable is gone (a deleted AppImage, an uninstalled package). Never throws.
 */
export async function ensureLinuxUrlHandler(deps: LinuxUrlHandlerDeps): Promise<LinuxUrlHandlerResult> {
	const directory = applicationsDir(deps.env, deps.homeDir);
	if (!directory) return { status: "skipped", reason: "no_home" };
	const target = path.join(directory, LINUX_URL_HANDLER_ENTRY);
	const appImage = runningAppImagePath(deps.env, deps.execPath, () => true);
	const appImageExists = appImage ? await deps.fileExists(appImage) : false;

	if (!appImage || !appImageExists) {
		try {
			const existing = await deps.readFile(target);
			const stalePath = existing && isOurEntry(existing) ? execPathFromEntry(existing) : null;
			if (stalePath && !(await deps.fileExists(stalePath))) {
				await deps.removeFile(target);
				return { status: "removed_stale" };
			}
		} catch {
			return { status: "failed", reason: "write_failed" };
		}
		return { status: "skipped", reason: "not_appimage" };
	}
	if (UNSAFE_EXEC_PATH.test(appImage)) return { status: "skipped", reason: "unsafe_path" };

	const entry = linuxUrlHandlerEntry(appImage);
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
		if (changed) await deps.run("update-desktop-database", [directory]).catch(() => undefined);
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

/** This process's environment without the library overrides an AppImage launcher sets, which system tools must not load. */
export function systemToolEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	if (!env.APPDIR) return env;
	const { LD_LIBRARY_PATH: _libraryPath, LD_PRELOAD: _preload, ...rest } = env;
	return rest;
}

/** Writes through a temporary file, world-readable (0644) like `ao start`, and removes the temporary file on failure. */
export async function writeEntryFile(file: string, contents: string): Promise<void> {
	await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
	const temporary = `${file}.tmp-${process.pid}`;
	try {
		await writeFile(temporary, contents, { mode: 0o644 });
		await chmod(temporary, 0o644);
		await rename(temporary, file);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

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
		writeFile: writeEntryFile,
		removeFile: (file) => rm(file, { force: true }),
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
