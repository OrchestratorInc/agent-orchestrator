import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ download: vi.fn(), move: vi.fn(), disk: new Map<string, number>() }));

vi.mock("expo-crypto", async () => {
	const { createHash, randomUUID } = await import("node:crypto");
	return {
		digestStringAsync: async (_algorithm: string, value: string) => createHash("sha256").update(value).digest("hex"),
		CryptoDigestAlgorithm: { SHA256: "SHA-256" }, randomUUID,
	};
});
vi.mock("expo-file-system", () => {
	class Directory {
		exists = true;
		create() {}
		list() { return [...fixtures.disk.keys()].map((uri) => new File(this, uri.slice("file:///cache/".length))); }
	}
	class File {
		get name() { return this.uri.slice("file:///cache/".length); }
		info() { return { size: this.size, modificationTime: 0 }; }
		get exists() { return fixtures.disk.has(this.uri); }
		get size() { return fixtures.disk.get(this.uri) ?? 0; }
		uri: string;
		constructor(_parent: unknown, name: string) { this.uri = `file:///cache/${name}`; }
		delete() { fixtures.disk.delete(this.uri); }
		async move(destination: File) {
			await fixtures.move();
			fixtures.disk.set(destination.uri, this.size);
			this.delete();
			this.uri = destination.uri;
		}
		static downloadFileAsync = fixtures.download;
	}
	return { Directory, File, Paths: { cache: "cache" } };
});

import { LANE_LIMIT } from "../requestLanes";
import { MessageFileGoneError } from "../chat/messageFiles";
import { cloudAttachmentSource, downloadStatus } from "./attachmentFiles";
import { forgetCloudAccountCaches } from "./accountCaches";
import { forgetCloudAttachments } from "./attachmentCache";

const client = { baseUrl: "https://api.example", attachmentRequest: vi.fn(async () => ({ url: "https://api.example/a", headers: { Authorization: "Bearer t" } })) };
const file = (id: string) => ({ id, name: "shot.png", mimeType: "image/png", size: 10 });

beforeEach(() => {
	fixtures.disk.clear();
	fixtures.move.mockReset();
	fixtures.download.mockReset().mockImplementation(async (_url, destination) => {
		fixtures.disk.set(destination.uri, 10);
		return destination;
	});
	client.attachmentRequest.mockClear();
});

