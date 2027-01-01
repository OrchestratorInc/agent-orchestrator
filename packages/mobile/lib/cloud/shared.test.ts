import { describe, expect, it, vi } from "vitest";
import { CloudError } from "./errors";
import {
	cloudSessionOrg,
	cloudShareOf,
	groupSharedProjects,
	listNames,
	loadSharedProjects,
	participantBatches,
	participantRoles,
	sharedAccessLabel,
	sharedProjectLines,
	sharedSessionVia,
	type SharedCloudProject,
} from "./shared";
import { createSharedProjectRows } from "./sharedRows";
import type { CloudProject, CloudSession, CloudSharedProject, CloudSharedSessionParticipants } from "./types";

const project = (id: string, orgId = "org-b", extra: Partial<CloudProject> = {}): CloudProject => ({
	id, orgId, displayName: id, repositoryUrl: "", defaultBranch: "main", config: {} as CloudProject["config"], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...extra,
});
const session = (id: string, projectId: string, extra: Partial<CloudSession> = {}): CloudSession => ({
	id, orgId: "org-b", projectId, kind: "worker", harness: "claude-code", status: "working", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z", ...extra,
} as CloudSession);
const share = (projectId: string, extra: Partial<CloudSharedProject> = {}): CloudSharedProject => ({
	grant: { id: `g-${projectId}-${extra.sessionId ?? "all"}`, role: "viewer", status: "active", deniedCommands: [], redeemedAt: "2026-12-01T00:00:00Z" },
	project: project(projectId, extra.project?.orgId),
	...extra,
});

describe("shared projects, as the desktop reads them", () => {
	it("group one project shared whole and per session once, and leave out the organization the phone works in", () => {
		const groups = groupSharedProjects([
			share("p1", { sharedByName: "Ana" }),
			share("p1", { sessionId: "s1", sharedByName: "Ben", viaTeamName: "Platform" }),
			share("p2", { project: project("p2", "org-a") }),
		], "org-a");
		expect(groups.map((group) => group.length)).toEqual([2]);
	});

	it("say who shared a project and through which teams", () => {
		const whole = cloudShareOf([share("p1", { sharedByName: "Ana", viaTeamName: "Platform" }), share("p1", { sessionId: "s1", sharedByName: "Ben" })]);
		expect(sharedProjectLines(whole)).toEqual(["Shared by Ana", "Through Platform"]);
		// Without a whole-project share, every session shared on its own counts.
		const sessions = cloudShareOf([
			share("p1", { sessionId: "s1", sharedByName: "Ana", viaTeamName: "Platform" }),
			share("p1", { sessionId: "s2", sharedByName: "Ben", viaTeamName: "Design" }),
		]);
		expect(sharedProjectLines(sessions)).toEqual(["Shared by Ana and Ben", "Through Platform and Design"]);
		expect(sharedProjectLines(cloudShareOf([share("p1")]))).toEqual(["Shared with you"]);
		expect(listNames(["A", "B", "C", "D", "E"])).toBe("A, B, C and 2 more");
	});

	it("name the team a session reaches the person through: its own share's, else the whole project's", () => {
		const both = cloudShareOf([share("p1", { viaTeamName: "Platform" }), share("p1", { sessionId: "s1" }), share("p1", { sessionId: "s2", viaTeamName: "Design" })]);
		expect(sharedSessionVia(both, "s1")).toBeUndefined();
		expect(sharedSessionVia(both, "s2")).toBe("Design");
		expect(sharedSessionVia(both, "s3")).toBe("Platform");
	});

	it("label access as the desktop's tag does, and nothing until the role is read", () => {
		expect(sharedAccessLabel({ role: "viewer" })).toBe("Can watch");
		expect(sharedAccessLabel({ role: "editor", via: "Platform" })).toBe("Can write · via Platform");
		expect(sharedAccessLabel({ via: "Platform" })).toBeUndefined();
	});

	it("take each session's role from the participants the control plane lists", () => {
		const sessions: CloudSharedSessionParticipants[] = [
			{ sessionId: "s1", participants: [{ userId: "owner", name: "O", role: "owner", present: false, state: "idle" }, { userId: "me", name: "Me", role: "editor", present: false, state: "idle" }] },
			{ sessionId: "s2", participants: [{ userId: "me", name: "Me", role: "viewer", present: true, state: "idle" }] },
			{ sessionId: "s3", participants: [{ userId: "owner", name: "O", role: "owner", present: false, state: "idle" }] },
		];
		expect([...participantRoles(sessions, "me")]).toEqual([["s1", "editor"], ["s2", "viewer"]]);
		expect(participantBatches(["a", "b", "c"], 2)).toEqual([["a", "b"], ["c"]]);
	});
});

