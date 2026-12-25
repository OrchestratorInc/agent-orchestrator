import { describe, expect, it } from "vitest";
import { combinableWith, joinOrchestratorPlaces, SEPARATE_PLACES } from "./orchestrator-places";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

const identity = (orchestratorId?: string) => ({ name: "Ops", color: "blue", setUp: true, nameSet: true, ...(orchestratorId ? { orchestratorId } : {}) });

function orchestrator(id: string, over: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return { id, kind: "orchestrator", status: "idle", title: id, workspaceId: "", workspaceName: "", branch: "", updatedAt: "2026-12-25T00:00:00Z", createdAt: "2026-12-25T00:00:00Z", ...over } as WorkspaceSession;
}

function project(id: string, over: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
	return { id, name: id, path: `/code/${id}`, sessions: [], identity: identity("orc_1"), ...over } as WorkspaceSummary;
}

const cloud = (id: string, over: Partial<WorkspaceSummary> = {}) => project(id, { kind: "cloud", path: "", cloudOrgId: "org", cloudCreatedByUserId: "me", ...over });

describe("joinOrchestratorPlaces", () => {
	it("joins the projects of one orchestrator and puts the place that runs it first", () => {
		const here = project("here");
		const there = cloud("there", { sessions: [orchestrator("c1")] });
		const places = joinOrchestratorPlaces([here, there], { cloudUserId: "me" });
		expect(places.homeOf(here)).toBe(there);
		expect(places.homeOf(there)).toBe(there);
		expect(places.placesOf(here)).toEqual([there, here]);
		expect(places.doubles).toEqual([]);
	});

	it("keeps one row key wherever the orchestrator runs", () => {
		const here = project("here", { sessions: [orchestrator("l1")] });
		const there = cloud("there");
		const before = joinOrchestratorPlaces([here, there], { cloudUserId: "me" });
		const after = joinOrchestratorPlaces([{ ...here, sessions: [] }, { ...there, sessions: [orchestrator("c1")] }], { cloudUserId: "me" });
		expect(before.rowKey("there")).toBe(before.rowKey("here"));
		expect(after.rowKey("there")).toBe(before.rowKey("here"));
	});

	it("keeps one row for a worker while a move has it in two places", () => {
		const worker = (id: string, title: string, branch: string, over: Partial<WorkspaceSession> = {}) => orchestrator(id, { kind: "worker", title, branch, ...over });
		const copies = (here: WorkspaceSession[], there: WorkspaceSession[], moves: { moving?: string[]; moved?: string[] }) => [...joinOrchestratorPlaces(
			[project("here", { sessions: here }), cloud("there", { sessions: there })],
			{ cloudUserId: "me", moves: { moving: new Set(moves.moving), moved: new Set(moves.moved) } },
		).copies];
		const source = worker("c1", "Fix it", "ao/c1");
		const others = [worker("l8", "Fix it", "ao/l8"), worker("l9", "Other", "")];
		// Being made: it has its name first, then the branch. Another worker of that name has a branch of its own.
		expect(copies([worker("l1", "Fix it", ""), ...others], [source], { moving: ["c1"] })).toEqual(["l1"]);
		expect(copies([worker("l1", "Renamed", "ao/c1"), ...others], [source], { moving: ["c1"] })).toEqual(["l1"]);
		// Done: the one that stays is shown at once, and the old one until it is there.
		expect(copies([worker("l1", "Fix it", "ao/c1"), ...others], [source], { moving: ["c1"], moved: ["c1"] })).toEqual(["c1"]);
		expect(copies(others, [source], { moved: ["c1"] })).toEqual([]);
		// The other way round.
		expect(copies([worker("l1", "Fix it", "ao/l1")], [worker("c2", "Fix it", "ao/l1")], { moving: ["l1"] })).toEqual(["c2"]);
		expect(copies([worker("l1", "Fix it", "ao/l1")], [worker("c2", "Fix it", "ao/l1")], { moved: ["l1"] })).toEqual(["l1"]);
		// Nothing is hidden without a move, and never what has ended.
		expect(copies([worker("l1", "Fix it", "ao/c1")], [source], {})).toEqual([]);
		expect(copies([worker("l1", "Fix it", "ao/c1", { isTerminated: true })], [source], { moving: ["c1"] })).toEqual([]);
	});

	it("falls back to this computer when no place runs the orchestrator", () => {
		const here = project("here");
		const places = joinOrchestratorPlaces([project("far", { hostId: "h1" }), cloud("there"), here], { cloudUserId: "me" });
		expect(places.placesOf(here).map((place) => place.id)).toEqual(["here", "there", "far"]);
	});

	it("never joins by repository or name, only by id or link", () => {
		const here = project("here", { name: "ao", repo: "https://github.com/o/ao", identity: identity("orc_1") });
		const there = cloud("there", { name: "ao", repo: "https://github.com/o/ao", identity: identity("orc_2") });
		expect(joinOrchestratorPlaces([here, there], { cloudUserId: "me" })).toBe(SEPARATE_PLACES);
		const linked = joinOrchestratorPlaces([here, there], { cloudUserId: "me", links: [{ projectId: "here", cloudProjectId: "there", places: [] }] });
		expect(linked.homeOf(there)).toBe(here);
	});

	it("joins a remote host's project that a link names, but not this computer listed among the places", () => {
		const here = project("here", { identity: identity("a") });
		const there = cloud("there", { identity: identity("b") });
		const far = project("far", { hostId: "h2", identity: identity("c") });
		const places = joinOrchestratorPlaces([here, there, far], {
			cloudUserId: "me",
			links: [{ projectId: "here", cloudProjectId: "there", hostId: "h1", places: [{ place: "h1", localProjectId: "here" }, { place: "h2", localProjectId: "far" }] }],
		});
		expect(places.placesOf(far).map((place) => place.id)).toEqual(["here", "there", "far"]);
	});

	it("leaves out a Cloud project that is shared or that someone else made", () => {
		const here = project("here");
		expect(joinOrchestratorPlaces([here, cloud("there", { cloudCreatedByUserId: "someone" })], { cloudUserId: "me" })).toBe(SEPARATE_PLACES);
		expect(joinOrchestratorPlaces([here, cloud("there", { shared: { ownerName: "Someone" } as unknown as WorkspaceSummary["shared"] })], { cloudUserId: "me" })).toBe(SEPARATE_PLACES);
	});

	it("keeps two running orchestrators apart and names them, with the empty places at the first", () => {
		const here = project("here", { sessions: [orchestrator("l1")] });
		const there = cloud("there", { sessions: [orchestrator("c1")] });
		const far = project("far", { hostId: "h1" });
		const places = joinOrchestratorPlaces([here, there, far], { cloudUserId: "me" });
		expect(places.homeOf(there)).toBe(there);
		expect(places.placesOf(here).map((place) => place.id)).toEqual(["here", "far"]);
		expect(places.doubles).toEqual([[here, there]]);
	});

	it("stays where the orchestrator ended last, so a new one starts there and not here as well", () => {
		const ended = (id: string, updatedAt: string, over: Partial<WorkspaceSession> = {}) => orchestrator(id, { isTerminated: true, updatedAt, ...over });
		const here = project("here", { sessions: [ended("l1", "2026-12-25T01:00:00Z")] });
		const there = cloud("there", { sessions: [ended("c1", "2026-12-25T02:00:00Z")] });
		const home = (projects: WorkspaceSummary[], leaving?: string[]) => joinOrchestratorPlaces(projects, { cloudUserId: "me", leaving: new Set(leaving) }).homeOf(here).id;
		expect(home([here, there])).toBe("there");
		expect(home([{ ...here, sessions: [ended("l2", "2026-12-25T03:00:00Z")] }, there])).toBe("here");
		// One that moved away did not end where it was.
		expect(home([{ ...here, sessions: [ended("l2", "2026-12-25T03:00:00Z", { movedTo: { orgId: "org", sessionId: "c1" } })] }, there])).toBe("there");
		expect(home([here, there], ["c1"])).toBe("here");
	});

	it("counts an ended orchestrator as not running", () => {
		const here = project("here", { sessions: [orchestrator("l1", { isTerminated: true })] });
		const there = cloud("there", { sessions: [orchestrator("c1")] });
		const places = joinOrchestratorPlaces([here, there], { cloudUserId: "me" });
		expect(places.homeOf(here)).toBe(there);
		expect(places.doubles).toEqual([]);
	});

	it("keeps the source as home while its orchestrator moves, then hands over without a double", () => {
		const here = project("here", { sessions: [orchestrator("l1")] });
		const there = cloud("there");
		const moving = { cloudUserId: "me", leaving: new Set(["l1"]) };
		expect(joinOrchestratorPlaces([here, there], moving).homeOf(there)).toBe(here);
		const arrived = joinOrchestratorPlaces([here, { ...there, sessions: [orchestrator("c1")] }], moving);
		expect(arrived.homeOf(here).id).toBe("there");
		expect(arrived.doubles).toEqual([]);
	});

	it("changes nothing for projects with one place", () => {
		expect(joinOrchestratorPlaces([project("a", { identity: identity("x") }), project("b", { identity: identity("y") }), project("c", { identity: identity() }), project("d", { identity: identity() })])).toBe(SEPARATE_PLACES);
	});
});