describe("a cloud message's file on the phone", () => {
	it("shares concurrent requests and recovers an evicted or truncated file", async () => {
		const load = () => cloudAttachmentSource(client, "a", "org", "s1")(file("recover"));
		const uri = await load();
		await expect(load()).resolves.toBe(uri);
		expect(fixtures.download).toHaveBeenCalledTimes(1);
		fixtures.disk.delete(uri);
		await Promise.all([load(), load()]);
		expect(fixtures.disk.get(uri)).toBe(10);
		expect(fixtures.download).toHaveBeenCalledTimes(2);
		fixtures.disk.set(uri, 4);
		await load();
		expect(fixtures.disk.get(uri)).toBe(10);
	});

	it("isolates matching attachment metadata by server, account, organization and session", async () => {
		const same = file("same");
		const first = await cloudAttachmentSource(client, "a", "org", "s1")(same);
		const second = await cloudAttachmentSource(client, "b", "org", "s1")(same);
		const elsewhere = await cloudAttachmentSource(client, "a", "other", "s1")(same);
		const another = await cloudAttachmentSource(client, "a", "org", "s2")(same);
		const server = await cloudAttachmentSource({ ...client, baseUrl: "https://other.example" }, "a", "org", "s1")(same);
		expect(new Set([first, second, elsewhere, another, server]).size).toBe(5);
	});

	it("drops a completion after the account changes without removing the replacement", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		fixtures.download.mockImplementationOnce(async (_url, destination) => {
			started.resolve();
			await finish.promise;
			fixtures.disk.set(destination.uri, 10);
			return destination;
		});
		const pending = cloudAttachmentSource(client, "a", "org", "s1")(file("late"));
		await started.promise;
		forgetCloudAccountCaches();
		const next = await cloudAttachmentSource(client, "b", "org", "s1")(file("late"));
		finish.resolve();
		await expect(pending).rejects.toThrow();
		expect([...fixtures.disk.keys()]).toEqual([next]);
	});

	it("limits native downloads, cancels the queue on reset and reuses capacity", async () => {
		const start = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const source = cloudAttachmentSource(client, "a", "org", "s1");
		const slots = LANE_LIMIT - 2;
		fixtures.download.mockImplementation(async (_url, destination) => {
			if (fixtures.download.mock.calls.length === slots) start.resolve();
			await finish.promise;
			fixtures.disk.set(destination.uri, 10);
		});
		const requests = Promise.allSettled(Array.from({ length: 8 }, (_, i) => source(file(String(i)))));
		await start.promise;
		await new Promise((done) => setTimeout(done, 0));
		forgetCloudAccountCaches();
		finish.resolve();
		const results = await requests;
		expect(fixtures.download).toHaveBeenCalledTimes(slots);
		expect(results.every((result) => result.status === "rejected")).toBe(true);
		expect(fixtures.disk.size).toBe(0);
		const next = await cloudAttachmentSource(client, "b", "org", "s1")(file("new"));
		expect(fixtures.disk.get(next)).toBe(10);
	});

	it("removes abandoned partial files and bounds completed cache bytes while a download is active", async () => {
		const start = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const source = cloudAttachmentSource(client, "a", "org", "s1");
		const abandoned = "file:///cache/account-pending-abandoned.part";
		const old = "file:///cache/old.png";
		fixtures.disk.set(abandoned, 1);
		fixtures.disk.set(old, 200 * 1024 * 1024);
		fixtures.download.mockImplementationOnce(async (_url, destination) => {
			fixtures.disk.set(destination.uri, 10);
			start.resolve();
			await finish.promise;
		});
		const pending = source(file("active"));
		await start.promise;
		const uri = await source(file("completed"));
		await new Promise((done) => setTimeout(done, 0));
		finish.resolve();
		const active = await pending;
		expect(new Set(fixtures.disk.keys())).toEqual(new Set([active, uri]));
	});

	it("clears only the signed-out account's copies and removes incomplete transfers", async () => {
		const first = cloudAttachmentSource(client, "a", "org", "s1");
		await first(file("one"));
		const other = await cloudAttachmentSource(client, "b", "org", "s1")(file("one"));
		fixtures.download.mockImplementationOnce(async (_url, target) => { fixtures.disk.set(target.uri, 3); });
		await expect(first(file("short"))).rejects.toThrow();
		expect(fixtures.disk.size).toBe(2);
		await forgetCloudAttachments("a");
		expect([...fixtures.disk.keys()]).toEqual([other]);
	});

	it("cleans up after a rejected move and permits retry", async () => {
		const source = cloudAttachmentSource(client, "a", "org", "s1");
		fixtures.move.mockRejectedValueOnce(new Error("Cannot move"));
		await expect(source(file("rejected"))).rejects.toThrow("Cannot move");
		expect(fixtures.disk.size).toBe(0);
		const uri = await source(file("rejected"));
		expect(fixtures.disk.get(uri)).toBe(10);
	});

	it("waits for a stale move to release the same destination before publishing a replacement", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		fixtures.move.mockImplementationOnce(() => {
			started.resolve();
			return finish.promise;
		});
		const pending = cloudAttachmentSource(client, "a", "org", "s1")(file("moving"));
		await started.promise;
		forgetCloudAccountCaches();
		const replacement = cloudAttachmentSource(client, "a", "org", "s1")(file("moving"));
		await new Promise((done) => setTimeout(done, 0));
		const beforeRelease = fixtures.download.mock.calls.length;
		finish.resolve();
		await expect(pending).rejects.toThrow("workspace changed");
		const uri = await replacement;
		expect(beforeRelease).toBe(1);
		expect(fixtures.download).toHaveBeenCalledTimes(2);
		expect([...fixtures.disk.keys()]).toEqual([uri]);
	});

	it("reads the status a failed download reports", () => {
		expect(downloadStatus(new Error("UnableToDownloadException: Unable to download a file: response has status 404"))).toBe(404);
		expect(downloadStatus(new Error("Unable to download a file: response has status: 404"))).toBe(404);
		expect(downloadStatus(new Error("The Internet connection appears to be offline."))).toBeUndefined();
	});

	// Archiving a cloud session deletes its attachments, and restoring it does not
	// bring them back: the control plane answers 404 from then on.
	it("says a file the control plane no longer has is gone, and does not ask for it again", async () => {
		fixtures.download.mockRejectedValue(new Error("Unable to download a file: response has status 404"));
		await expect(cloudAttachmentSource(client, "a", "org", "s1")(file("gone"))).rejects.toBeInstanceOf(MessageFileGoneError);
		await expect(cloudAttachmentSource(client, "a", "org", "s1")(file("gone"))).rejects.toBeInstanceOf(MessageFileGoneError);
		expect(fixtures.download).toHaveBeenCalledTimes(1);
	});

	it("tries any other failure again the next time the file is shown", async () => {
		fixtures.download.mockRejectedValueOnce(new Error("The Internet connection appears to be offline."));
		await expect(cloudAttachmentSource(client, "a", "org", "s1")(file("flaky"))).rejects.not.toBeInstanceOf(MessageFileGoneError);
		await expect(cloudAttachmentSource(client, "a", "org", "s1")(file("flaky"))).resolves.toMatch(/\.png$/);
		expect(fixtures.download).toHaveBeenCalledTimes(2);
	});
});
