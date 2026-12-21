import { beforeEach, describe, expect, it, vi } from "vitest";
import { holdFolder, localArtifactPage } from "./artifactPageFolder";
import { PAGE_MANIFEST, parsePageManifest } from "./artifactPageFolderModel";
import type { ArtifactsBackend } from "./artifactsBackend";

/** An in-memory file system: files by uri (text or a size), folders by uri, and what each download URL returns. */
const fs = vi.hoisted(() => ({
	files: new Map<string, { text?: string; size: number }>(),
	dirs: new Set<string>(),
	downloads: new Map<string, number | Error>(),
	downloaded: [] as string[],
}));

vi.mock("expo-file-system", () => {
	const join = (parts: Array<string | { uri: string }>) => parts.map((part) => typeof part === "string" ? part : part.uri).join("/");
	const name = (uri: string) => uri.slice(uri.lastIndexOf("/") + 1);
	const under = (uri: string, parent: string) => uri.startsWith(`${parent}/`);
	class Directory {
		uri: string;
		constructor(...parts: Array<string | { uri: string }>) { this.uri = join(parts); }
		get name() { return name(this.uri); }
		get exists() { return fs.dirs.has(this.uri); }
		create() { fs.dirs.add(this.uri); }
		delete() {
			for (const dir of [...fs.dirs]) if (dir === this.uri || under(dir, this.uri)) fs.dirs.delete(dir);
			for (const file of [...fs.files.keys()]) if (under(file, this.uri)) fs.files.delete(file);
		}
		rename(to: string) {
			const target = `${this.uri.slice(0, this.uri.lastIndexOf("/"))}/${to}`;
			const move = (uri: string) => target + uri.slice(this.uri.length);
			for (const dir of [...fs.dirs]) if (dir === this.uri || under(dir, this.uri)) { fs.dirs.delete(dir); fs.dirs.add(move(dir)); }
			for (const [file, body] of [...fs.files]) if (under(file, this.uri)) { fs.files.delete(file); fs.files.set(move(file), body); }
			this.uri = target;
		}
		list() {
			const direct = (uri: string) => under(uri, this.uri) && !uri.slice(this.uri.length + 1).includes("/");
			return [
				...[...fs.dirs].filter(direct).map((uri) => new Directory(uri)),
				...[...fs.files.keys()].filter(direct).map((uri) => new File(uri)),
			];
		}
		info() {
			let size = 0;
			for (const [file, body] of fs.files) if (under(file, this.uri)) size += body.size;
			return { size, modificationTime: 0 };
		}
	}
	class File {
		uri: string;
		constructor(...parts: Array<string | { uri: string }>) { this.uri = join(parts); }
		get name() { return name(this.uri); }
		get exists() { return fs.files.has(this.uri); }
		get size() { return fs.files.get(this.uri)?.size ?? 0; }
		writeSync(text: string) { fs.files.set(this.uri, { text, size: text.length }); }
		textSync() { return fs.files.get(this.uri)?.text ?? ""; }
		delete() { fs.files.delete(this.uri); }
		static async downloadFileAsync(url: string, destination: File) {
			fs.downloaded.push(url);
			const result = fs.downloads.get(url) ?? 10;
			if (result instanceof Error) throw result;
			fs.files.set(destination.uri, { size: result });
			return destination;
		}
	}
	return { Directory, File, Paths: { cache: { uri: "cache" } } };
});

type Fake = { page: string; texts?: Record<string, string>; sizes?: Record<string, number | Error> };

function backend({ page, texts = {}, sizes = {} }: Fake): ArtifactsBackend & { pages: number } {
	const fake = {
		key: "machine",
		pages: 0,
		page: async () => { fake.pages += 1; return page; },
		size: async (_sessionId: string, path: string) => {
			const size = sizes[path];
			if (size instanceof Error) throw size;
			return size;
		},
		streamSource: (_sessionId: string, path: string) => ({ uri: `http://machine/${path}` }),
		assetLoader: () => ({
			text: async (path: string) => texts[path],
			asset: async () => undefined,
		}),
	};
	return fake as unknown as ArtifactsBackend & { pages: number };
}

/** The manifest kept in a built page's folder, if it was kept as whole. */
function manifestOf(folder: string) {
	const body = fs.files.get(`${folder}/${PAGE_MANIFEST}`);
	return body?.text === undefined ? undefined : parsePageManifest(body.text);
}

