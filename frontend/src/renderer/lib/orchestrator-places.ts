import { CLOUD_PROJECT_KIND, isOrchestratorSession, isProjectBotWorkspace, newestActiveOrchestrator, sessionIsActive, type WorkspaceSummary } from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { repoKey } from "./repo-key";

/** The feature of a control plane that keeps one orchestrator's projects on several machines together. */
export const PROJECT_COMPUTERS_FEATURE = "project-computers";

/** A project on this computer that is the same project as one in Cloud, and as those on other computers. */
export type ProjectPlacesLink = {
	projectId: string;
	cloudProjectId: string;
	/** This computer's own host id, which `places` may name too. */
	hostId?: string;
	places: readonly { place: string; localProjectId?: string }[];
};

type Place = Pick<WorkspaceSummary, "id" | "hostId">;

/**
 * One orchestrator may have its project on this computer, in Cloud and on
 * remote hosts. The home is the one it runs on now, or ran on last; the
 * others hold only workers.
 */
export type OrchestratorPlaces = {
	/** The project that shows the orchestrator of this one: itself unless another place runs it. */
	homeOf: <T extends WorkspaceSummary>(project: T) => T | WorkspaceSummary;
	/** Every place of the orchestrator, its home first. */
	placesOf: (project: WorkspaceSummary) => readonly WorkspaceSummary[];
	/**
	 * The key an orchestrator's row, pin and order are kept under, given the key
	 * of any of its places: the same one wherever the orchestrator runs, so a
	 * move leaves the row where it is.
	 */
	rowKey: (key: string) => string;
	/** Pairs of projects of one orchestrator that both run it, so they stay apart until the person combines them. */
	doubles: readonly (readonly [WorkspaceSummary, WorkspaceSummary])[];
	/** Workers, by key, that a move has in two places for a moment: the list keeps one row for each. */
	copies: ReadonlySet<string>;
};

export const SEPARATE_PLACES: OrchestratorPlaces = { homeOf: (project) => project, placesOf: (project) => [project], rowKey: (key) => key, doubles: [], copies: new Set() };

/** Sessions by key: those a move is taking to another place now, and those that already run in the other place. */
export type SessionMoves = { moving: ReadonlySet<string>; moved: ReadonlySet<string> };

/**
 * The other orchestrator of the same project that this one could be made one
 * with: the person's own, running on this computer and in Cloud. Either the two
 * are already known to belong together, or each is the only one of their
 * repository on its side and lives in that one place.
 */
export function combinableWith(project: WorkspaceSummary, projects: readonly WorkspaceSummary[], places: OrchestratorPlaces, cloudUserId: string): WorkspaceSummary | undefined {
	const inCloud = (candidate: WorkspaceSummary) => candidate.kind === CLOUD_PROJECT_KIND;
	const mine = (candidate: WorkspaceSummary) => !candidate.hostId && isProjectBotWorkspace(candidate) && ownProject(candidate, cloudUserId)
		&& candidate.sessions.some((session) => isOrchestratorSession(session) && sessionIsActive(session) && !session.moveStarted);
	const across = (candidate: WorkspaceSummary) => !candidate.hostId && inCloud(candidate) !== inCloud(project);
	if (!mine(project)) return undefined;
	const double = places.doubles.find((pair) => pair.some((place) => place.id === project.id) && pair.some(across));
	if (double) return double.find(across);
	const repository = repositoryOf(project);
	if (!repository) return undefined;
	// One that already has a place on the other side has its partner.
	const alone = (candidate: WorkspaceSummary) => mine(candidate) && repositoryOf(candidate) === repository
		&& !places.placesOf(candidate).some((place) => !place.hostId && inCloud(place) !== inCloud(candidate));
	// Several of the same repository: which one is meant is not ours to guess.
	const others = projects.filter((candidate) => candidate.id !== project.id && alone(candidate));
	return alone(project) && others.length === 1 && across(others[0]) ? others[0] : undefined;
}

function repositoryOf(project: WorkspaceSummary): string {
	return project.repoKey || project.currentRepoKey || (project.kind === CLOUD_PROJECT_KIND && project.repo ? repoKey(project.repo) : "");
}

const keyOf = (project: Place) => sessionUiKey(project.id, project.hostId);

/** Its own person's alone, the only kind that is joined. */
function ownProject(project: WorkspaceSummary, cloudUserId: string): boolean {
	if (project.shared) return false;
	return project.kind !== CLOUD_PROJECT_KIND || !project.cloudCreatedByUserId || project.cloudCreatedByUserId === cloudUserId;
}

/** This computer first, then Cloud, then remote hosts in list order. */
function placeRank(project: WorkspaceSummary): number {
	return project.hostId ? 2 : project.kind === CLOUD_PROJECT_KIND ? 1 : 0;
}

