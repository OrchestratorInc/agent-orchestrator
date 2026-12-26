import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { localArtifactPage, settledFailure, useLocalArtifactPage, useShownPage, type HeldPage } from "./artifactPageFolder";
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

type Fake = { page: string | (() => Promise<string>); texts?: Record<string, string | Error>; sizes?: Record<string, number | Error>; stamps?: Record<string, string | Error | (() => Promise<string>)> };

/** An error as the machine answers for a file it does not have. */
const missing = () => Object.assign(new Error("Not found"), { status: 404 });

function backend({ page, texts = {}, sizes = {}, stamps }: Fake): ArtifactsBackend & { pages: number } {
	const fake = {
		key: "machine",
		pages: 0,
		page: async () => { fake.pages += 1; return typeof page === "string" ? page : page(); },
		size: async (_sessionId: string, path: string) => {
			const size = sizes[path];
			if (size instanceof Error) throw size;
			return size;
		},
		streamSource: (_sessionId: string, path: string) => ({ uri: `http://machine/${path}` }),
		...(stamps ? {
			stamp: async (_sessionId: string, path: string) => {
				const stamp = stamps[path];
				if (stamp instanceof Error) throw stamp;
				return typeof stamp === "function" ? stamp() : stamp;
			},
		} : {}),
		text: async (_sessionId: string, path: string) => {
			const body = texts[path];
			if (body instanceof Error) throw body;
			if (body === undefined) throw missing();
			return body;
		},
	};
	return fake as unknown as ArtifactsBackend & { pages: number };
}

/** The manifest kept in a built page's folder, if it was kept as whole. */
function manifestOf(folder: string) {
	const body = fs.files.get(`${folder}/${PAGE_MANIFEST}`);
	return body?.text === undefined ? undefined : parsePageManifest(body.text);
}

/** Lets the build's own hold on its folder lapse (it is released on a timer). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Every page a test was handed, released after it. */
const handed: HeldPage[] = [];
function held(page: HeldPage): HeldPage {
	handed.push(page);
	return page;
}

/** The downloaded copies in a folder. */
function copiesIn(folder: string): string[] {
	return [...fs.files.keys()].filter((uri) => uri.startsWith(`${folder}/f-`));
}

