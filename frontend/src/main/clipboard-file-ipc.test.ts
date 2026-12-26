// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clipboardFileFormats, registerClipboardFileIpc } from "./clipboard-file-ipc";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(platform: NodeJS.Platform, writeClipboard = vi.fn(async (_formats: Record<string, Blob>) => undefined)) {
	const root = mkdtempSync(path.join(os.tmpdir(), "ao-copied-"));
	roots.push(root);
	const folder = path.join(root, "copied-files");
	let handler!: (event: unknown, input: { name: string; bytes: Uint8Array }) => Promise<void>;
	const setWindowsFileClipboard = vi.fn(async (_filePath: string) => undefined);
	const shell = { id: 1 };
	registerClipboardFileIpc({ ipcMain: { handle: (_channel: string, fn: typeof handler) => { handler = fn; } } as never, trustedSender: (sender) => sender === (shell as never), folder, platform, writeClipboard, setWindowsFileClipboard, appName: "Orchestrator", markDownloaded: async () => undefined });
	return { folder, writeClipboard, setWindowsFileClipboard, copy: (name: string, bytes: Uint8Array, sender: object = shell) => handler({ sender }, { name, bytes }) };
}

const uriOf = async (formats: Record<string, Blob>) => (await formats["text/uri-list"].text()).trim();

describe("clipboard:writeFile", () => {
	it("names the file as a file URL on macOS and as a URI list on Linux", async () => {
		const mac = clipboardFileFormats("/tmp/a b.gif", "darwin");
		expect(Object.keys(mac)).toEqual(['electron application/osclipboard;format="public.file-url"']);
		expect(await Object.values(mac)[0].text()).toBe("file:///tmp/a%20b.gif");
		const linux = clipboardFileFormats("/tmp/a b.gif", "linux");
		expect(await uriOf(linux)).toBe("file:///tmp/a%20b.gif");
		expect(await linux['electron application/osclipboard;format="x-special/gnome-copied-files"'].text()).toBe("copy\nfile:///tmp/a%20b.gif");
	});

	it("writes the original bytes under the folder with a safe name, replacing the previous copy", async () => {
		const { folder, writeClipboard, copy } = setup("linux");
		await expect(copy("x.gif", new Uint8Array([9]), { id: 2 })).rejects.toThrow("Untrusted");
		await copy("old.gif", new Uint8Array([1]));
		await copy("../../demo.gif", new Uint8Array([71, 73, 70]));
		const copied = fileURLToPath(await uriOf(writeClipboard.mock.calls[1][0]));
		expect(path.dirname(path.dirname(copied))).toBe(folder);
		expect(path.basename(copied)).toBe("demo.gif");
		expect([...readFileSync(copied)]).toEqual([71, 73, 70]);
		expect(readdirSync(folder)).toHaveLength(1);
	});

	it("removes another process's folder only once it is stale", async () => {
		const { folder, copy } = setup("linux");
		await copy("a.gif", new Uint8Array([1]));
		const fresh = path.join(folder, "other-fresh");
		const stale = path.join(folder, "other-stale");
		mkdirSync(fresh);
		mkdirSync(stale);
		utimesSync(stale, new Date(0), new Date(0));
		await copy("b.gif", new Uint8Array([2]));
		expect(readdirSync(folder)).toContain("other-fresh");
		expect(readdirSync(folder)).not.toContain("other-stale");
		expect(readdirSync(folder)).toHaveLength(2);
	});

	it("keeps the current copy when its replacement can't be put on the clipboard", async () => {
		const { folder, writeClipboard, copy } = setup("linux");
		await copy("a.gif", new Uint8Array([1]));
		const kept = fileURLToPath(await uriOf(writeClipboard.mock.calls[0][0]));
		writeClipboard.mockRejectedValueOnce(new Error("clipboard busy"));
		await expect(copy("b.gif", new Uint8Array([2]))).rejects.toThrow("clipboard busy");
		expect([...readFileSync(kept)]).toEqual([1]);
		expect(readdirSync(folder)).toEqual([path.basename(path.dirname(kept))]);
	});

	it("puts a Windows file on the clipboard through Set-Clipboard, one copy at a time", async () => {
		let release!: () => void;
		const { setWindowsFileClipboard, writeClipboard, copy } = setup("win32");
		setWindowsFileClipboard.mockImplementationOnce((filePath) => new Promise((resolve) => {
			release = () => { expect(existsSync(filePath)).toBe(true); resolve(undefined); };
		}));
		const first = copy("a.gif", new Uint8Array([1]));
		const second = copy("b.gif", new Uint8Array([2]));
		await vi.waitFor(() => expect(setWindowsFileClipboard).toHaveBeenCalledTimes(1));
		release();
		await Promise.all([first, second]);
		expect(setWindowsFileClipboard.mock.calls.map(([filePath]) => path.basename(filePath))).toEqual(["a.gif", "b.gif"]);
		expect(writeClipboard).not.toHaveBeenCalled();
	});
});
