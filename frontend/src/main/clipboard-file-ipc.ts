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
import type { IpcMain } from "electron";
import { chatImageFileName } from "./chat-image-ipc";

const execFileAsync = promisify(execFile);

export type ClipboardFileIpcDeps = {
	ipcMain: Pick<IpcMain, "handle">;
	/** The folder the copied file is kept in, under ~/.ao. */
	folder: string;
	platform: NodeJS.Platform;
	writeClipboard: (formats: Record<string, Blob>) => Promise<void>;
	/** Puts a file on the Windows clipboard as CF_HDROP, which Electron cannot write. */
	setWindowsFileClipboard?: (filePath: string) => Promise<void>;
};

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
	const copy = async (input: { name: string; bytes: Uint8Array }) => {
		await fs.rm(deps.folder, { recursive: true, force: true });
		const dir = path.join(deps.folder, randomUUID());
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		const filePath = path.join(dir, chatImageFileName(String(input.name)));
		await fs.writeFile(filePath, input.bytes);
		if (deps.platform === "win32") await setWindows(filePath);
		else await deps.writeClipboard(clipboardFileFormats(filePath, deps.platform));
	};
	// One copy at a time, so a second copy never removes the file the first is still putting on the clipboard.
	let previous: Promise<unknown> = Promise.resolve();
	deps.ipcMain.handle("clipboard:writeFile", (_event, input: { name: string; bytes: Uint8Array }) => {
		const current = previous.catch(() => undefined).then(() => copy(input));
		previous = current;
		return current;
	});
}