describe("localArtifactPage", () => {
	beforeEach(async () => {
		for (const page of handed.splice(0)) page.release();
		await settle();
		fs.files.clear();
		fs.dirs.clear();
		fs.downloads.clear();
		fs.downloaded.length = 0;
	});

	it("builds a page again when a file could not be downloaded just now", async () => {
		fs.downloads.set("http://machine/b.png", new Error("The connection was cut off."));
		const fake = backend({ page: '<img src="a.png"><img src="b.png">' });
		const versionOf = () => "1";
		const first = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "cut.html", version: "1", versionOf }));
		expect(first.html).toContain('src="b.png"');
		expect(manifestOf(first.folder)).toBeUndefined();

		fs.downloads.delete("http://machine/b.png");
		const second = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "cut.html", version: "1", versionOf }));
		expect(fake.pages).toBe(2);
		expect(second.html).not.toContain('src="b.png"');
		expect(manifestOf(second.folder)).toBeDefined();
	});

	it("keeps a page whose file the machine says is missing", async () => {
		const fake = backend({ page: '<img src="a.png"><img src="gone.png">', sizes: { "gone.png": missing() } });
		const versionOf = () => "1";
		const first = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "missing.html", version: "1", versionOf }));
		expect(manifestOf(first.folder)).toBeDefined();

		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "missing.html", version: "1", versionOf }));
		expect(fake.pages).toBe(1);
	});

	it("builds a page again when a stylesheet it read changes", async () => {
		const fake = backend({ page: '<link rel="stylesheet" href="site.css"><p>x</p>', texts: { "site.css": "p{color:red}" } });
		let css = "1";
		const versionOf = (path: string) => path === "site.css" ? css : "1";
		const first = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "styled.html", version: "1", versionOf }));
		expect(manifestOf(first.folder)?.files).toEqual({ "site.css": "1" });

		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "styled.html", version: "1", versionOf }));
		expect(fake.pages).toBe(1);
		css = "2";
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "styled.html", version: "1", versionOf }));
		expect(fake.pages).toBe(2);
	});

	it("keeps no copy of a file the page left out for its budget", async () => {
		// Each is under the per-file limit; downloaded side by side, two go past the page's.
		fs.downloads.set("http://machine/a.png", 80 << 20);
		fs.downloads.set("http://machine/b.png", 80 << 20);
		const fake = backend({ page: '<img src="a.png"><img src="b.png">' });
		const page = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "big.html", version: "1", versionOf: () => "1" }));
		expect(fs.downloaded).toHaveLength(2);
		const copies = copiesIn(page.folder);
		expect(copies).toHaveLength(1);
		expect(page.html).toContain(copies[0].slice(copies[0].lastIndexOf("/") + 1));
		expect(Object.keys(manifestOf(page.folder)?.files ?? {})).toHaveLength(1);
	});

	it("holds the page it hands back until it is released", async () => {
		const fake = backend({ page: '<img src="a.png">' });
		const saved = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "held.html", versionOf: () => undefined, html: async () => '<img src="a.png">' }));
		await settle();
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "held.html", version: "2", versionOf: () => "2" }));
		expect(fs.dirs.has(saved.folder)).toBe(true);

		saved.release();
		await settle();
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "held.html", version: "3", versionOf: () => "3" }));
		expect(fs.dirs.has(saved.folder)).toBe(false);
	});

	it("holds a kept page from the moment it is found", async () => {
		const fake = backend({ page: '<img src="a.png">' });
		(await localArtifactPage({ backend: fake, sessionId: "s", path: "found.html", version: "1", versionOf: () => "1" })).release();
		await settle();
		const found = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "found.html", version: "1", versionOf: () => "1" }));
		expect(fake.pages).toBe(1);
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "found.html", version: "2", versionOf: () => "2" }));
		expect(fs.dirs.has(found.folder)).toBe(true);
	});

	it("builds a shown page again beside it, each naming only the files in its own folder", async () => {
		const css: Record<string, string> = { "site.css": "p{background:url(a.png)}" };
		const fake = backend({ page: '<link rel="stylesheet" href="site.css"><p>x</p>', texts: css });
		let cssVersion = "1";
		const versionOf = (path: string) => path === "site.css" ? cssVersion : "1";
		const shown = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "beside.html", version: "1", versionOf }));
		css["site.css"] = "p{background:url(b.png)}";
		cssVersion = "2";
		const rebuilt = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "beside.html", version: "1", versionOf }));

		expect(rebuilt.folder).not.toBe(shown.folder);
		for (const page of [shown, rebuilt]) {
			const named = [...page.html.matchAll(/f-[0-9a-f]+\.png/g)].map((match) => `${page.folder}/${match[0]}`);
			expect(named).toHaveLength(1);
			expect(copiesIn(page.folder)).toEqual(named);
		}
	});

	it("reuses a page built beside a shown one while that one is still shown", async () => {
		const css: Record<string, string> = { "site.css": "p{background:url(a.png)}" };
		const fake = backend({ page: '<link rel="stylesheet" href="site.css"><p>x</p>', texts: css });
		let cssVersion = "1";
		const versionOf = (path: string) => path === "site.css" ? cssVersion : "1";
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "reuse.html", version: "1", versionOf }));
		css["site.css"] = "p{background:url(b.png)}";
		cssVersion = "2";
		const rebuilt = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "reuse.html", version: "1", versionOf }));
		const again = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "reuse.html", version: "1", versionOf }));
		expect(fake.pages).toBe(2);
		expect(again.folder).toBe(rebuilt.folder);
	});

	it("keeps a page with unlisted files while the machine's stamps for them stay the same", async () => {
		const stamps: Record<string, string | Error> = { "shot.png": '"8-1"' };
		const fake = backend({ page: '<img src="shot.png">', stamps });
		const versionOf = (path: string) => path === "unlisted.html" ? "1" : undefined;
		const first = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "unlisted.html", version: "1", versionOf }));
		expect(manifestOf(first.folder)?.files).toEqual({ "shot.png": 'stamp:"8-1"' });

		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "unlisted.html", version: "1", versionOf }));
		expect(fake.pages).toBe(1);
		// Offline: the kept page still opens.
		stamps["shot.png"] = new Error("The Internet connection appears to be offline.");
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "unlisted.html", version: "1", versionOf }));
		expect(fake.pages).toBe(1);
		// The agent rewrote the screenshot without touching the page.
		stamps["shot.png"] = '"9-2"';
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "unlisted.html", version: "1", versionOf }));
		expect(fake.pages).toBe(2);
	});

	it("builds a page again on each open when nothing tells whether an unlisted file changed", async () => {
		const fake = backend({ page: '<img src="shot.png">' });
		const versionOf = (path: string) => path === "nostamp.html" ? "1" : undefined;
		const first = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "nostamp.html", version: "1", versionOf }));
		expect(manifestOf(first.folder)).toBeUndefined();
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "nostamp.html", version: "1", versionOf }));
		expect(fake.pages).toBe(2);
	});

	it("keeps a page whose unlisted stylesheet the machine says is missing", async () => {
		const fake = backend({ page: '<link rel="stylesheet" href="gone.css"><p>x</p>', stamps: { "gone.css": missing() } });
		const versionOf = (path: string) => path === "gone-unlisted.html" ? "1" : undefined;
		const page = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "gone-unlisted.html", version: "1", versionOf }));
		expect(manifestOf(page.folder)).toBeDefined();
	});

	it("builds a page again when a file was read though its stamp said it was missing", async () => {
		const fake = backend({ page: '<link rel="stylesheet" href="late.css"><p>x</p>', texts: { "late.css": "p{}" }, stamps: { "late.css": missing() } });
		const versionOf = (path: string) => path === "late.html" ? "1" : undefined;
		const first = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "late.html", version: "1", versionOf }));
		expect(manifestOf(first.folder)?.files).toEqual({ "late.css": "" });
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "late.html", version: "1", versionOf }));
		expect(fake.pages).toBe(2);
	});

	it("never hands back a page built beside another that went while that one's stamps were checked", async () => {
		const stamps: Record<string, string | Error | (() => Promise<string>)> = { "shot.png": '"1"' };
		const fake = backend({ page: '<img src="shot.png">', stamps });
		const versionOf = (path: string) => path === "gone-beside.html" ? "1" : undefined;
		const open = async () => held(await localArtifactPage({ backend: fake, sessionId: "s", path: "gone-beside.html", version: "1", versionOf }));
		const shown = await open();
		stamps["shot.png"] = '"2"';
		const beside = await open();
		expect(beside.folder).not.toBe(shown.folder);

		// The next open checks the first folder's stamp slowly; meanwhile the one beside it goes.
		let answer!: (stamp: string) => void;
		stamps["shot.png"] = () => new Promise<string>((resolve) => { answer = resolve; });
		const opening = open();
		await settle();
		for (const dir of [...fs.dirs]) if (dir.startsWith(beside.folder)) fs.dirs.delete(dir);
		for (const file of [...fs.files.keys()]) if (file.startsWith(`${beside.folder}/`)) fs.files.delete(file);
		stamps["shot.png"] = '"2"';
		answer('"2"');
		const page = await opening;
		expect(fs.dirs.has(page.folder)).toBe(true);
	});

	it("builds a page again when a stylesheet could not be read just now", async () => {
		const css: Record<string, string | Error> = { "site.css": Object.assign(new Error("Server error"), { status: 503 }) };
		const fake = backend({ page: '<link rel="stylesheet" href="site.css"><p>x</p>', texts: css });
		const first = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "css-cut.html", version: "1", versionOf: () => "1" }));
		expect(manifestOf(first.folder)).toBeUndefined();

		css["site.css"] = "p{color:red}";
		const second = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "css-cut.html", version: "1", versionOf: () => "1" }));
		expect(second.html).toContain("p{color:red}");
		expect(manifestOf(second.folder)).toBeDefined();
	});

	it("keeps a page whose stylesheet the machine says is missing", async () => {
		const fake = backend({ page: '<link rel="stylesheet" href="gone.css"><p>x</p>' });
		const page = held(await localArtifactPage({ backend: fake, sessionId: "s", path: "css-gone.html", version: "1", versionOf: () => "1" }));
		expect(manifestOf(page.folder)).toBeDefined();
	});

});

