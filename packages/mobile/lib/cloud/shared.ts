import type { CloudClient } from "./client";
import { CloudError } from "./errors";
import type { CloudProject, CloudSession, CloudShareRole, CloudSharedProject, CloudSharedSessionParticipants } from "./types";

// Cloud projects and sessions people in other organizations shared with this
// person, as the desktop reads them (frontend/src/renderer/hooks/
// useWorkspaceQuery.ts useSharedCloudWorkspacesQuery): a project shared both
// whole and one session at a time shows once, and each session says which
// team it reaches the person through.

/** How one share reached the person: who shared it and through which team. */
export type CloudShareSource = { byName?: string; viaTeamName?: string; source?: "link" | "direct" | "team" };

/** Who shared a project, and each of its sessions shared on its own. */
export type CloudShare = CloudShareSource & {
	/** Set when the whole project is shared, not only some of its sessions. */
	wholeProject?: CloudShareSource;
	sessions: Record<string, CloudShareSource>;
};

/** A shared project with the sessions the person's grants reach. */
export type SharedCloudProject = {
	/** `orgId/projectId`: the same project id never collides across organizations. */
	key: string;
	orgId: string;
	project: CloudProject;
	share: CloudShare;
	sessions: CloudSession[];
};

/**
 * The role this person has in a shared session, as the control plane enforces
 * it, and the team it reaches them through. The role is absent until read.
 */
export type SharedSessionAccess = { role?: CloudShareRole; via?: string };

export function sharedProjectKey(orgId: string, projectId: string): string {
	return `${orgId}/${projectId}`;
}

/**
 * The shares, one group per project. A project of the organization the phone
 * works in is already in its own list, so it is left out, as the desktop
 * leaves out a shared project its own list holds.
 */
export function groupSharedProjects(items: readonly CloudSharedProject[], activeOrgId: string | undefined): CloudSharedProject[][] {
	const groups = new Map<string, CloudSharedProject[]>();
	for (const item of items) {
		if (item.project.orgId === activeOrgId) continue;
		const key = sharedProjectKey(item.project.orgId, item.project.id);
		groups.set(key, [...(groups.get(key) ?? []), item]);
	}
	return [...groups.values()];
}

/** Who shared a project and its sessions, how, and through which team. */
export function cloudShareOf(items: readonly CloudSharedProject[]): CloudShare {
	const source = (item: CloudSharedProject): CloudShareSource => ({
		byName: item.sharedByName || undefined,
		viaTeamName: item.viaTeamName || undefined,
		...(item.source ? { source: item.source } : {}),
	});
	const whole = items.find((item) => !item.sessionId);
	const sessions: Record<string, CloudShareSource> = {};
	for (const item of items) {
		if (item.sessionId) sessions[item.sessionId] = source(item);
	}
	const first = whole ?? items[0]!;
	return {
		byName: first.sharedByName || undefined,
		viaTeamName: first.viaTeamName || undefined,
		...(whole ? { wholeProject: source(whole) } : {}),
		sessions,
	};
}

/**
 * The team a shared session reaches the person through: its own share's team
 * when it was shared on its own (none when shared directly), else the whole
 * project's.
 */
export function sharedSessionVia(share: CloudShare, sessionId: string): string | undefined {
	const own = share.sessions[sessionId];
	return own ? own.viaTeamName : share.wholeProject?.viaTeamName;
}

