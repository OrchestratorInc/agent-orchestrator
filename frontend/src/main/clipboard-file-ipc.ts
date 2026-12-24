/**
 * Copies a file to the clipboard as a file, not as decoded text or a bitmap,
 * so a paste into a page (a GitHub comment box) uploads the original bytes:
 * an animated GIF stays animated.
 *
 * The bytes are written under ~/.ao first, since the clipboard holds only a
 * reference to a file on disk. Each copy replaces the previous one there.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { IpcMain, WebContents } from "electron";
import { chatImageFileName } from "./chat-image-ipc";
import { markDownloaded } from "./quarantine";

const execFileAsync = promisify(execFile);

export type ClipboardFileIpcDeps = {
	ipcMain: Pick<IpcMain, "handle">;
	trustedSender: (sender: WebContents) => boolean;
	/** The folder the copied file is kept in, under ~/.ao. */
	folder: string;
	platform: NodeJS.Platform;
	writeClipboard: (formats: Record<string, Blob>) => Promise<void>;
	/** Puts a file on the Windows clipboard as CF_HDROP, which Electron cannot write. */
	setWindowsFileClipboard?: (filePath: string) => Promise<void>;
	/** The app name a copied file's quarantine names as its downloader. */
	appName: string;
	markDownloaded?: (filePath: string, appName: string) => Promise<void>;
};

/** A folder another process left this long ago is no longer on anyone's clipboard. */
const STALE_COPY_MS = 60 * 60 * 1000;

const rawFormat = (name: string) => `electron application/osclipboard;format="${name}"`;

/** The clipboard formats that name `filePath` as a copied file on macOS and Linux. */
export function clipboardFileFormats(filePath: string, platform: NodeJS.Platform): Record<string, Blob> {
	const url = pathToFileURL(filePath).href;
	if (platform === "darwin") return { [rawFormat("public.file-url")]: new Blob([url]) };
	return {
		"text/uri-list": new Blob([`${url}\r\n`]),
		[rawFormat("x-special/gnome-copied-files")]: new Blob([`copy\n${url}`]),
	};
}

async function setWindowsFileClipboard(filePath: string): Promise<void> {
	const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	await execFileAsync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "Set-Clipboard -LiteralPath $env:AO_CLIPBOARD_FILE"], {
		env: { ...process.env, AO_CLIPBOARD_FILE: filePath },
		timeout: 15_000,
		windowsHide: true,
	});
}

export function registerClipboardFileIpc(deps: ClipboardFileIpcDeps): void {
	const setWindows = deps.setWindowsFileClipboard ?? setWindowsFileClipboard;
	const mark = deps.markDownloaded ?? markDownloaded;
	let lastId: string | undefined;
	const copy = async (input: { name: string; bytes: Uint8Array }) => {
		const id = randomUUID();
		const dir = path.join(deps.folder, id);
		try {
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			const filePath = path.join(dir, chatImageFileName(String(input.name)));
			await fs.writeFile(filePath, input.bytes);
			await mark(filePath, deps.appName).catch((error: unknown) => {
				console.warn("AO: could not mark a copied file as downloaded", error);
			});
			if (deps.platform === "win32") await setWindows(filePath);
			else await deps.writeClipboard(clipboardFileFormats(filePath, deps.platform));
		} catch (error) {
			await fs.rm(dir, { recursive: true, force: true });
			throw error;
		}
		const previousId = lastId;
		lastId = id;
		try {
			const staleBefore = Date.now() - STALE_COPY_MS;
			const older = await Promise.all((await fs.readdir(deps.folder)).filter((name) => name !== id).map(async (name) => {
				const target = path.join(deps.folder, name);
				return name === previousId || (await fs.stat(target)).mtimeMs < staleBefore ? target : undefined;
			}));
			await Promise.all(older.filter((target) => target !== undefined).map((target) => fs.rm(target, { recursive: true, force: true })));
		} catch (error) {
			console.warn("AO: could not remove an older copied file", error);
		}
	};
	// One copy at a time, so a copy never removes a file another is still putting on the clipboard.
	let previous: Promise<unknown> = Promise.resolve();
	deps.ipcMain.handle("clipboard:writeFile", async (event, input: { name: string; bytes: Uint8Array }) => {
		if (!deps.trustedSender(event.sender)) throw new Error("Untrusted clipboard request.");
		if (!(input?.bytes instanceof Uint8Array)) throw new Error("Invalid clipboard file.");
		const current = previous.catch(() => undefined).then(() => copy(input));
		previous = current;
		return current;
	});
}
