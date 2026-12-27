// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { sessionsLeftBy, withoutLeftShare } from "./leave-share";

const session = (id: string) => ({ id, workspaceId: "p", cloud: { orgId: "o", shared: true } }) as WorkspaceSession;

const workspace = (shared: WorkspaceSummary["shared"], ids: string[], extra: Partial<WorkspaceSummary> = {}) =>
	({ id: "p", name: "P", cloudOrgId: "o", kind: "cloud", shared, sessions: ids.map(session), ...extra }) as WorkspaceSummary;

const ids = (list: WorkspaceSummary[]) => list.map((item) => `${item.id}:${item.sessions.map((s) => s.id).join(",")}`);

describe("withoutLeftShare", () => {
	const project = { kind: "project", orgId: "o", projectId: "p", name: "P" } as const;

	it("drops a project shared only as a whole", () => {
		expect(withoutLeftShare([workspace({ wholeProject: {}, sessions: {} }, ["a", "b"])], project)).toEqual([]);
	});

	it("drops a left project at once, with the sessions shared on their own too", () => {
		expect(withoutLeftShare([workspace({ wholeProject: { byName: "A" }, sessions: { b: { byName: "B" } } }, ["a", "b"])], project)).toEqual([]);
		expect(withoutLeftShare([workspace({ byName: "B", sessions: { b: { byName: "B" } } }, ["b"])], project)).toEqual([]);
	});

	it("drops only the session left from a project shared as a whole, which stays", () => {
		const left = withoutLeftShare([workspace({ wholeProject: { byName: "A" }, sessions: {} }, ["a", "b"])],
			{ kind: "session", orgId: "o", projectId: "p", sessionId: "a", name: "a" });
		expect(ids(left)).toEqual(["p:b"]);
		expect(left[0]!.shared?.wholeProject).toEqual({ byName: "A" });
	});

	it("drops a session shared on its own, and its project with the last one", () => {
		const two = workspace({ sessions: { a: {}, b: {} } }, ["a", "b"]);
		const one = withoutLeftShare([two], { kind: "session", orgId: "o", projectId: "p", sessionId: "a", name: "a" });
		expect(ids(one)).toEqual(["p:b"]);
		expect(withoutLeftShare(one, { kind: "session", orgId: "o", projectId: "p", sessionId: "b", name: "b" })).toEqual([]);
	});

	it("leaves other projects alone, even with the same id in another organization or the person's own", () => {
		const elsewhere = workspace({ wholeProject: {}, sessions: {} }, ["a"], { cloudOrgId: "o2" });
		const own = workspace(undefined, ["a"]);
		const list = [elsewhere, own];
		expect(withoutLeftShare(list, project)).toEqual(list);
	});

	it("names the sessions a leave takes off the list", () => {
		const list = [workspace({ wholeProject: {}, sessions: { b: {} } }, ["a", "b", "c"])];
		expect([...sessionsLeftBy(list, project)]).toEqual(["a", "b", "c"]);
		expect([...sessionsLeftBy(list, { kind: "session", orgId: "o", projectId: "p", sessionId: "b", name: "b" })]).toEqual(["b"]);
	});
});