/** Up to three names and "N more", joined as a sentence: "Ana, Ben and 2 more". */
export function listNames(names: readonly string[]): string {
	const shown = names.slice(0, 3);
	const rest = names.length - shown.length;
	const parts = rest > 0 ? [...shown, `${rest} more`] : shown;
	if (parts.length <= 1) return parts[0] ?? "";
	return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * Who shared a project and through which teams, as the desktop's people mark
 * says it: a whole-project share speaks for itself; otherwise each session
 * shared on its own counts, so sessions that came through different teams
 * name them all.
 */
export function sharedProjectLines(share: CloudShare): string[] {
	const sources: CloudShareSource[] = share.wholeProject ? [share.wholeProject] : Object.values(share.sessions);
	if (sources.length === 0) sources.push(share);
	const unique = (values: Array<string | undefined>) => [...new Set(values.filter((value): value is string => Boolean(value)))];
	const names = unique(sources.map((source) => source.byName));
	const teams = unique(sources.map((source) => source.viaTeamName));
	return [
		names.length > 0 ? `Shared by ${listNames(names)}` : "Shared with you",
		teams.length > 0 ? `Through ${listNames(teams)}` : null,
	].filter((line): line is string => line !== null);
}

/** "Can watch", "Can write", or either "· via {team}", as the desktop's access tag reads. */
export function sharedAccessLabel(access: SharedSessionAccess): string | undefined {
	if (access.role !== "viewer" && access.role !== "editor") return undefined;
	const level = access.role === "viewer" ? "Can watch" : "Can write";
	return access.via ? `${level} · via ${access.via}` : level;
}

/**
 * Each shared session's role for `userId`, from the participants the control
 * plane lists: theirs is the highest any of their grants gives there, their
 * own or a team's. A session that doesn't list them is left out (unknown).
 */
export function participantRoles(sessions: readonly CloudSharedSessionParticipants[], userId: string): Map<string, CloudShareRole> {
	const roles = new Map<string, CloudShareRole>();
	for (const session of sessions) {
		const me = session.participants.find((participant) => participant.userId === userId);
		if (me?.role === "viewer" || me?.role === "editor") roles.set(session.sessionId, me.role);
	}
	return roles;
}

/** The control plane reads at most this many sessions' participants at once. */
export const MAX_PARTICIPANT_SESSIONS = 100;

/** Ids in batches the participants read takes. */
export function participantBatches(ids: readonly string[], size = MAX_PARTICIPANT_SESSIONS): string[][] {
	const batches: string[][] = [];
	for (let at = 0; at < ids.length; at += size) batches.push(ids.slice(at, at + size));
	return batches;
}

/**
 * The shared projects in one list order: most recently active first, as a
 * person returning to a shared session expects to find it near the top.
 */
export function sortSharedProjects(projects: readonly SharedCloudProject[]): SharedCloudProject[] {
	const latest = (project: SharedCloudProject) => project.sessions.reduce(
		(at, session) => (session.updatedAt > at ? session.updatedAt : at),
		project.project.updatedAt,
	);
	return [...projects].sort((a, b) => latest(b).localeCompare(latest(a)) || a.project.displayName.localeCompare(b.project.displayName));
}

/** The shared session with this id, and the project it is listed under. */
export function findSharedSession(projects: readonly SharedCloudProject[], sessionId: string): { project: SharedCloudProject; session: CloudSession } | undefined {
	for (const project of projects) {
		const session = project.sessions.find((item) => item.id === sessionId);
		if (session) return { project, session };
	}
	return undefined;
}

/** How many shared projects' sessions are read at once. */
const SHARED_READ_CONCURRENCY = 4;

async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await run(items[index]!);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/** A control plane from before sharing answers its routes as unknown. */
function sharingUnsupported(cause: unknown): boolean {
	return cause instanceof CloudError && (cause.status === 404 || cause.status === 501);
}

export type SharedRead = {
	projects: SharedCloudProject[];
	/** By session id. */
	access: Record<string, SharedSessionAccess>;
};

/**
 * Everything shared with the person, with each shared session's role. A
 * project whose sessions fail to read keeps the sessions `previous` had for
 * it, so one failing project doesn't empty the list; roles that fail to read
 * likewise keep their last value.
 */
export async function loadSharedProjects(
	client: Pick<CloudClient, "listSharedProjects" | "listSharedProjectSessions" | "listSessionParticipants">,
	options: { activeOrgId: string | undefined; userId: string | undefined; previous?: SharedRead; onListed?: (projects: CloudProject[]) => void; onDenied?: (org: string, project: string) => void },
): Promise<SharedRead> {
	let items: CloudSharedProject[];
	try {
		({ shared: items } = await client.listSharedProjects());
	} catch (cause) {
		if (sharingUnsupported(cause)) return { projects: [], access: {} };
		throw cause;
	}
	const previous = new Map((options.previous?.projects ?? []).map((project) => [project.key, project]));
	const groups = groupSharedProjects(items ?? [], options.activeOrgId);
	const projectsListed = groups.map(group => group[0]!.project);
	options.onListed?.(projectsListed);
	const projects = await mapLimited(groups, SHARED_READ_CONCURRENCY, async (group): Promise<SharedCloudProject> => {
		const project = group[0]!.project;
		const key = sharedProjectKey(project.orgId, project.id);
		let sessions: CloudSession[];
		try {
			({ sessions } = await client.listSharedProjectSessions(project.orgId, project.id));
		} catch (cause) {
			if (cause instanceof CloudError && cause.status === 403) {
				options.onDenied?.(project.orgId, project.id);
				return { key, orgId: project.orgId, project, share: cloudShareOf(group), sessions: [] };
			}
			const known = previous.get(key);
			if (!known) throw cause;
			sessions = known.sessions;
		}
		return { key, orgId: project.orgId, project, share: cloudShareOf(group), sessions: sessions ?? [] };
	});

	const access: Record<string, SharedSessionAccess> = {};
	const byOrg = new Map<string, string[]>();
	for (const project of projects) {
		for (const session of project.sessions) {
			access[session.id] = { via: sharedSessionVia(project.share, session.id) };
			if (!session.isTerminated) byOrg.set(project.orgId, [...(byOrg.get(project.orgId) ?? []), session.id]);
		}
	}
	const userId = options.userId;
	if (userId) {
		const reads = [...byOrg].flatMap(([orgId, ids]) => participantBatches(ids).map((batch) => ({ orgId, batch })));
		await mapLimited(reads, SHARED_READ_CONCURRENCY, async ({ orgId, batch }) => {
			try {
				const { sessions } = await client.listSessionParticipants(orgId, batch);
				const roles = participantRoles(sessions ?? [], userId);
				for (const id of batch) {
					const role = roles.get(id);
					if (role) access[id] = { ...access[id], role };
				}
			} catch {
				// Roles are a label on the list; the last ones known stand in.
				for (const id of batch) {
					const role = options.previous?.access[id]?.role;
					if (role) access[id] = { ...access[id], role };
				}
			}
		});
	}
	return { projects: sortSharedProjects(projects), access };
}

export type CloudSessionOrg = {
	/** Undefined until the phone has an organization and none was named. */
	orgId: string | undefined;
	/** Someone in another organization shared it with this person. */
	shared: boolean;
	/** The shared project it is listed under, once the shared list has it. */
	sharedProject?: SharedCloudProject;
	/** The person's role there (once read) and the team it came through. */
	access?: SharedSessionAccess;
};

/** Pure, for tests: where `sessionId` lives, given what the phone knows. */
export function cloudSessionOrg(input: {
	sessionId: string | undefined;
	routeOrgId: string | undefined;
	activeOrgId: string | undefined;
	shared: readonly SharedCloudProject[];
	access: Readonly<Record<string, SharedSessionAccess>>;
	linked?: ReadonlyMap<string, string>;
	/**
	 * Every organization the person belongs to (GET /me). A session in one of
	 * them is theirs to run as a member, whichever the phone works in, even
	 * opened from a share link. Until it is read, another organization's
	 * session reads as shared: guest limits until known, never more rights.
	 */
	memberOrgIds?: ReadonlySet<string>;
}): CloudSessionOrg {
	const { sessionId, activeOrgId } = input;
	const found = sessionId ? findSharedSession(input.shared, sessionId) : undefined;
	const orgId = input.routeOrgId || found?.project.orgId || (sessionId ? input.linked?.get(sessionId) : undefined) || activeOrgId;
	const member = Boolean(orgId && input.memberOrgIds?.has(orgId));
	const shared = !member && (Boolean(found) || Boolean(orgId && activeOrgId && orgId !== activeOrgId));
	return {
		orgId,
		shared,
		...(found ? { sharedProject: found.project } : {}),
		...(shared && sessionId && input.access[sessionId] ? { access: input.access[sessionId] } : {}),
	};
}