describe("loadSharedProjects", () => {
	const client = (overrides: Partial<Parameters<typeof loadSharedProjects>[0]> = {}) => ({
		listSharedProjects: vi.fn(async () => ({ shared: [share("p1", { sharedByName: "Ana" }), share("p2", { sessionId: "s3", viaTeamName: "Platform" })] })),
		listSharedProjectSessions: vi.fn(async (_orgId: string, projectId: string) => ({
			sessions: projectId === "p1" ? [session("s1", "p1"), session("s2", "p1", { isTerminated: true })] : [session("s3", "p2", { updatedAt: "2026-12-03T00:00:00Z" })],
		})),
		listSessionParticipants: vi.fn(async (_orgId: string, ids: readonly string[]) => ({
			sessions: ids.map((sessionId) => ({ sessionId, participants: [{ userId: "me", name: "Me", role: sessionId === "s1" ? "editor" as const : "viewer" as const, present: false, state: "idle" as const }] })),
		})),
		...overrides,
	});

	it("reads every shared project's sessions and roles, most recently active first", async () => {
		const api = client();
		const read = await loadSharedProjects(api, { activeOrgId: "org-a", userId: "me" });
		expect(read.projects.map((item) => item.project.id)).toEqual(["p2", "p1"]);
		expect(read.access).toEqual({ s1: { role: "editor" }, s2: {}, s3: { role: "viewer", via: "Platform" } });
		// One read per organization; an archived session has no live role to read.
		expect(api.listSessionParticipants).toHaveBeenCalledTimes(1);
		expect(api.listSessionParticipants).toHaveBeenCalledWith("org-b", ["s1", "s3"]);
	});

	it("reads as nothing shared on a control plane from before sharing", async () => {
		const api = client({ listSharedProjects: vi.fn(async () => { throw new CloudError("not found", { status: 404 }); }) });
		await expect(loadSharedProjects(api, { activeOrgId: "org-a", userId: "me" })).resolves.toEqual({ projects: [], access: {} });
	});

	it("keeps a project's last sessions and roles when they fail to read again", async () => {
		const previous = await loadSharedProjects(client(), { activeOrgId: "org-a", userId: "me" });
		const failing = client({
			listSharedProjectSessions: vi.fn(async (_orgId: string, projectId: string) => {
				if (projectId === "p1") throw new CloudError("busy", { status: 503 });
				return { sessions: [session("s3", "p2")] };
			}),
			listSessionParticipants: vi.fn(async () => { throw new CloudError("busy", { status: 503 }); }),
		});
		const read = await loadSharedProjects(failing, { activeOrgId: "org-a", userId: "me", previous });
		expect(read.projects.find((item) => item.project.id === "p1")?.sessions.map((item) => item.id)).toEqual(["s1", "s2"]);
		expect(read.access.s1?.role).toBe("editor");
	});

	it("reports a denied project even when another project fails to load", async () => {
		const onDenied = vi.fn();
		const onListed = vi.fn();
		const api = client({ listSharedProjectSessions: vi.fn(async (_orgId: string, projectId: string) => {
			throw new CloudError("Unavailable", { status: projectId === "p1" ? 403 : 503 });
		}) });
		await expect(loadSharedProjects(api, { activeOrgId: "org-a", userId: "me", onListed, onDenied })).rejects.toThrow("Unavailable");
		expect(onListed).toHaveBeenCalledWith([expect.objectContaining({ id: "p1" }), expect.objectContaining({ id: "p2" })]);
		expect(onDenied).toHaveBeenCalledWith("org-b", "p1");
	});

	it("drops previous sessions when a shared project denies access", async () => {
		const previous = await loadSharedProjects(client(), { activeOrgId: "org-a", userId: "me" });
		const api = client({ listSharedProjectSessions: vi.fn(async () => { throw new CloudError("Denied", { status: 403 }); }) });
		const read = await loadSharedProjects(api, { activeOrgId: "org-a", userId: "me", previous });
		expect(read.projects.flatMap(project => project.sessions)).toEqual([]);
		expect(read.access).toEqual({});
	});

	it("fails when a project it never read fails", async () => {
		const api = client({ listSharedProjectSessions: vi.fn(async () => { throw new CloudError("busy", { status: 503 }); }) });
		await expect(loadSharedProjects(api, { activeOrgId: "org-a", userId: "me" })).rejects.toThrow("busy");
	});
});

