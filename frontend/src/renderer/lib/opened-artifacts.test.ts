import { beforeEach, describe, expect, it, vi } from "vitest";
import { artifactKey, artifactOpenedAt } from "./artifacts";
import { MAX_OPENED_ARTIFACTS, moveOpenedToArtifactIds, readOpenedArtifacts, recordArtifactOpened } from "./opened-artifacts";

describe("opened artifacts", () => {
	beforeEach(() => window.localStorage.clear());

	it("records and reads each artifact's last open", () => {
		recordArtifactOpened("a", new Date("2026-12-01T00:00:00Z"));
		recordArtifactOpened("b", new Date("2026-12-02T00:00:00Z"));
		recordArtifactOpened("a", new Date("2026-12-03T00:00:00Z"));
		const opened = readOpenedArtifacts();
		expect(opened.get("a")).toBe(Date.parse("2026-12-03T00:00:00Z"));
		expect(opened.get("b")).toBe(Date.parse("2026-12-02T00:00:00Z"));
	});

	it("moves an open saved by path to its artifact, so a new file at the old name does not take it", () => {
		const file = { id: "a1", path: "plan.md", name: "plan.md", kind: "markdown" as const, updatedAt: "2026-10-01T00:00:00Z", sessionId: "ao-1", sessionTitle: "Session" };
		recordArtifactOpened(artifactKey(file), new Date("2026-12-01T00:00:00Z"));
		expect(moveOpenedToArtifactIds([file])).toBe(true);
		expect(moveOpenedToArtifactIds([file])).toBe(false);
		const opened = readOpenedArtifacts();
		expect(artifactOpenedAt({ ...file, path: "final.md" }, opened)).toBe(Date.parse("2026-12-01T00:00:00Z"));
		expect(artifactOpenedAt({ ...file, id: "b1" }, opened)).toBeUndefined();
	});

	it("keeps only the newest opens", () => {
		for (let index = 0; index <= MAX_OPENED_ARTIFACTS; index += 1) recordArtifactOpened(`k${index}`, new Date(1_000_000 + index * 1000));
		const opened = readOpenedArtifacts();
		expect(opened.size).toBe(MAX_OPENED_ARTIFACTS);
		expect(opened.has("k0")).toBe(false);
		expect(opened.has(`k${MAX_OPENED_ARTIFACTS}`)).toBe(true);
	});

	it("reads nothing, and records nothing, when storage refuses", () => {
		const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("denied");
		});
		expect(readOpenedArtifacts().size).toBe(0);
		expect(() => recordArtifactOpened("a")).not.toThrow();
		getItem.mockRestore();
	});

	it("reads nothing from a damaged store", () => {
		window.localStorage.setItem("ao.artifacts.opened.v1", "{not json");
		expect(readOpenedArtifacts().size).toBe(0);
		window.localStorage.setItem("ao.artifacts.opened.v1", JSON.stringify({ a: "not a date", b: 3 }));
		expect(readOpenedArtifacts().size).toBe(0);
	});
});