describe("settledFailure", () => {
	it("settles the machine's answers about a file", () => {
		expect(settledFailure(Object.assign(new Error("x"), { status: 404 }))).toBe(true);
		expect(settledFailure(Object.assign(new Error("x"), { status: 403 }))).toBe(true);
		expect(settledFailure(Object.assign(new Error("gone"), { code: "CLOUD_ARTIFACT_GONE" }))).toBe(true);
		expect(settledFailure(Object.assign(new Error("refused"), { code: "CLOUD_ARTIFACT_REFUSED" }))).toBe(true);
	});

	it("reads the status from a native download's error, as each platform words it", () => {
		expect(settledFailure(new Error("HTTP 404"))).toBe(true);
		expect(settledFailure(new Error("response has status: 404"))).toBe(true);
		expect(settledFailure(new Error("server returned HTTP 410"))).toBe(true);
		expect(settledFailure(new Error("response has status 404"))).toBe(true);
		expect(settledFailure(new Error("Unable to download a file: HTTP 404"))).toBe(true);
	});

	it("passes failures to reach the file, server errors, timeouts and slow-downs", () => {
		expect(settledFailure(new Error("The Internet connection appears to be offline."))).toBe(false);
		expect(settledFailure(new Error("HTTP 503"))).toBe(false);
		expect(settledFailure(new Error("response has status: 429"))).toBe(false);
		expect(settledFailure(Object.assign(new Error("x"), { status: 408 }))).toBe(false);
		expect(settledFailure(Object.assign(new Error("x"), { status: 0 }))).toBe(false);
		expect(settledFailure(Object.assign(new Error("x"), { code: "CLOUD_ARTIFACT_SEND_FAILED" }))).toBe(false);
		expect(settledFailure(undefined)).toBe(false);
	});
});