/** The downloaded copies in a folder. */
function copiesIn(folder: string): string[] {
	return [...fs.files.keys()].filter((uri) => uri.startsWith(`${folder}/f-`));
}

describe("localArtifactPage", () => {
	beforeEach(() => {
		fs.files.clear();
		fs.dirs.clear();
		fs.downloads.clear();
		fs.downloaded.length = 0;
	});

	it("builds a page again when a file could not be downloaded just now", async () => {
		fs.downloads.set("http://machine/b.png", new Error("The connection was cut off."));
		const fake = backend({ page: '<img src="a.png"><img src="b.png">' });
		const versionOf = () => "1";
		const first = await localArtifactPage({ backend: fake, sessionId: "s", path: "cut.html", version: "1", versionOf });
		expect(first.html).toContain('src="b.png"');
		expect(manifestOf(first.folder)).toBeUndefined();

		fs.downloads.delete("http://machine/b.png");
		const second = await localArtifactPage({ backend: fake, sessionId: "s", path: "cut.html", version: "1", versionOf });
		expect(fake.pages).toBe(2);
		expect(second.html).not.toContain('src="b.png"');
		expect(manifestOf(second.folder)).toBeDefined();
	});

	it("keeps a page whose file the machine says is missing", async () => {
		const fake = backend({ page: '<img src="a.png"><img src="gone.png">', sizes: { "gone.png": Object.assign(new Error("Not found"), { status: 404 }) } });
		const versionOf = () => "1";
		const first = await localArtifactPage({ backend: fake, sessionId: "s", path: "missing.html", version: "1", versionOf });
		expect(manifestOf(first.folder)).toBeDefined();

		await localArtifactPage({ backend: fake, sessionId: "s", path: "missing.html", version: "1", versionOf });
		expect(fake.pages).toBe(1);
	});

	it("builds a page again when a stylesheet it read changes", async () => {
		const fake = backend({ page: '<link rel="stylesheet" href="site.css"><p>x</p>', texts: { "site.css": "p{color:red}" } });
		let css = "1";
		const versionOf = (path: string) => path === "site.css" ? css : "1";
		const first = await localArtifactPage({ backend: fake, sessionId: "s", path: "styled.html", version: "1", versionOf });
		expect(manifestOf(first.folder)?.files).toEqual({ "site.css": "1" });

		await localArtifactPage({ backend: fake, sessionId: "s", path: "styled.html", version: "1", versionOf });
		expect(fake.pages).toBe(1);
		css = "2";
		await localArtifactPage({ backend: fake, sessionId: "s", path: "styled.html", version: "1", versionOf });
		expect(fake.pages).toBe(2);
	});

	it("keeps no copy of a file the page left out for its budget", async () => {
		// Each is under the per-file limit; downloaded side by side, two go past the page's.
		fs.downloads.set("http://machine/a.png", 80 << 20);
		fs.downloads.set("http://machine/b.png", 80 << 20);
		const fake = backend({ page: '<img src="a.png"><img src="b.png">' });
		const page = await localArtifactPage({ backend: fake, sessionId: "s", path: "big.html", version: "1", versionOf: () => "1" });
		expect(fs.downloaded).toHaveLength(2);
		const copies = copiesIn(page.folder);
		expect(copies).toHaveLength(1);
		expect(page.html).toContain(copies[0].slice(copies[0].lastIndexOf("/") + 1));
		expect(Object.keys(manifestOf(page.folder)?.files ?? {})).toHaveLength(1);
	});

	it("leaves a shown page's folder through another build of the same page", async () => {
		const fake = backend({ page: '<img src="a.png">' });
		const saved = await localArtifactPage({ backend: fake, sessionId: "s", path: "held.html", versionOf: () => undefined, html: async () => '<img src="a.png">' });
		const release = holdFolder(saved.folder);
		await localArtifactPage({ backend: fake, sessionId: "s", path: "held.html", version: "2", versionOf: () => "2" });
		expect(fs.dirs.has(saved.folder)).toBe(true);

		release();
		await localArtifactPage({ backend: fake, sessionId: "s", path: "held.html", version: "3", versionOf: () => "3" });
		expect(fs.dirs.has(saved.folder)).toBe(false);
	});
});
