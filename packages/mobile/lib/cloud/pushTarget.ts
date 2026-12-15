import type { Href } from "expo-router";
import { CLOUD_HOST_ID } from "./mapping";

/**
 * Where a tapped Orchestrator Cloud notification goes: its session, else its project,
 * else the cloud inbox. Null for a notification a paired machine sent, which
 * keeps its own routing.
 */
export function cloudPushTarget(data: { source?: string; type?: string; sessionId?: string; projectId?: string; approvalId?: string; orgId?: string }): Href | null {
	if (data.source !== "cloud") return null;
	// A session names its organization, so one shared from another opens there.
	const org = data.orgId ? { orgId: data.orgId } : {};
	// A browser approval opens its session with the approval's card.
	if (data.type === "browser_approval" && data.sessionId && data.approvalId) {
		return { pathname: "/session/[id]", params: { id: data.sessionId, hostId: CLOUD_HOST_ID, approval: data.approvalId, ...org } };
	}
	if (data.sessionId) return { pathname: "/session/[id]", params: { id: data.sessionId, hostId: CLOUD_HOST_ID, ...org } };
	if (data.projectId) return { pathname: "/project/[id]", params: { id: data.projectId, hostId: CLOUD_HOST_ID } };
	return "/notifications";
}

/**
 * The name of the organization a tapped Cloud notification came from, when it
 * isn't the one the phone works in. The phone works in one organization, as
 * the desktop does (selectActiveOrganization), so a page of another of the
 * person's organizations can't open here. A session shared with them from an
 * organization they aren't in does open, in its own. Undefined when it can
 * open, or either organization is not known yet.
 */
export function foreignCloudPushOrganization(
	data: { source?: string; orgId?: string; sessionId?: string },
	currentOrgId: string | undefined,
	organizations: readonly { id: string; displayName: string }[],
): string | undefined {
	if (data.source !== "cloud" || !data.orgId || !currentOrgId || data.orgId === currentOrgId) return undefined;
	// A session from an organization the person isn't in was shared with them:
	// it opens in its own organization (CloudSessionScreen's orgId).
	if (data.sessionId && !organizations.some((item) => item.id === data.orgId)) return undefined;
	return organizations.find((item) => item.id === data.orgId)?.displayName || "another organization";
}
