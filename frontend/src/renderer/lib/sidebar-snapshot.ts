import { useSyncExternalStore } from "react";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import type { SavedFolders } from "../hooks/useSessionFolders";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, ownScratchpadWorkspaces, STANDALONE_WORKSPACE_ID, type PullRequestFacts, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { isArchivedSession } from "./standalone-archive";

/** Whether a sidebar source has answered: "failed" keeps its saved rows, marked as such. */
export type SourceState = "pending" | "failed" | "ready";
export type SavedHost = Pick<RemoteHost, "hostId" | "label" | "url">;
export type SidebarSnapshot = { workspaces: WorkspaceSummary[]; remoteWorkspaces: WorkspaceSummary[]; hosts: SavedHost[]; folders?: SavedFolders };
export type SidebarLists = Pick<SidebarSnapshot, "workspaces" | "remoteWorkspaces">;
/** "unread": this computer's list, which the Cloud projects are added to, could not be read; "unreachable": another source's. */
export type SavedRowState = "pending" | "unread" | "unreachable" | "gone";

const STORAGE_PREFIX = "ao.sidebar.saved:";
/** Raise it when saved rows would mislead newer code in a way REQUIRED_FIELDS cannot tell. */
const VERSION = 1;

type FieldKind<Value> = Value extends string ? "string" : Value extends number ? "number" : Value extends boolean ? "boolean" : Value extends readonly unknown[] ? "array" : "object";
type RequiredFields<Row> = { [Key in keyof Row as undefined extends Row[Key] ? never : Key]: FieldKind<Row[Key]> };

/** What every saved row must hold. A new required field does not compile until it is listed here, so rows an older app saved without it are not used. */
const REQUIRED_FIELDS: { project: RequiredFields<WorkspaceSummary>; session: RequiredFields<WorkspaceSession>; pullRequest: RequiredFields<PullRequestFacts> } = {
	project: { id: "string", name: "string", path: "string", sessions: "array" },
	session: { id: "string", workspaceId: "string", workspaceName: "string", title: "string", provider: "string", status: "string", updatedAt: "string", prs: "array" },
	pullRequest: { url: "string", number: "number", state: "string", ci: "string", review: "string", mergeability: "string", reviewComments: "boolean", updatedAt: "string" },
};

function isComplete(row: unknown, fields: Record<string, string>): boolean {
	return typeof row === "object" && row !== null && Object.entries(fields).every(([field, kind]) => {
		const value: unknown = Reflect.get(row, field);
		return kind === "array" ? Array.isArray(value) : value !== null && typeof value === kind;
	});
}

/** A pull request only adds details to a row, so an incomplete one waits for the current list instead of taking the row with it. */
function withCompletePullRequests(workspaces: readonly WorkspaceSummary[]): WorkspaceSummary[] {
	return workspaces.map((workspace) => ({ ...workspace, sessions: workspace.sessions.map((session) => ({ ...session, prs: session.prs.filter((pr) => isComplete(pr, REQUIRED_FIELDS.pullRequest)) })) }));
}

/** The account and environment a saved sidebar belongs to. */
export function sidebarScope(baseUrl: string, userId: string): string {
	return JSON.stringify(userId ? [baseUrl, userId] : ["", ""]);
}

/** The saved sidebar of this account, whichever environment it was on; only one is ever kept. */
export function savedSidebarScope(userId: string): string | undefined {
	try {
		const scopes = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? "")
			.filter((key) => key.startsWith(STORAGE_PREFIX)).map((key) => key.slice(STORAGE_PREFIX.length));
		return scopes.find((scope) => (JSON.parse(scope) as string[])[1] === userId);
	} catch {
		return undefined;
	}
}

