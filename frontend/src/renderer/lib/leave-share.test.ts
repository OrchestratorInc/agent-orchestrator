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

	it("keeps the sessions shared on their own when their project is left", () => {
		const left = withoutLeftShare([workspace({ wholeProject: { byName: "A" }, sessions: { b: { byName: "B" } } }, ["a", "b"])], project);
		expect(ids(left)).toEqual(["p:b"]);
		expect(left[0]!.shared).toEqual({ byName: "B", viaTeamName: undefined, sessions: { b: { byName: "B" } } });
	});

	it("drops a session, and its project with the last one", () => {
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
		expect([...sessionsLeftBy(list, project)]).toEqual(["a", "c"]);
		expect([...sessionsLeftBy(list, { kind: "session", orgId: "o", projectId: "p", sessionId: "b", name: "b" })]).toEqual(["b"]);
	});
});
