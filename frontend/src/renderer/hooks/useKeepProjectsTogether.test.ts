import { describe, expect, it } from "vitest";
import type { WantedLink } from "../lib/project-links";
import type { WorkspaceSummary } from "../types/workspace";
import { missingLinks } from "./useKeepProjectsTogether";

const identity = (orchestratorId: string) => ({ name: "Ops", color: "blue", setUp: true, nameSet: true, orchestratorId });
const project = (id: string, orc: string, over: object = {}) => ({ id, name: id, path: `/c/${id}`, sessions: [], identity: identity(orc), ...over }) as unknown as WorkspaceSummary;
const cloud = (id: string, orc: string, over: object = {}) => project(id, orc, { kind: "cloud", path: "", cloudOrgId: "org", cloudCreatedByUserId: "me", ...over });
const missing = (projects: WorkspaceSummary[], links: Parameters<typeof missingLinks>[1] = [], wanted: WantedLink[] = []) => missingLinks(projects, links, wanted, "me", "account");
const linked = { projectId: "here", cloudProjectId: "there", hostId: "h", places: [] };

describe("missingLinks", () => {
	it("joins a project and its Cloud project of the same orchestrator, once", () => {
		const projects = [project("here", "orc_1"), cloud("there", "orc_1")];
		expect(missing(projects)).toEqual([{ projectId: "here", cloudProjectId: "there", orgId: "org", accountId: "account" }]);
		expect(missing(projects, [linked])).toEqual([]);
	});
	it("never joins other people's, shared or unrelated projects, nor a remote host's", () => {
		const here = project("here", "orc_1");
		expect(missing([here, cloud("there", "orc_2")])).toEqual([]);
		expect(missing([here, cloud("there", "orc_1", { cloudCreatedByUserId: "them" })])).toEqual([]);
		expect(missing([here, cloud("there", "orc_1", { shared: true })])).toEqual([]);
		expect(missing([project("here", "orc_1", { hostId: "h1" }), cloud("there", "orc_1")])).toEqual([]);
	});
	it("keeps the Cloud project a person chose", () => {
		expect(missing([project("here", "orc_1"), cloud("there", "orc_1")], [{ ...linked, cloudProjectId: "chosen" }])).toEqual([]);
	});
	it("asks for a wanted link until it is listed, only for this account and a project still here", () => {
		const want = { projectId: "here", cloudProjectId: "other", orgId: "org", accountId: "account" };
		const here = project("here", "orc_1");
		expect(missing([here], [], [want])).toEqual([want]);
		expect(missing([here], [{ ...linked, cloudProjectId: "other" }], [want])).toEqual([]);
		expect(missing([here], [], [{ ...want, accountId: "else" }])).toEqual([]);
		expect(missing([], [], [want])).toEqual([]);
	});
	it("keeps asking for a remote host until its project is listed too", () => {
		const want = { projectId: "here", cloudProjectId: "", orgId: "org", accountId: "account", host: { hostId: "far", projectId: "ops-far" } };
		const here = project("here", "orc_1");
		expect(missing([here], [linked], [want])).toEqual([want]);
		expect(missing([here], [{ ...linked, places: [{ place: "far", localProjectId: "ops-far" }] }], [want])).toEqual([]);
	});
});
