// @vitest-environment node
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Protocol } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalFileService, decodeTextSnippet, isBlockedExecutable, registerLocalFileProtocol } from "./local-file";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-local-file-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

describe("local file service", () => {
	it("inspects outside-workspace media files with a token-gated protocol URL and streams byte ranges", async () => {
		const dir = await makeTempDir();
		const workspace = path.join(dir, "workspace");
		const outside = path.join(dir, "brain");
		await mkdir(workspace, { recursive: true });
		await mkdir(outside, { recursive: true });
		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
		const imagePath = path.join(outside, "shot #1.png");
		await writeFile(imagePath, pngBytes);

		const service = createLocalFileService({
			platform: process.platform,
			homeDir: dir,
			resolveWorkspace: async () => workspace,
			resolveArtifactDir: async () => path.join(dir, "artifacts"),
			openPath: vi.fn(async () => undefined),
			revealPath: vi.fn(async () => undefined),
		});

		const inspected = await service.inspect({ sessionId: "sess-1", path: imagePath });
		expect(inspected.kind).toBe("media");
		if (inspected.kind !== "media") throw new Error("expected media");
		expect(inspected.mediaKind).toBe("image");
		expect(inspected.mediaUrl).toMatch(/^ao-local-file:\/\/media\/[A-Za-z0-9_-]+\/shot%20%231\.png$/);

		let handler: Parameters<Protocol["handle"]>[1] | undefined;
		registerLocalFileProtocol({
			protocol: {
				handle: (_scheme, fn) => {
					handler = fn;
				},
			},
			store: service,
		});
		expect(handler).toBeDefined();

		// Full fetch from trusted renderer origin gets CORS header + bytes.
		const full = await handler!(new Request(inspected.mediaUrl, { headers: { origin: "app://renderer" } }));
		expect(full.status).toBe(200);
		expect(full.headers.get("content-type")).toBe("image/png");
		expect(full.headers.get("access-control-allow-origin")).toBe("app://renderer");
		expect(Buffer.from(await full.arrayBuffer())).toEqual(pngBytes);

		// Range request returns 206 Partial Content for media seeking.
		const partial = await handler!(new Request(inspected.mediaUrl, { headers: { range: "bytes=4-7" } }));
		expect(partial.status).toBe(206);
		expect(partial.headers.get("content-range")).toBe(`bytes 4-7/${pngBytes.length}`);
		expect(Buffer.from(await partial.arrayBuffer())).toEqual(pngBytes.subarray(4, 8));

		// Unknown token, untrusted origins, and unconfigured localhost origins never leak data or CORS headers.
		const missing = await handler!(new Request("ao-local-file://media/not-a-real-token-000000/secret.png"));
		expect(missing.status).toBe(404);
		const untrustedOrigin = await handler!(new Request(inspected.mediaUrl, { headers: { origin: "https://evil.example" } }));
		expect(untrustedOrigin.headers.get("access-control-allow-origin")).toBeNull();
		const randomLocalhost = await handler!(new Request(inspected.mediaUrl, { headers: { origin: "http://localhost:3000" } }));
		expect(randomLocalhost.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("inspects text vs unpreviewable binary files and preserves UTF-8 across truncation boundaries", async () => {
		const dir = await makeTempDir();
		const workspace = path.join(dir, "workspace");
		await mkdir(workspace, { recursive: true });
		const textPath = path.join(dir, "notes.md");
		const docxPath = path.join(dir, "spec.docx");
		const rtfPath = path.join(dir, "letter.rtf");
		await writeFile(textPath, "# Hello\nworld", "utf8");
		await writeFile(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0xff]));
		await writeFile(rtfPath, "{\\rtf1\\ansi Hello world}", "utf8");

		const service = createLocalFileService({
			platform: process.platform,
			homeDir: dir,
			resolveWorkspace: async () => workspace,
			resolveArtifactDir: async () => path.join(dir, "artifacts"),
			openPath: vi.fn(async () => undefined),
			revealPath: vi.fn(async () => undefined),
		});

		const text = await service.inspect({ sessionId: "sess-1", path: textPath });
		expect(text.kind).toBe("text");
		if (text.kind === "text") {
			expect(text.content).toBe("# Hello\nworld");
			expect(text.truncated).toBe(false);
		}

		const bin = await service.inspect({ sessionId: "sess-1", path: docxPath });
		expect(bin.kind).toBe("binary");

		// ASCII-encoded unpreviewable formats like .rtf must classify as binary for default-app handoff.
		const rtf = await service.inspect({ sessionId: "sess-1", path: rtfPath });
		expect(rtf.kind).toBe("binary");

		// A multi-byte emoji split at the byte cap must still decode as UTF-8 text.
		const emojiBytes = Buffer.from("abc😀", "utf8");
		const cut = emojiBytes.subarray(0, emojiBytes.length - 2);
		const decoded = decodeTextSnippet(cut, true);
		expect(decoded).toEqual({ binary: false, content: "abc" });
	});

	it("opens safe documents in their default app while blocking executables, installers, bundles, and symlinks to them", async () => {
		const dir = await makeTempDir();
		const workspace = path.join(dir, "workspace");
		await mkdir(workspace, { recursive: true });

		const docPath = path.join(dir, "deck.pptx");
		await writeFile(docPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));

		const dmgPath = path.join(dir, "installer.dmg");
		await writeFile(dmgPath, Buffer.from([0x00, 0x01, 0x02]));

		const commandPath = path.join(dir, "run.command");
		await writeFile(commandPath, "#!/bin/sh\necho hi\n");

		const appBundle = path.join(dir, "Malicious.app");
		await mkdir(appBundle, { recursive: true });

		// Symlink with a benign name pointing to a blocked script must still be blocked.
		const disguisedLink = path.join(dir, "readme.txt");
		await symlink(commandPath, disguisedLink);

		// Compiled binary with no extension and POSIX +x bit must be blocked.
		const elfBin = path.join(dir, "tool");
		await writeFile(elfBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));
		if (process.platform !== "win32") await chmod(elfBin, 0o755);

		const openPath = vi.fn(async () => undefined);
		const revealPath = vi.fn(async () => undefined);
		const service = createLocalFileService({
			platform: process.platform,
			homeDir: dir,
			resolveWorkspace: async () => workspace,
			resolveArtifactDir: async () => path.join(dir, "artifacts"),
			openPath,
			revealPath,
		});

		expect(await service.openInDefaultApp({ sessionId: "sess-1", path: docPath })).toEqual({ outcome: "opened" });
		expect(openPath).toHaveBeenCalledTimes(1);
		expect(revealPath).not.toHaveBeenCalled();

		for (const dangerous of [dmgPath, commandPath, appBundle, disguisedLink, elfBin]) {
			openPath.mockClear();
			revealPath.mockClear();
			expect(await service.openInDefaultApp({ sessionId: "sess-1", path: dangerous })).toEqual({
				outcome: "revealed",
				reason: "executable",
			});
			expect(openPath).not.toHaveBeenCalled();
			expect(revealPath).toHaveBeenCalledTimes(1);
		}
	});

	it("blocks relative paths that escape the session workspace or artifact directory", async () => {
		const dir = await makeTempDir();
		const workspace = path.join(dir, "workspace");
		const artifacts = path.join(dir, "artifacts");
		const outsideSecret = path.join(dir, "secret.txt");
		await mkdir(workspace, { recursive: true });
		await mkdir(artifacts, { recursive: true });
		await writeFile(outsideSecret, "secret");
		await symlink(outsideSecret, path.join(workspace, "escape.txt"));

		const service = createLocalFileService({
			platform: process.platform,
			homeDir: dir,
			resolveWorkspace: async () => workspace,
			resolveArtifactDir: async () => artifacts,
			openPath: vi.fn(async () => undefined),
			revealPath: vi.fn(async () => undefined),
		});

		await expect(service.inspect({ sessionId: "sess-1", path: "../secret.txt" })).rejects.toThrow(/outside the session directory/);
		await expect(service.inspect({ sessionId: "sess-1", path: "escape.txt" })).rejects.toThrow(/outside the session directory/);
		await expect(service.openInDefaultApp({ sessionId: "sess-1", path: "../secret.txt", root: "artifact" })).rejects.toThrow(/outside the session directory/);
	});

	it("identifies cross-platform executable extensions and magic headers", () => {
		expect(isBlockedExecutable(["/tmp/setup.exe"], { isDirectory: false, mode: 0o644, platform: "win32" })).toBe(true);
		expect(isBlockedExecutable(["/tmp/script.ps1"], { isDirectory: false, mode: 0o644, platform: "win32" })).toBe(true);
		expect(isBlockedExecutable(["/tmp/App.app"], { isDirectory: true, mode: 0o755, platform: "darwin" })).toBe(true);
		expect(isBlockedExecutable(["/tmp/folder"], { isDirectory: true, mode: 0o755, platform: "darwin" })).toBe(false);
		expect(isBlockedExecutable(["/tmp/photo.png"], { isDirectory: false, mode: 0o755, platform: "darwin" })).toBe(false);
		expect(isBlockedExecutable(["/tmp/macho"], { isDirectory: false, headerBytes: Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe]), mode: 0o644, platform: "darwin" })).toBe(true);
		// Real PE/DOS binary starts with "MZ" and contains NUL bytes; plain text starting with "MZ" must not false-positive.
		expect(isBlockedExecutable(["/tmp/pe.dat"], { isDirectory: false, headerBytes: Uint8Array.from([0x4d, 0x5a, 0x90, 0x00]), mode: 0o644, platform: "darwin" })).toBe(true);
		expect(isBlockedExecutable(["/tmp/notes.txt"], { isDirectory: false, headerBytes: Buffer.from("MZ notes about architecture\n"), mode: 0o644, platform: "darwin" })).toBe(false);
	});
});