describe("holding a shown page", () => {
	beforeEach(async () => {
		await settle();
		fs.files.clear();
		fs.dirs.clear();
		fs.downloads.clear();
	});

	it("holds a shown page's folder until the screen closes", async () => {
		const fake = backend({ page: '<img src="a.png">' });
		const page = await localArtifactPage({ backend: fake, sessionId: "s", path: "screen.html", version: "1", versionOf: () => "1" });
		const Screen = ({ shown }: { shown: HeldPage }) => { useShownPage(shown); return null; };
		let screen!: ReturnType<typeof create>;
		await act(async () => { screen = create(createElement(Screen, { shown: page })); });
		await settle();
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "screen.html", version: "2", versionOf: () => "2" }));
		expect(fs.dirs.has(page.folder)).toBe(true);

		await act(async () => { screen.unmount(); });
		await settle();
		held(await localArtifactPage({ backend: fake, sessionId: "s", path: "screen.html", version: "3", versionOf: () => "3" }));
		expect(fs.dirs.has(page.folder)).toBe(false);
	});

	it("lets go of a page once the viewer stops showing it for a newer version", async () => {
		let finish!: (page: string) => void;
		let calls = 0;
		const fake = backend({ page: () => {
			calls += 1;
			return calls === 1 ? Promise.resolve('<img src="a.png">') : new Promise<string>((resolve) => { finish = resolve; });
		} });
		const seen: Array<string | undefined> = [];
		const Viewer = ({ version }: { version: string }) => {
			seen.push(useLocalArtifactPage({ enabled: true, backend: fake, sessionId: "s", path: "next.html", version, versionOf: () => version }).page?.folder);
			return null;
		};
		let viewer!: ReturnType<typeof create>;
		await act(async () => { viewer = create(createElement(Viewer, { version: "1" })); });
		await act(async () => { await settle(); });
		const folder = seen[seen.length - 1]!;
		expect(folder).toBeDefined();

		// Version 2 is still building: the viewer shows its loading state, and version 1's folder is free to trim.
		await act(async () => { viewer.update(createElement(Viewer, { version: "2" })); });
		expect(seen[seen.length - 1]).toBeUndefined();
		await settle();
		held(await localArtifactPage({ backend: backend({ page: '<img src="a.png">' }), sessionId: "s", path: "next.html", version: "3", versionOf: () => "3" }));
		expect(fs.dirs.has(folder)).toBe(false);
		await act(async () => { finish('<img src="a.png">'); viewer.unmount(); });
	});

	it("keeps holding a shown page while the same page is built again for a new backend", async () => {
		const first = backend({ page: '<img src="a.png">' });
		let image = "1";
		const versionOf = () => image;
		const seen: Array<string | undefined> = [];
		const Viewer = ({ source }: { source: ArtifactsBackend }) => {
			seen.push(useLocalArtifactPage({ enabled: true, backend: source, sessionId: "s", path: "swap.html", version: "1", versionOf }).page?.folder);
			return null;
		};
		let viewer!: ReturnType<typeof create>;
		await act(async () => { viewer = create(createElement(Viewer, { source: first })); });
		await act(async () => { await settle(); });
		const folder = seen[seen.length - 1]!;
		expect(folder).toBeDefined();

		// The same machine handed over again (a new backend, the same key) while the image changed.
		let finish!: (page: string) => void;
		const second = backend({ page: () => new Promise<string>((resolve) => { finish = resolve; }) });
		image = "2";
		await act(async () => { viewer.update(createElement(Viewer, { source: second })); });
		expect(seen[seen.length - 1]).toBe(folder);

		// Its build lands beside the folder still on screen rather than replacing it under the page.
		await act(async () => { finish('<img src="a.png">'); await settle(); });
		expect(seen[seen.length - 1]).not.toBe(folder);
		await act(async () => { viewer.unmount(); });
	});

});