/** The sessions to leave out of a list of an orchestrator's workers while a move has one of them twice. */
function copiesOf(group: readonly WorkspaceSummary[], { moving, moved }: SessionMoves): string[] {
	if (!moving.size && !moved.size) return [];
	const workers = group.flatMap((project) => project.sessions
		.filter((session) => !isOrchestratorSession(session) && sessionIsActive(session))
		.map((session) => ({ session, project, key: sessionUiKey(session.id, session.hostId ?? project.hostId) })));
	return workers.flatMap((worker) => {
		if (!moving.has(worker.key) && !moved.has(worker.key)) return [];
		// A branch is one worker's in every place, and a copy that is being made has its name before its branch.
		const others = workers.filter(({ session, project }) => project !== worker.project
			&& (session.branch ? session.branch === worker.session.branch : session.title === worker.session.title));
		return moved.has(worker.key) ? (others.length ? [worker.key] : []) : others.map(({ key }) => key);
	});
}

/**
 * Where the orchestrator of these places ended last: a new one starts there,
 * not wherever the person happens to be. One that moved away did not end.
 */
function lastHome(group: readonly WorkspaceSummary[], leaving: ReadonlySet<string>): WorkspaceSummary | undefined {
	let last: { project: WorkspaceSummary; at: number } | undefined;
	for (const project of group) {
		for (const session of project.sessions) {
			if (!isOrchestratorSession(session) || session.movedTo || leaving.has(sessionUiKey(session.id, session.hostId ?? project.hostId))) continue;
			const at = Date.parse(session.updatedAt) || 0;
			if (!last || at > last.at) last = { project, at };
		}
	}
	return last?.project;
}

/**
 * Joins the projects that are one orchestrator: those with the same permanent
 * orchestrator id, and those a link names. Never by repository or name.
 * `leaving` are orchestrator sessions a move is taking away, which count as
 * running only while no other place runs the orchestrator, and `moves` are
 * those of any session.
 */
export function joinOrchestratorPlaces(
	projects: readonly WorkspaceSummary[],
	{ links = [], cloudUserId = "", leaving = new Set(), moves }: { links?: readonly ProjectPlacesLink[]; cloudUserId?: string; leaving?: ReadonlySet<string>; moves?: SessionMoves } = {},
): OrchestratorPlaces {
	const groups = new Map<string, WorkspaceSummary[]>();
	const known = new Map<string, WorkspaceSummary>();
	for (const project of projects) {
		if (!isProjectBotWorkspace(project) || !ownProject(project, cloudUserId) || known.has(keyOf(project))) continue;
		known.set(keyOf(project), project);
		groups.set(keyOf(project), [project]);
	}
	const join = (a: string, b: string) => {
		const into = groups.get(a);
		const from = groups.get(b);
		if (!into || !from || into === from) return;
		into.push(...from);
		for (const project of from) groups.set(keyOf(project), into);
	};
	const byOrchestrator = new Map<string, string>();
	for (const [key, project] of known) {
		const id = project.identity?.orchestratorId;
		if (!id) continue;
		const first = byOrchestrator.get(id);
		if (first) join(first, key);
		else byOrchestrator.set(id, key);
	}
	for (const link of links) {
		join(link.projectId, link.cloudProjectId);
		for (const { place, localProjectId } of link.places) {
			if (localProjectId && place !== link.hostId) join(link.projectId, sessionUiKey(localProjectId, place));
		}
	}

	const homes = new Map<string, WorkspaceSummary>();
	const rowKeys = new Map<string, string>();
	const members = new Map<string, readonly WorkspaceSummary[]>();
	const doubles: [WorkspaceSummary, WorkspaceSummary][] = [];
	const copies = new Set<string>();
	for (const group of new Set(groups.values())) {
		if (group.length < 2) continue;
		if (moves) for (const key of copiesOf(group, moves)) copies.add(key);
		group.sort((a, b) => placeRank(a) - placeRank(b));
		const running = group.filter((project) => newestActiveOrchestrator(project.sessions));
		const staying = running.filter((project) => project.sessions.some((session) =>
			isOrchestratorSession(session) && sessionIsActive(session) && !session.moveStarted && !leaving.has(sessionUiKey(session.id, session.hostId ?? project.hostId))));
		if (staying.length > 1) {
			for (const other of staying.slice(1)) doubles.push([staying[0], other]);
			// The places that run none still belong to the first.
			const [home, ...others] = staying;
			const rest = group.filter((project) => !others.includes(project));
			for (const project of rest) {
				homes.set(keyOf(project), home);
				rowKeys.set(keyOf(project), keyOf(rest[0]));
			}
			if (rest.length > 1) members.set(keyOf(home), [home, ...rest.filter((project) => project !== home)]);
			continue;
		}
		const home = staying[0] ?? running[0] ?? lastHome(group, leaving) ?? group[0];
		for (const project of group) {
			homes.set(keyOf(project), home);
			rowKeys.set(keyOf(project), keyOf(group[0]));
		}
		members.set(keyOf(home), [home, ...group.filter((project) => project !== home)]);
	}
	if (!homes.size) return SEPARATE_PLACES;
	const homeOf: OrchestratorPlaces["homeOf"] = (project) => homes.get(keyOf(project)) ?? project;
	return {
		homeOf,
		placesOf: (project) => members.get(keyOf(homeOf(project))) ?? [project],
		rowKey: (key) => rowKeys.get(key) ?? key,
		doubles,
		copies,
	};
}
