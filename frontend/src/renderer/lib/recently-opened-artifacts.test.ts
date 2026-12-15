// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	MAX_RECENT_SHARED_ARTIFACTS,
	readRecent,
	recentFromView,
	recentStorageKey,
	removeRecent,
	serializeRecent,
	upsertRecent,
	type RecentSharedArtifact,
} from "./recently-opened-artifacts";

function entry(linkId: string, openedAt: string, extra: Partial<RecentSharedArtifact> = {}): RecentSharedArtifact {
	return { linkId, name: `${linkId}.md`, contentType: "text/markdown", access: "anyone", updatedAt: "2030-01-01T00:00:00Z", openedAt, ...extra };
}

describe("recently opened artifacts", () => {
	it("keys each account's list by control plane and user, and none while signed out", () => {
		expect(recentStorageKey("https://cp.test", "user-1")).toBe("ao.artifacts.recentlyOpened.v1:https://cp.test|user-1");
		expect(recentStorageKey("https://cp.test", "user-1")).not.toBe(recentStorageKey("https://cp.test", "user-2"));
		expect(recentStorageKey("https://cp.test", "user-1")).not.toBe(recentStorageKey("https://staging.cp.test", "user-1"));
		expect(recentStorageKey("", "user-1")).toBeNull();
		expect(recentStorageKey("https://cp.test", "")).toBeNull();
	});

	it("keeps a reference from the view, never its content URL or view token", () => {
		const recent = recentFromView({
			linkId: "roadmap", name: "roadmap.md", contentType: "text/markdown", updatedAt: "2030-01-01T00:00:00Z",
			viewerUrl: "https://orchestrator.inc/artifact/roadmap",
			...{ contentUrl: "https://roadmap.share.test/?vt=secret-token", size: 10 },
		}, "2030-02-01T00:00:00Z");
		expect(recent).toEqual({
			linkId: "roadmap", name: "roadmap.md", contentType: "text/markdown", access: "anyone",
			viewerUrl: "https://orchestrator.inc/artifact/roadmap", updatedAt: "2030-01-01T00:00:00Z", openedAt: "2030-02-01T00:00:00Z",
		});
		expect(JSON.stringify(recent)).not.toContain("secret-token");
	});

	it("moves a link opened again to the top with its newer details", () => {
		const list = [entry("b", "2030-01-02T00:00:00Z"), entry("a", "2030-01-01T00:00:00Z")];
		const result = upsertRecent(list, entry("a", "2030-01-03T00:00:00Z", { name: "renamed.md" }));
		expect(result.added).toBe(false);
		expect(result.entries.map((item) => [item.linkId, item.name])).toEqual([["a", "renamed.md"], ["b", "b.md"]]);
	});

	it("drops the oldest past the limit", () => {
		let list: RecentSharedArtifact[] = [];
		for (let index = 0; index < MAX_RECENT_SHARED_ARTIFACTS; index += 1) {
			list = upsertRecent(list, entry(`l${index}`, new Date(Date.UTC(2030, 0, 1, index)).toISOString())).entries;
		}
		const result = upsertRecent(list, entry("newest", "2031-01-01T00:00:00Z"));
		expect(result).toMatchObject({ added: true, evicted: true });
		expect(result.entries).toHaveLength(MAX_RECENT_SHARED_ARTIFACTS);
		expect(result.entries[0]!.linkId).toBe("newest");
		expect(result.entries.some((item) => item.linkId === "l0")).toBe(false);
	});

	it("removes one link", () => {
		expect(removeRecent([entry("a", "2030-01-01T00:00:00Z"), entry("b", "2030-01-02T00:00:00Z")], "a").map((item) => item.linkId)).toEqual(["b"]);
	});

	it("reads back what it wrote", () => {
		const list = [entry("b", "2030-01-02T00:00:00Z"), entry("a", "2030-01-01T00:00:00Z")];
		expect(readRecent(serializeRecent(list))).toEqual(list);
	});

	it("reads nothing from corrupt, unknown or missing data", () => {
		expect(readRecent(null)).toEqual([]);
		expect(readRecent("{not json")).toEqual([]);
		expect(readRecent(JSON.stringify({ version: 2, entries: [entry("a", "2030-01-01T00:00:00Z")] }))).toEqual([]);
		expect(readRecent(JSON.stringify({ version: 1 }))).toEqual([]);
		expect(readRecent(JSON.stringify([entry("a", "2030-01-01T00:00:00Z")]))).toEqual([]);
	});

	it("drops invalid entries, duplicate links and foreign viewer pages, and clamps long names", () => {
		const raw = JSON.stringify({ version: 1, entries: [
			entry("good", "2030-01-03T00:00:00Z", { name: "x".repeat(1000), viewerUrl: "javascript:alert(1)" }),
			entry("good", "2030-01-01T00:00:00Z"),
			{ ...entry("bad-access", "2030-01-02T00:00:00Z"), access: "public" },
			{ ...entry("bad-date", "2030-01-02T00:00:00Z"), openedAt: "yesterday" },
			{ ...entry("Bad ID!", "2030-01-02T00:00:00Z") },
			entry("staging", "2030-01-02T00:00:00Z", { viewerUrl: "https://staging.orchestrator.test/artifact/staging" }),
			"not an entry",
		] });
		const read = readRecent(raw);
		expect(read.map((item) => item.linkId)).toEqual(["good", "staging"]);
		expect(read[0]!.name).toHaveLength(300);
		expect(read[0]!.viewerUrl).toBeUndefined();
		expect(read[1]!.viewerUrl).toBe("https://staging.orchestrator.test/artifact/staging");
	});
});