describe("combinableWith", () => {
	const repo = { repoKey: "github.com/o/ao" };
	const here = project("here", { ...repo, identity: identity("orc_1"), sessions: [orchestrator("l1")] });
	const there = cloud("there", { repo: "https://github.com/o/ao", identity: identity("orc_2"), sessions: [orchestrator("c1")] });
	const find = (of: WorkspaceSummary, all: WorkspaceSummary[], links: Parameters<typeof joinOrchestratorPlaces>[1] = {}) =>
		combinableWith(of, all, joinOrchestratorPlaces(all, { cloudUserId: "me", ...links }), "me");

	it("finds the other orchestrator of the same repository, from either side", () => {
		expect(find(here, [here, there])).toBe(there);
		expect(find(there, [here, there])).toBe(here);
	});
	it("finds two running orchestrators of one linked project", () => {
		const links = { links: [{ projectId: "here", cloudProjectId: "there", places: [] }] };
		const other = { ...there, repo: "https://github.com/o/other" };
		expect(find(here, [here, other], links)).toBe(other);
		expect(find(other, [here, other], links)).toBe(here);
	});
	it("offers nothing once they are one, when only one runs, or when several could be meant", () => {
		const ended = { ...there, sessions: [] };
		expect(find(here, [here, ended])).toBeUndefined();
		expect(find(here, [here, ended], { links: [{ projectId: "here", cloudProjectId: "there", places: [] }] })).toBeUndefined();
		expect(find(here, [here, there, cloud("again", { ...there, id: "again", identity: identity("orc_3") })])).toBeUndefined();
	});
	it("offers nothing to one that already has its place on the other side", () => {
		const places = { links: [{ projectId: "here", cloudProjectId: "side", places: [] }] };
		const side = cloud("side", { repo: "https://github.com/o/ao", identity: identity("orc_1") });
		expect(find(here, [here, side, there], places)).toBeUndefined();
		expect(find(there, [here, side, there], places)).toBeUndefined();
		const nearby = project("nearby", { ...repo, identity: identity("orc_2") });
		expect(find(there, [here, there, nearby])).toBeUndefined();
		expect(find(here, [here, there, nearby])).toBeUndefined();
	});
	it("offers nothing when two of the same side could be meant", () => {
		const second = project("second", { ...repo, identity: identity("orc_3"), sessions: [orchestrator("l2")] });
		for (const one of [here, second, there]) expect(find(one, [here, second, there])).toBeUndefined();
	});
	it("leaves other people's, other repositories' and remote hosts' orchestrators alone", () => {
		expect(find(here, [here, { ...there, cloudCreatedByUserId: "them" }])).toBeUndefined();
		expect(find(here, [here, { ...there, shared: {} }])).toBeUndefined();
		expect(find(here, [here, { ...there, repo: "https://github.com/o/other" }])).toBeUndefined();
		const far = project("far", { ...repo, hostId: "h1", identity: identity("orc_4"), sessions: [orchestrator("r1")] });
		expect(find(far, [here, there, far])).toBeUndefined();
	});
	it("does not count an orchestrator that is on its way out", () => {
		expect(find(here, [{ ...here, sessions: [orchestrator("l1", { moveStarted: "2026-12-25T00:00:00Z" } as Partial<WorkspaceSession>)] }, there])).toBe(there);
		expect(find({ ...here, sessions: [orchestrator("l1", { moveStarted: "2026-12-25T00:00:00Z" } as Partial<WorkspaceSession>)] }, [here, there])).toBeUndefined();
	});
});
