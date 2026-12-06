import { expect, it } from "vitest";
import { cloudPushTarget, foreignCloudPushOrganization } from "./pushTarget";

it("routes Orchestrator Cloud notifications to their session, project, or the inbox, and leaves machine pushes alone", () => {
	expect(cloudPushTarget({ source: "cloud", sessionId: "s1", projectId: "p" })).toEqual({ pathname: "/session/[id]", params: { id: "s1", hostId: "orchestrator-cloud" } });
	expect(cloudPushTarget({ source: "cloud", projectId: "p" })).toEqual({ pathname: "/project/[id]", params: { id: "p", hostId: "orchestrator-cloud" } });
	expect(cloudPushTarget({ source: "cloud" })).toBe("/notifications");
	expect(cloudPushTarget({ sessionId: "s1" })).toBeNull();
});

// The phone works in one organization, as the desktop does; a session from
// another can't load through it.
it("names the organization a Cloud notification came from when it isn't the one the phone works in", () => {
	const organizations = [{ id: "a", displayName: "Acme" }, { id: "b", displayName: "Beta" }];
	expect(foreignCloudPushOrganization({ source: "cloud", orgId: "b" }, "a", organizations)).toBe("Beta");
	expect(foreignCloudPushOrganization({ source: "cloud", orgId: "c" }, "a", organizations)).toBe("another organization");
	expect(foreignCloudPushOrganization({ source: "cloud", orgId: "a" }, "a", organizations)).toBeUndefined();
	// Not known yet (a cold start before Cloud resolved), or not said: opened as before.
	expect(foreignCloudPushOrganization({ source: "cloud", orgId: "b" }, undefined, organizations)).toBeUndefined();
	expect(foreignCloudPushOrganization({ source: "cloud" }, "a", organizations)).toBeUndefined();
	expect(foreignCloudPushOrganization({ orgId: "b" }, "a", organizations)).toBeUndefined();
});

// A session someone in another organization shared with this person opens in
// that organization; a page of another of their own organizations still can't.
it("opens a shared session's notification in its own organization", () => {
	const organizations = [{ id: "a", displayName: "Acme" }, { id: "b", displayName: "Beta" }];
	expect(cloudPushTarget({ source: "cloud", sessionId: "s1", orgId: "guest-org" })).toEqual({ pathname: "/session/[id]", params: { id: "s1", hostId: "orchestrator-cloud", orgId: "guest-org" } });
	expect(cloudPushTarget({ source: "cloud", type: "browser_approval", sessionId: "s1", approvalId: "ap", orgId: "guest-org" }))
		.toEqual({ pathname: "/session/[id]", params: { id: "s1", hostId: "orchestrator-cloud", approval: "ap", orgId: "guest-org" } });
	expect(foreignCloudPushOrganization({ source: "cloud", orgId: "guest-org", sessionId: "s1" }, "a", organizations)).toBeUndefined();
	expect(foreignCloudPushOrganization({ source: "cloud", orgId: "b", sessionId: "s1" }, "a", organizations)).toBe("Beta");
	expect(foreignCloudPushOrganization({ source: "cloud", orgId: "guest-org" }, "a", organizations)).toBe("another organization");
});