export function readSidebarSnapshot(scope: string): SidebarSnapshot | undefined {
	try {
		const saved = JSON.parse(localStorage.getItem(STORAGE_PREFIX + scope) ?? "null") as (SidebarSnapshot & { version: number }) | null;
		if (saved?.version !== VERSION) return undefined;
		const lists = [saved.workspaces, saved.remoteWorkspaces, saved.hosts];
		if (!lists.every(Array.isArray) || !saved.hosts.every((host) => typeof host?.hostId === "string")) return undefined;
		if (![...saved.workspaces, ...saved.remoteWorkspaces].every((workspace) =>
			isComplete(workspace, REQUIRED_FIELDS.project) && workspace.sessions.every((session) => isComplete(session, REQUIRED_FIELDS.session)))) return undefined;
		if (!Object.values(saved.folders ?? {}).every((hosted) => Object.values(hosted).every((listed) => listed.every((folder) =>
			typeof folder.id === "string" && typeof folder.name === "string" && Array.isArray(folder.sessionKeys))))) return undefined;
		return { workspaces: withCompletePullRequests(saved.workspaces), remoteWorkspaces: withCompletePullRequests(saved.remoteWorkspaces), hosts: saved.hosts, folders: saved.folders };
	} catch {
		return undefined;
	}
}

function trimmed(workspaces: readonly WorkspaceSummary[]): WorkspaceSummary[] {
	const scratchpad = new Set(ownScratchpadWorkspaces(workspaces));
	return workspaces.map((workspace) => {
		const listed = workspace.sessions.filter((session) => !isArchivedSession(session) || isOrchestratorSession(session));
		// A Scratchpad with only archived sessions shows a row that counts them.
		const kept = scratchpad.has(workspace) && listed.length === 0
			? workspace.sessions.map((session) => ({ ...session, prs: [], latestMessage: undefined }))
			: listed;
		return { ...workspace, sessions: kept.map(({ artifactFiles: _artifacts, provisionSteps: _steps, ...session }) => session) };
	});
}

let signingOut = false;

/** Deletes every saved sidebar before a sign-out, and saves none until it ended. */
export function forgetSidebarSnapshots(): void {
	signingOut = true;
	keepOnlySidebarSnapshot(undefined);
}

export function resumeSidebarSnapshots(): void {
	signingOut = false;
}

export function writeSidebarSnapshot(scope: string, snapshot: SidebarSnapshot): void {
	if (signingOut) return;
	try {
		localStorage.setItem(STORAGE_PREFIX + scope, JSON.stringify({
			version: VERSION,
			workspaces: trimmed(snapshot.workspaces),
			remoteWorkspaces: trimmed(snapshot.remoteWorkspaces),
			hosts: snapshot.hosts,
			folders: snapshot.folders,
		}));
	} catch {
		// A list that does not fit is not saved: the next start waits for its sources instead.
	}
}

/** Forgets every other account's saved sidebar. */
export function keepOnlySidebarSnapshot(scope: string | undefined): void {
	try {
		for (const key of Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? "")) {
			if (key.startsWith(STORAGE_PREFIX) && (scope === undefined || key !== STORAGE_PREFIX + scope)) localStorage.removeItem(key);
		}
	} catch {
		// Without storage nothing was saved.
	}
}

export function sidebarSourceOf(workspace: WorkspaceSummary): string {
	if (workspace.hostId) return `host:${workspace.hostId}`;
	if (workspace.kind !== CLOUD_PROJECT_KIND) return "local";
	return workspace.shared ? "shared" : "cloud";
}

const keyOf = (session: WorkspaceSession, workspace: WorkspaceSummary) => sessionUiKey(session.id, session.hostId ?? workspace.hostId);

/** The saved rows with what may change inside a row taken from the lists read so far: nothing that adds, removes or moves one. */
export function refreshInPlace(saved: readonly WorkspaceSummary[], live: readonly WorkspaceSummary[]): WorkspaceSummary[] {
	const sessions = new Map(live.flatMap((workspace) => workspace.sessions.map((session) => [keyOf(session, workspace), session] as const)));
	return saved.map((workspace) => ({
		...workspace,
		sessions: workspace.sessions.map((session) => {
			const now = sessions.get(keyOf(session, workspace));
			if (!now || isArchivedSession(now)) return session;
			return {
				...session,
				status: now.status,
				scmStatus: now.scmStatus,
				kanbanColumn: now.kanbanColumn,
				displayStatus: now.displayStatus,
				statusReadiness: now.statusReadiness,
				activity: session.needsResume ? session.activity : now.activity,
				prs: now.prs,
				unread: now.unread,
				replyAt: now.replyAt,
				latestMessage: now.latestMessage,
				artifactFiles: now.artifactFiles,
			};
		}),
	}));
}

