import { describe, expect, it } from "vitest";
import type { DashboardSession } from "../api";

import { latestEventAt } from "./archiveOrder";

function session(id: string, at: Partial<Pick<DashboardSession, "lastEventAt" | "lastActivityAt" | "createdAt">>): DashboardSession {
	return {
		id, projectId: "p", status: "terminated", mode: "chat", branch: null, issueId: null, issueTitle: null,
		userPrompt: null, displayName: null, summary: null, createdAt: "", lastActivityAt: "", ...at,
	};
}

describe("latestEventAt", () => {
	// The archive lists pinned workers first, so its first row can be an old one.
	it("takes the newest event, not the first row", () => {
		expect(latestEventAt([
			session("pinned-old", { lastEventAt: "2026-10-01T00:00:00Z" }),
			session("newest", { lastEventAt: "2026-10-30T15:00:00Z" }),
			session("older", { lastActivityAt: "2026-10-29T00:00:00Z" }),
		])).toBe("2026-10-30T15:00:00Z");
	});

	it("is undefined when no session has a usable time", () => {
		expect(latestEventAt([])).toBeUndefined();
		expect(latestEventAt([session("blank", {})])).toBeUndefined();
	});
});
