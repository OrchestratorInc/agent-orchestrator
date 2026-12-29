import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hostedProjectKey } from "./hostedRows";

const state = vi.hoisted(() => ({
	storage: new Map<string, string>(),
	files: new Set<string>(),
	/** A file's bytes, as its MD5 stands in for them; a download gets the URL's. */
	contents: new Map<string, string>(),
	remote: new Map<string, string>(),
	downloads: [] as string[],
	details: new Map<string, Record<string, string>>(),
	getProject: [] as string[],
}));

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => state.storage.get(key) ?? null,
	setItem: async (key: string, value: string) => void state.storage.set(key, value),
} }));
vi.mock("expo-file-system", () => {
	class Directory {
		uri: string;
		constructor(...parts: Array<string | { uri: string }>) {
			this.uri = parts.map((part) => typeof part === "string" ? part : part.uri).join("/");
		}
		get exists() { return true; }
		create() {}
	}
	class File {
		uri: string;
		constructor(directory: { uri: string } | string, name?: string) {
			this.uri = typeof directory === "string" ? directory : `${directory.uri}/${name}`;
		}
		get exists() { return state.files.has(this.uri); }
		get size() { return 10; }
		get md5() { return state.contents.get(this.uri) ?? "same"; }
		delete() { state.files.delete(this.uri); state.contents.delete(this.uri); }
		async move(target: { uri: string }) {
			await new Promise((resolve) => setTimeout(resolve, 0));
			this.moveSync(target);
		}
		moveSync(target: { uri: string }) {
			state.files.delete(this.uri);
			state.files.add(target.uri);
			const bytes = state.contents.get(this.uri);
			state.contents.delete(this.uri);
			if (bytes !== undefined) state.contents.set(target.uri, bytes);
			this.uri = target.uri;
		}
		static async downloadFileAsync(url: string, destination: File) {
			state.downloads.push(url);
			state.files.add(destination.uri);
			state.contents.set(destination.uri, state.remote.get(url) ?? "same");
			return destination;
		}
	}
	return { Directory, File, Paths: { cache: { uri: "file:///cache" } } };
});
vi.mock("./store", () => ({ useApp: () => ({ configForHost: () => ({ host: "mac" }) }) }));
vi.mock("./api", () => ({
	getProject: async (_config: unknown, id: string) => {
		state.getProject.push(id);
		return state.details.get(id) ?? {};
	},
}));

type Hook = typeof import("./useProjectAvatars");
let hook: Hook;

beforeEach(async () => {
	state.storage.clear();
	state.files.clear();
	state.contents.clear();
	state.remote.clear();
	state.downloads.length = 0;
	state.details.clear();
	state.getProject.length = 0;
	// The hook keeps a launch's answers in module state: each test is a launch.
	vi.resetModules();
	hook = await import("./useProjectAvatars");
});

const project = (id: string, extra: Record<string, string> = {}) => ({ id, name: id, hostId: "mac", hostName: "Mac", ...extra });

async function render(projects: ReturnType<typeof project>[]) {
	const seen: { current: ReadonlyMap<string, string>; missing: string[]; unmount: () => void } = { current: new Map(), missing: [], unmount: () => {} };
	function Probe() {
		seen.current = hook.useProjectAvatars(projects as never, 156);
		seen.missing.push(...[...seen.current.values()].filter((uri) => !state.files.has(uri)));
		return null;
	}
	await act(async () => {
		const probe = create(createElement(Probe));
		seen.unmount = () => probe.unmount();
	});
	// Let the stored URLs, details and downloads settle.
	for (let tick = 0; tick < 5; tick++) await act(async () => { await Promise.resolve(); });
	return seen;
}

const key = hostedProjectKey({ id: "app", hostId: "mac" });

