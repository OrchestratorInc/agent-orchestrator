import { describe, expect, it } from "vitest";
import { keptArtifactFiles } from "../../shared/artifacts/library";
import type { DashboardSession, KeptArtifactSet } from "./api";
import { allArtifacts, filterArtifacts } from "./allArtifacts";
import type { SessionArtifact } from "./artifacts";

type FileSpec = { path: string; updatedAt: string; registered?: boolean };
const files = (specs: FileSpec[]) => specs.map((spec) => ({ name: spec.path, kind: "file", size: 1, ...spec })) as unknown as SessionArtifact[];
const session = (id: string, specs: FileSpec[], extra: Partial<DashboardSession> = {}) =>
	({ id, displayName: `Worker ${id}`, artifacts: files(specs), ...extra }) as unknown as DashboardSession;
const kept = (sessionId: string, specs: FileSpec[], sessionDeleted = true): KeptArtifactSet => ({ sessionId, title: `Kept ${sessionId}`, sessionDeleted, artifacts: files(specs) });
const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00Z`;
const listed = (entries: ReturnType<typeof allArtifacts>) => entries.map((entry) => [entry.sessionId, entry.artifact.path]);

describe("allArtifacts", () => {
	// Desktop's Artifacts page lists every session's deliverables, newest first.
	it("gathers every session's deliverables, newest first", () => {
		const entries = allArtifacts([{ hostId: "mac", library: [session("w1", [{ path: "report.md", updatedAt: at(10) }]), session("w2", [{ path: "page.html", updatedAt: at(11) }])] }]);
		expect(listed(entries)).toEqual([["w2", "page.html"], ["w1", "report.md"]]);
		expect(entries[0]).toMatchObject({ hostId: "mac", title: "Worker w2" });
	});

	// The board's poll leaves orchestrators out; their files belong on the page, titled as desktop titles them.
	it("lists orchestrators' files under Orchestrator", () => {
		const entries = allArtifacts([{ library: [session("app-orchestrator", [{ path: "plan.md", updatedAt: at(9) }], { kind: "orchestrator" })] }]);
		expect(entries.map((entry) => entry.title)).toEqual(["Orchestrator"]);
	});

	// An archived session's files stay listed, view only.
	it("keeps an archived session's files, marked archived", () => {
		const entries = allArtifacts([{ library: [session("w1", [{ path: "done.md", updatedAt: at(9) }], { isTerminated: true })] }]);
		expect(entries).toMatchObject([{ sessionId: "w1", archived: true }]);
	});

	// Files kept after their session was deleted join the list, unless that session is still listed.
	it("adds kept files, once", () => {
		const entries = allArtifacts([{
			library: [session("w1", [{ path: "a.md", updatedAt: at(9) }])],
			kept: [kept("gone", [{ path: "b.md", updatedAt: at(10) }]), kept("w1", [{ path: "a.md", updatedAt: at(9) }], false)],
		}]);
		expect(listed(entries)).toEqual([["gone", "b.md"], ["w1", "a.md"]]);
		expect(entries[0]).toMatchObject({ title: "Kept gone", archived: true, kept: "session-deleted" });
	});

	// The board polls more often than the page reads, so its row is the fresher one.
	it("prefers the board's live row to the library's", () => {
		const entries = allArtifacts([{
			library: [session("w1", [{ path: "old.md", updatedAt: at(8) }])],
			live: [session("w1", [{ path: "old.md", updatedAt: at(8) }, { path: "new.md", updatedAt: at(12) }])],
		}]);
		expect(listed(entries)).toEqual([["w1", "new.md"], ["w1", "old.md"]]);
	});

	// Before the library is read, the board's rows stand in.
	it("lists the board's rows until the library is read", () => {
		expect(listed(allArtifacts([{ live: [session("w1", [{ path: "a.md", updatedAt: at(9) }])] }]))).toEqual([["w1", "a.md"]]);
	});

	// Two machines can hold sessions with the same id; each file keeps its own key.
	it("keys each file by machine, session and path", () => {
		const entries = allArtifacts([
			{ hostId: "a", library: [session("w1", [{ path: "r.md", updatedAt: at(9) }])] },
			{ hostId: "b", library: [session("w1", [{ path: "r.md", updatedAt: at(10) }])] },
		]);
		expect(new Set(entries.map((entry) => entry.key)).size).toBe(2);
		expect(entries.map((entry) => entry.hostId)).toEqual(["b", "a"]);
	});

	// A worker that registered its deliverables lists those alone, as desktop does.
	it("keeps to a session's registered files when it has any", () => {
		const entries = allArtifacts([{ library: [session("w1", [{ path: "notes.md", updatedAt: at(10) }, { path: "report.md", updatedAt: at(9), registered: true }])] }]);
		expect(entries.map((entry) => entry.artifact.path)).toEqual(["report.md"]);
		expect(entries[0].files.map((file) => file.path)).toEqual(["notes.md", "report.md"]);
	});

	it("lists nothing when nothing was made", () => {
		expect(allArtifacts([{ library: [session("w1", [])] }])).toEqual([]);
	});
});

describe("filterArtifacts", () => {
	const entries = allArtifacts([
		{ hostId: "mac", library: [session("w1", [{ path: "shot.png", updatedAt: at(12) }, { path: "report.md", updatedAt: at(11) }], { displayName: "Fix login" })] },
		{ hostId: "box", library: [session("w2", [{ path: "demo.mp4", updatedAt: at(10) }, { path: "page.html", updatedAt: at(9) }], { displayName: "Speed up" })] },
	]);
	const paths = (filter: Parameters<typeof filterArtifacts>[1]) => filterArtifacts(entries, filter).map((entry) => entry.artifact.path);

	it("keeps everything with no filter", () => {
		expect(paths({ query: "" })).toEqual(["shot.png", "report.md", "demo.mp4", "page.html"]);
	});

	// Desktop's types: images, videos, and everything else as documents.
	it("filters by file type", () => {
		expect(paths({ query: "", type: "image" })).toEqual(["shot.png"]);
		expect(paths({ query: "", type: "video" })).toEqual(["demo.mp4"]);
		expect(paths({ query: "", type: "document" })).toEqual(["report.md", "page.html"]);
	});

	it("filters by machine", () => {
		expect(paths({ query: "", hostId: "box" })).toEqual(["demo.mp4", "page.html"]);
	});

	// A search matches the file's name or where it came from, ignoring case and spaces around it.
	it("searches names and where files came from", () => {
		expect(paths({ query: "  REPORT " })).toEqual(["report.md"]);
		expect(paths({ query: "speed" })).toEqual(["demo.mp4", "page.html"]);
		expect(paths({ query: "speed", type: "video" })).toEqual(["demo.mp4"]);
		expect(paths({ query: "nothing" })).toEqual([]);
	});
});

describe("keptArtifactFiles", () => {
	// Shared with desktop: newest first, then by path, with an unreadable time last.
	it("orders kept files newest first, then by path", () => {
		const ordered = keptArtifactFiles(files([{ path: "b.md", updatedAt: at(9) }, { path: "a.md", updatedAt: at(9) }, { path: "c.md", updatedAt: "never" }, { path: "d.md", updatedAt: at(11) }]));
		expect(ordered.map((file) => file.path)).toEqual(["d.md", "a.md", "b.md", "c.md"]);
	});
});