/** Each source's own list once it answered, and until then the rows saved for it. */
export function composeSidebar(live: SidebarLists, saved: SidebarSnapshot | undefined, stateOf: (source: string) => SourceState): SidebarLists {
	const pick = (liveRows: WorkspaceSummary[], savedRows: WorkspaceSummary[] | undefined) => {
		const sources = new Set([...liveRows, ...savedRows ?? []].map(sidebarSourceOf));
		if ([...sources].every((source) => stateOf(source) === "ready")) return liveRows;
		return [...sources].flatMap((source) => {
			const state = stateOf(source);
			const from = (rows: WorkspaceSummary[]) => rows.filter((workspace) => sidebarSourceOf(workspace) === source);
			if (state === "ready") return from(liveRows);
			const kept = refreshInPlace(from(savedRows ?? []), liveRows);
			return kept.length > 0 || state === "pending" ? kept : from(liveRows);
		});
	};
	const workspaces = pick(live.workspaces, saved?.workspaces);
	return {
		workspaces: workspaces === live.workspaces ? workspaces : [
			...workspaces.filter((workspace) => workspace.id !== STANDALONE_WORKSPACE_ID),
			...workspaces.filter((workspace) => workspace.id === STANDALONE_WORKSPACE_ID),
		],
		remoteWorkspaces: pick(live.remoteWorkspaces, saved?.remoteWorkspaces),
	};
}

const rowStates = new Map<string, SavedRowState>();
const resolvedSources = new Set<string>();
let rowsScope: string | undefined;
let savedListShown = false;
const rowListeners = new Set<() => void>();

const projectRow = (id: string, hostId?: string) => `project:${sessionUiKey(id, hostId)}`;
const sessionRow = (id: string, hostId?: string) => `session:${sessionUiKey(id, hostId)}`;

function rowsOf(workspaces: readonly WorkspaceSummary[]): string[] {
	return workspaces.flatMap((workspace) => [
		projectRow(workspace.id, workspace.hostId),
		...workspace.sessions.map((session) => sessionRow(session.id, session.hostId ?? workspace.hostId)),
	]);
}

/** Records what became of each saved row, so a page opened from one can wait for its source or leave once it is gone. */
export function publishSavedRows(scope: string | undefined, saved: SidebarSnapshot | undefined, live: SidebarLists, stateOf: (source: string) => SourceState | "unread", savedShown = false): void {
	savedListShown = savedShown;
	if (rowsScope !== scope) {
		rowsScope = scope;
		rowStates.clear();
		resolvedSources.clear();
	}
	const savedRows = saved ? [...saved.workspaces, ...saved.remoteWorkspaces] : [];
	const liveRows = [...live.workspaces, ...live.remoteWorkspaces];
	for (const source of new Set(savedRows.map(sidebarSourceOf))) {
		const from = (rows: WorkspaceSummary[]) => rowsOf(rows.filter((workspace) => sidebarSourceOf(workspace) === source));
		if (resolvedSources.has(source)) {
			for (const row of from(liveRows)) rowStates.delete(row);
			continue;
		}
		const state = stateOf(source);
		const now = new Set(from(liveRows));
		for (const row of from(savedRows)) {
			if (state !== "ready") rowStates.set(row, state === "failed" ? "unreachable" : state);
			else if (now.has(row)) rowStates.delete(row);
			else rowStates.set(row, "gone");
		}
		if (state === "ready") resolvedSources.add(source);
	}
	for (const listener of rowListeners) listener();
}

function subscribeRows(listener: () => void): () => void {
	rowListeners.add(listener);
	return () => rowListeners.delete(listener);
}

/** What is known of a row shown from the saved sidebar; undefined for any other row and once its source listed it. */
export function savedRowState(kind: "project" | "session", id: string, hostId?: string): SavedRowState | undefined {
	return rowStates.get(kind === "project" ? projectRow(id, hostId) : sessionRow(id, hostId));
}

/** Whether the sidebar shows this project as saved: its row opens a page and starts nothing. */
export function showsSavedProject(id: string, hostId?: string): boolean {
	return savedListShown || savedRowState("project", id, hostId) !== undefined;
}

export function useSavedRowState(kind: "project" | "session", id: string, hostId?: string): SavedRowState | undefined {
	return useSyncExternalStore(subscribeRows, () => savedRowState(kind, id, hostId));
}