describe("useProjectAvatars", () => {
	it("draws a remembered picture from disk before the project's details answer", async () => {
		const url = "https://avatars.githubusercontent.com/u/7?v=4&s=156";
		state.storage.set("ao.projectAvatarUrls", JSON.stringify({ [key]: url }));
		state.files.add(`file:///cache/project-avatars/${hook.avatarFileName(url)}`);
		state.details.set("app", { repo: "https://github.com/acme/app.git", canonicalRepo: "acme/app", canonicalOwnerAvatarUrl: "https://avatars.githubusercontent.com/u/7?v=4" });
		const seen = await render([project("app")]);
		expect(seen.current.get(key)).toBe(`file:///cache/project-avatars/${hook.avatarFileName(url)}`);
	});

	it("takes the daemon's id-based picture, keeps it on disk, and remembers its URL", async () => {
		state.details.set("app", { repo: "https://github.com/old/app.git", canonicalRepo: "acme/app", canonicalOwnerAvatarUrl: "https://avatars.githubusercontent.com/u/7?v=4" });
		const seen = await render([project("app")]);
		const url = "https://avatars.githubusercontent.com/u/7?v=4&s=156";
		expect(state.downloads).toEqual([url]);
		expect(seen.current.get(key)).toBe(`file:///cache/project-avatars/${hook.avatarFileName(url)}`);
		expect(JSON.parse(state.storage.get("ao.projectAvatarUrls") ?? "{}")).toEqual({ [key]: url });
	});

	it("draws nothing from the network: the initials stay until the picture is on disk", async () => {
		const original = (await import("expo-file-system")).File.downloadFileAsync;
		const { File } = await import("expo-file-system");
		(File as unknown as { downloadFileAsync: unknown }).downloadFileAsync = () => new Promise(() => {});
		try {
			state.details.set("app", { repo: "https://github.com/acme/app.git" });
			const seen = await render([project("app")]);
			expect(seen.current.has(key)).toBe(false);
		} finally {
			(File as unknown as { downloadFileAsync: unknown }).downloadFileAsync = original;
		}
	});

	it("never hands out a picture before its file is in place", async () => {
		state.details.set("app", { repo: "https://github.com/acme/app.git" });
		const seen = await render([project("app")]);
		expect(seen.current.has(key)).toBe(true);
		expect(seen.missing).toEqual([]);
	});

	it("tries a failed first download again in the same launch, until the picture is there", async () => {
		vi.useFakeTimers();
		const { File } = await import("expo-file-system");
		const working = File.downloadFileAsync;
		const failing = vi.fn(async () => { throw new Error("offline"); });
		(File as unknown as { downloadFileAsync: unknown }).downloadFileAsync = failing;
		try {
			state.details.set("app", { repo: "https://github.com/acme/app.git" });
			const seen = await render([project("app")]);
			expect(seen.current.has(key)).toBe(false);
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(failing).toHaveBeenCalledTimes(2);
			(File as unknown as { downloadFileAsync: unknown }).downloadFileAsync = working;
			await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
			expect(state.files).toContain(seen.current.get(key));
			await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
			expect(state.downloads).toHaveLength(1);
		} finally {
			(File as unknown as { downloadFileAsync: unknown }).downloadFileAsync = working;
			vi.useRealTimers();
		}
	});

	it("stops trying once nothing shows the picture, and starts again when something does", async () => {
		vi.useFakeTimers();
		const { File } = await import("expo-file-system");
		const working = File.downloadFileAsync;
		const failing = vi.fn(async () => { throw new Error("offline"); });
		(File as unknown as { downloadFileAsync: unknown }).downloadFileAsync = failing;
		try {
			state.details.set("app", { repo: "https://github.com/acme/app.git" });
			const seen = await render([project("app")]);
			await act(async () => { seen.unmount(); });
			await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
			expect(failing).toHaveBeenCalledTimes(1);
			await render([project("app")]);
			expect(failing).toHaveBeenCalledTimes(2);
		} finally {
			(File as unknown as { downloadFileAsync: unknown }).downloadFileAsync = working;
			vi.useRealTimers();
		}
	});

	it("reads a Cloud project's picture from its own repository, asking no machine", async () => {
		const seen = await render([project("web", { hostId: "cloud", repo: "git@github.com:vercel/web.git" })]);
		expect(state.getProject).toEqual([]);
		expect(state.downloads).toEqual(["https://avatars.githubusercontent.com/vercel?s=156"]);
		expect(seen.current.get(hostedProjectKey({ id: "web", hostId: "cloud" }))).toMatch(/^file:\/\/\/cache\/project-avatars\//);
	});

	it("replaces a kept picture with an owner's new one of the same size", async () => {
		const url = "https://avatars.githubusercontent.com/acme?s=156";
		const kept = `file:///cache/project-avatars/${hook.avatarFileName(url)}`;
		state.files.add(kept);
		state.contents.set(kept, "old picture");
		state.remote.set(url, "new picture");
		await render([project("web", { hostId: "cloud", repo: "https://github.com/acme/web.git" })]);
		expect(state.contents.get(kept)).toBe("new picture");
	});

	it("keeps the other projects' remembered URLs when a Cloud project answers before they are read", async () => {
		const other = hostedProjectKey({ id: "api", hostId: "mac" });
		state.storage.set("ao.projectAvatarUrls", JSON.stringify({ [other]: "https://avatars.githubusercontent.com/u/9?v=4&s=156" }));
		await render([project("web", { hostId: "cloud", repo: "https://github.com/acme/web.git" })]);
		expect(JSON.parse(state.storage.get("ao.projectAvatarUrls") ?? "{}")).toEqual({
			[other]: "https://avatars.githubusercontent.com/u/9?v=4&s=156",
			[hostedProjectKey({ id: "web", hostId: "cloud" })]: "https://avatars.githubusercontent.com/acme?s=156",
		});
	});
});
