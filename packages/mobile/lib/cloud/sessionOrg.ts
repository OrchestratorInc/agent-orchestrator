import { useMemo } from "react";
import { forgetOnCloudAccountChange } from "./accountCaches";
import { useCloud } from "./CloudProvider";
import { cloudSessionOrg, type CloudSessionOrg } from "./shared";

export type { CloudSessionOrg };

// Which organization a Cloud session belongs to. The phone works in one
// organization, but a session someone in another organization shared with
// this person lives in theirs, and every route of it names that organization.
// A link that opens one says which (`orgId`); the shared list says it for the
// rest; anything else is the organization the phone works in.

// Organizations links named for their sessions, so the screens a shared
// session opens (its files, artifacts, terminal, review) find it too before
// the shared list has it. Session ids are unique across organizations.
const linkedOrgs = new Map<string, string>();
forgetOnCloudAccountChange(() => linkedOrgs.clear());

/** Notes that a link named this session's organization. */
export function rememberSessionOrg(sessionId: string, orgId: string): void {
	if (sessionId && orgId) linkedOrgs.set(sessionId, orgId);
}

/** Where a Cloud session lives: its organization and whether it was shared with this person. */
export function useCloudSessionOrg(sessionId: string | undefined, routeOrgId?: string): CloudSessionOrg {
	const { org, shared, sharedAccess, me } = useCloud();
	const activeOrgId = org?.id;
	if (sessionId && routeOrgId) rememberSessionOrg(sessionId, routeOrgId);
	const organizations = me?.organizations;
	const memberOrgIds = useMemo(() => organizations ? new Set(organizations.map((item) => item.id)) : undefined, [organizations]);
	return useMemo(
		() => cloudSessionOrg({ sessionId, routeOrgId, activeOrgId, shared, access: sharedAccess, linked: linkedOrgs, memberOrgIds }),
		[activeOrgId, memberOrgIds, routeOrgId, sessionId, shared, sharedAccess],
	);
}

/** The organization each of these sessions lives in, for reads that take several at once. */
export function useCloudSessionOrgs(sessionIds: readonly string[]): ReadonlyMap<string, string> {
	const { org, shared } = useCloud();
	const activeOrgId = org?.id;
	return useMemo(() => {
		const orgs = new Map<string, string>();
		for (const id of sessionIds) {
			const orgId = cloudSessionOrg({ sessionId: id, routeOrgId: undefined, activeOrgId, shared, access: {}, linked: linkedOrgs }).orgId;
			if (orgId) orgs.set(id, orgId);
		}
		return orgs;
	}, [activeOrgId, sessionIds, shared]);
}
