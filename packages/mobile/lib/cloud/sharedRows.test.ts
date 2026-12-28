import { describe, expect, it } from "vitest";
import type { DashboardSession } from "../api";
import { createSharedBoardRows, type SharedProjectEntry } from "./sharedRows";

const session = (id: string, extra: Partial<DashboardSession> = {}) => ({ id, projectId: "p2", ...extra }) as unknown as DashboardSession;
const entry = (projectId: string, name: string, sessions: DashboardSession[]) => ({
	row: { project: { id: projectId, hostId: "orchestrator-cloud", name } },
	sessions,
}) as unknown as SharedProjectEntry;

describe("sharedBoardRows", () => {
	const sharedBoardRows = createSharedBoardRows();
	it("adds each shared project's sessions and names its project", () => {
		const shared = session("w-view", { cloudShare: { orgId: "o2", role: "viewer" } });
		const rows = sharedBoardRows([entry("p2", "billing-service", [shared])], [session("own-1", { projectId: "p1" })]);
		// On Orchestrator Cloud, as the person's own Cloud workers are, for the Cloud filter and machine label.
		expect(rows.sessions).toEqual([{ ...shared, hostId: "orchestrator-cloud", hostName: "Cloud", hostAppearance: expect.anything() }]);
		expect(rows.projects).toEqual([{ id: "p2", hostId: "orchestrator-cloud", name: "billing-service" }]);
	});

	// A session in the person's own list (their own organization) shows once.
	it("leaves out a session the person's own list already holds", () => {
		const rows = sharedBoardRows([entry("p2", "billing-service", [session("w-1"), session("w-2")])], [session("w-1")]);
		expect(rows.sessions.map((row) => row.id)).toEqual(["w-2"]);
	});

	it("keeps a row identical between polls while its session is unchanged", () => {
		const entries = [entry("p2", "billing-service", [session("w-1")])];
		expect(sharedBoardRows(entries, []).sessions[0]).toBe(sharedBoardRows(entries, []).sessions[0]);
	});

	it("adds nothing, the same object every time, with nothing shared", () => {
		expect(sharedBoardRows([], [session("own-1")])).toBe(sharedBoardRows([], []));
		expect(sharedBoardRows([], []).sessions).toEqual([]);
	});
});
