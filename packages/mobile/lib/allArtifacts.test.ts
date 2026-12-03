import { describe, expect, it } from "vitest";
import type { DashboardSession } from "./api";
import { allArtifacts } from "./allArtifacts";

const session = (id: string, artifacts: { path: string; updatedAt: string; registered?: boolean }[]) =>
	({ id, hostId: "mac", artifacts: artifacts.map((artifact) => ({ name: artifact.path, kind: "file", size: 1, ...artifact })) }) as unknown as DashboardSession;

describe("allArtifacts", () => {
	// Every worker's deliverables in one list, newest first, as desktop's Artifacts page gathers them.
	it("gathers every worker's deliverables, newest first", () => {
		const entries = allArtifacts([
			session("w1", [{ path: "report.md", updatedAt: "2026-12-01T10:00:00Z" }]),
			session("w2", [{ path: "page.html", updatedAt: "2026-12-02T10:00:00Z" }]),
		]);
		expect(entries.map((entry) => [entry.session.id, entry.artifact.path])).toEqual([["w2", "page.html"], ["w1", "report.md"]]);
	});

	// A worker that registered its deliverables lists those alone, as desktop does.
	it("keeps to a worker's registered files when it has any", () => {
		const entries = allArtifacts([session("w1", [{ path: "notes.md", updatedAt: "2026-12-01T10:00:00Z" }, { path: "report.md", updatedAt: "2026-12-01T09:00:00Z", registered: true }])]);
		expect(entries.map((entry) => entry.artifact.path)).toEqual(["report.md"]);
	});

	it("lists nothing when no worker made anything", () => {
		expect(allArtifacts([session("w1", [])])).toEqual([]);
	});
});