describe("cloudSessionOrg", () => {
	const shared: SharedCloudProject[] = [{ key: "org-b/p1", orgId: "org-b", project: project("p1"), share: cloudShareOf([share("p1")]), sessions: [session("s1", "p1")] }];
	const base = { activeOrgId: "org-a", shared, access: { s1: { role: "viewer" as const } } };

	it("finds a shared session's organization in the shared list", () => {
		expect(cloudSessionOrg({ ...base, sessionId: "s1", routeOrgId: undefined })).toMatchObject({ orgId: "org-b", shared: true, access: { role: "viewer" } });
	});

	it("takes the organization a link names, before the shared list has it", () => {
		expect(cloudSessionOrg({ ...base, sessionId: "s9", routeOrgId: "org-c" })).toEqual({ orgId: "org-c", shared: true });
		expect(cloudSessionOrg({ ...base, sessionId: "s9", routeOrgId: undefined, linked: new Map([["s9", "org-c"]]) })).toEqual({ orgId: "org-c", shared: true });
	});

	// A member of the session's organization keeps a member's controls, even
	// when the phone works in another of their organizations or a share link
	// opened it; a shared list entry for it doesn't make them a guest either.
	it("treats a session in any organization the person belongs to as theirs", () => {
		const memberOrgIds = new Set(["org-a", "org-b", "org-c"]);
		expect(cloudSessionOrg({ ...base, sessionId: "s9", routeOrgId: "org-c", memberOrgIds })).toEqual({ orgId: "org-c", shared: false });
		expect(cloudSessionOrg({ ...base, sessionId: "s1", routeOrgId: undefined, memberOrgIds })).toMatchObject({ orgId: "org-b", shared: false });
		expect(cloudSessionOrg({ ...base, sessionId: "s1", routeOrgId: undefined, memberOrgIds })).not.toHaveProperty("access");
		// Not a member there: still a guest.
		expect(cloudSessionOrg({ ...base, sessionId: "s9", routeOrgId: "org-d", memberOrgIds })).toEqual({ orgId: "org-d", shared: true });
	});

	it("leaves the person's own sessions in the organization the phone works in", () => {
		expect(cloudSessionOrg({ ...base, sessionId: "own", routeOrgId: undefined })).toEqual({ orgId: "org-a", shared: false });
		expect(cloudSessionOrg({ ...base, sessionId: "own", routeOrgId: "org-a" })).toEqual({ orgId: "org-a", shared: false });
	});
});

describe("createSharedProjectRows", () => {
	const shared = (sessions: CloudSession[]): SharedCloudProject => ({
		key: "org-b/p1", orgId: "org-b", project: project("p1"), share: cloudShareOf([share("p1", { sharedByName: "Ana" })]), sessions,
	});

	it("lists a shared project like an own one, its workers carrying their organization and access", () => {
		const build = createSharedProjectRows();
		const orchestrator = session("o1", "p1", { kind: "orchestrator" });
		const [entry] = build([shared([orchestrator, session("s1", "p1")])], { s1: { role: "editor", via: "Platform" } });
		expect(entry?.row.project).toMatchObject({ id: "p1", hostId: "orchestrator-cloud" });
		expect(entry?.row.link?.id).toBe("o1");
		expect(entry?.lines).toEqual(["Shared by Ana"]);
		expect(entry?.sessions.map((row) => [row.id, row.cloudShare])).toEqual([["s1", { orgId: "org-b", role: "editor", via: "Platform" }]]);
	});

	it("keeps unchanged worker rows identical between reads", () => {
		const build = createSharedProjectRows();
		const source = session("s1", "p1");
		const first = build([shared([source])], { s1: { role: "viewer" } });
		const second = build([shared([source])], { s1: { role: "viewer" } });
		expect(second[0]?.sessions[0]).toBe(first[0]?.sessions[0]);
		const promoted = build([shared([source])], { s1: { role: "editor" } });
		expect(promoted[0]?.sessions[0]).not.toBe(first[0]?.sessions[0]);
	});

	it("lists a shared standalone agent as a project of its own", () => {
		const build = createSharedProjectRows();
		const agent: SharedCloudProject = { ...shared([session("s1", "p1")]), project: project("p1", "org-b", { standaloneAgent: true }) };
		expect(build([agent], {})).toHaveLength(1);
	});
});
