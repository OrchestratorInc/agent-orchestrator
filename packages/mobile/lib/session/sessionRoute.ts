// What `app/session/[id].tsx` shows for an id, and when it asks the daemon about
// one. Pure — no React Native or Expo imports — so every outcome is unit-testable,
// the same split as orchestratorView.ts / projectFilter.ts.
import type { DashboardSession, OrchestratorLink } from "../api";
import { isSessionGone, shouldKeepPolling } from "../connectionError";
import { hostRouteMatches, machineState } from "../hostRoute";
import type { ConnStatus } from "../store";

export type RouteSession = DashboardSession | OrchestratorLink;

/** What `GET /sessions/{id}` has said about an id the board's lists do not hold. */
export type SessionLookup =
	| { state: "pending" }
	| { state: "found"; session: DashboardSession }
	| { state: "failed"; status: number | undefined };

/** A lookup together with the machine and id it was asked about. */
export type KeyedSessionLookup = { key: string; lookup: SessionLookup };

export type SessionRouteView =
	| { kind: "screen"; session: RouteSession }
	| { kind: "loading" }
	| { kind: "wrongHost" }
	| { kind: "unpaired" }
	| { kind: "offline" }
	| { kind: "rejected" }
	| { kind: "ended" }
	| { kind: "missing" }
	| { kind: "failed" };

/**
 * Whether a session's runtime is gone, so its terminal screen should offer
 * Restore instead of attaching.
 *
 * Decided on the runtime, not the outcome: a merged (or errored) session whose
 * agent is still running keeps a live terminal. Same rule as the board's
 * archive and the chat screen.
 */
export function isRuntimeGone(session: RouteSession): boolean {
	if ("projectName" in session) return session.isTerminal === true || session.hasRuntime === false;
	return session.isTerminated === true || session.status === "terminated";
}

/**
 * The route an archived row opens: its conversation, read-only, with Restore.
 * A session shared from another organization opens in that organization, as a
 * live row's does.
 */
export function archivedSessionHref(session: DashboardSession, fallbackHostId: string | null | undefined) {
	return {
		pathname: "/session/[id]" as const,
		params: { id: session.id, projectId: session.projectId, hostId: ("hostId" in session && typeof session.hostId === "string" ? session.hostId : undefined) ?? fallbackHostId ?? undefined, archived: "1", ...(session.cloudShare ? { orgId: session.cloudShare.orgId } : {}) },
	};
}

// The rows last opened from the archive, by machine and id. A paged archive row
// is in neither of the board's lists, and the route only asks the daemon while
// connected, so offline it had nothing to show and said the machine was offline
// instead of showing the conversation (with Restore disabled and saying why).
const openedArchive = new Map<string, DashboardSession>();
const OPENED_ARCHIVE_LIMIT = 20;
const openedArchiveKey = (hostId: string | undefined, id: string) => `${hostId ?? ""}|${id}`;

/** Remembers the row an archived route was opened from (see `archivedRouteSession`). */
export function rememberArchivedRow(session: DashboardSession, hostId: string | undefined): void {
	const key = openedArchiveKey(hostId, session.id);
	openedArchive.delete(key);
	openedArchive.set(key, session);
	if (openedArchive.size > OPENED_ARCHIVE_LIMIT) openedArchive.delete(openedArchive.keys().next().value!);
}

/**
 * The row an archived route was opened from, while the daemon has not answered
 * for it: still pending (always so offline), or failed for a reason other than
 * the session being gone. An answer, when there is one, is the fresher copy.
 */
export function archivedRouteSession(archivedParam: string | string[] | undefined, hostId: string | undefined, id: string, lookup: SessionLookup): DashboardSession | undefined {
	if (archivedParam !== "1") return undefined;
	if (lookup.state === "found" || (lookup.state === "failed" && isSessionGone(lookup.status))) return undefined;
	return openedArchive.get(openedArchiveKey(hostId, id));
}

/**
 * Whether the route shows a session as an archived, read-only conversation:
 * opened from the archive, still a terminated worker, and a chat. Once it is
 * restored it is a live session again and the ordinary chat takes over. A
 * terminal session keeps its own screen, which offers Restore over the
 * terminal it no longer has.
 */
export function showsArchivedChat(session: RouteSession, archivedParam: string | string[] | undefined): session is DashboardSession {
	return archivedParam === "1" && !("projectName" in session) && session.mode === "chat" && isRuntimeGone(session);
}

const pending: SessionLookup = { state: "pending" };

export function sessionLookupKey(machine: string, id: string): string {
	return `${machine}|${id}`;
}

/**
 * The stored lookup, if it was asked about this machine and id. A response for
 * the session the screen showed before a param change, or from the machine the
 * phone was paired with before, is not an answer about this one.
 */
export function currentSessionLookup(stored: KeyedSessionLookup | null, key: string): SessionLookup {
	return stored !== null && stored.key === key ? stored.lookup : pending;
}

/**
 * Whether the daemon has answered for this id, so there is nothing to ask again.
 * A failure that never reached it, or that it answered with anything but a
 * 404/410, is still an open question.
 */
export function sessionLookupSettled(lookup: SessionLookup): boolean {
	return lookup.state === "found" || (lookup.state === "failed" && isSessionGone(lookup.status));
}

/**
 * Whether the route should send `GET /sessions/{id}` now.
 *
 * Only while the board's own poll holds an open connection to this machine.
 * Asking on "closed" as well cost an extra 401 on every app switch under a
 * rotated password. "open" is still only a tick's result, though: it can be a
 * poll interval behind a regenerated password, and a late tick from the machine
 * the phone just left can set it (fetchAll has no staleness guard). So a lookup
 * can still be rejected. `sessionRouteView` offers no Retry for a rejection, so a
 * tap cannot repeat it; the route asks again when `connection` next turns "open".
 *
 * `appActive`, because a tick already in flight when the app is backgrounded
 * still lands and sets "open", and every request carries the install id once it
 * is primed (`api.ts`, `cachedInstallId`), which keeps the device live on the
 * desktop after the user left (see `pollActiveRef` in store.tsx).
 *
 * `machineChanged` is true in the render where the paired machine changed. The
 * store restarts its poll from an effect that runs after this route's (React runs
 * a child's effects first), so in that render `connection` still describes the
 * previous machine.
 */
export function sessionLookupDue(args: {
	listed: boolean;
	paired: boolean | null;
	connection: ConnStatus;
	appActive: boolean;
	machineChanged: boolean;
	lookup: SessionLookup;
}): boolean {
	if (args.listed || args.paired !== true) return false;
	if (!args.appActive || args.machineChanged || args.connection !== "open") return false;
	return !sessionLookupSettled(args.lookup);
}

/**
 * The board's lists are the fast path, and they stay authoritative whenever they
 * hold the id: they are refreshed on every poll, a one-off lookup is not.
 *
 * They do not hold every session. `getSessions` keeps one orchestrator per
 * project (`api.ts`, `bestByProject`: the first live one in session-number order,
 * else the newest), so every other orchestrator is dropped, and a `needs_input`
 * notification from one of those still routes here. So a miss is only a
 * question — the daemon answers it, and only a 404/410 is "not found".
 *
 * An unlisted orchestrator that has ended is reported as ended, not opened: it
 * is one the list dropped, and the session screens offer Restore on an ended
 * session. A restored old orchestrator would be the first live one in
 * session-number order, which is the one `bestByProject` keeps for the phone and
 * the one the daemon names as orchestrator in new workers' prompts
 * (`activeOrchestratorSessionID`), displacing the orchestrator that replaced it.
 * An unlisted ended worker opens: a machine that pages its archive leaves
 * archived workers out of the poll, and Restore is the way back for one of them.
 *
 * While the board is not connected, the route does not diagnose the link itself.
 * Telling a rotated tunnel from a rejected password from an unreachable machine
 * is the board's rule: `app/(tabs)/(workers)/index.tsx` composes `describeConnectionFailure`
 * (`connectionError.ts`) with `tunnelMayHaveRotated` (`staleTunnel.ts`) over the
 * store's `errorStatus` and `activeEndpoints`, which this route does not hold, and
 * a second copy would drift. A rejected lookup (401/403/429) goes to that same
 * state instead of offering a retry: retrying a rejected password is what arms
 * the daemon's lockout, and retrying under one cannot succeed (`shouldKeepPolling`).
 *
 * `paired` is the store's: whether a machine is paired at all, `null` only until
 * the first resolution has said. It is checked before the lists, which still
 * hold a forgotten machine's sessions. It deliberately does not follow the
 * verified connection: that drops on every app switch and endpoint race, and a
 * route that read it as "unknown" swapped a listed chat for this loader and
 * then remounted it, which was the resume flicker. `loading` is the store's:
 * true from each start of its poll until that poll's first tick.
 *
 * Nor is a closed connection read as offline: the app closes it on purpose every
 * time it goes to the background, so a session the lists do not hold (opened
 * from a notification, say) flashed "offline" during every reconnect. The
 * machine is offline, or has refused this phone, only by the shared rule
 * (`machineState`, over the store's `unreachable` and the poll's `error` and
 * `errorStatus`); until then the route waits. A refused poll (a rejected
 * pairing, the lockout) stops for good, so waiting on it would spin forever:
 * the route shows the board's own copy for it instead (`rejected`).
 */
export function sessionRouteView(args: {
	listed: RouteSession | undefined;
	paired: boolean | null;
	unreachable: boolean;
	connection: ConnStatus;
	/** The board poll's last failure and its HTTP status (the store's). */
	error: string | null;
	errorStatus: number | null;
	loading: boolean;
	lookup: SessionLookup;
	routeHostId: string | undefined;
	currentHostId: string | undefined;
}): SessionRouteView {
	if (args.paired === null && args.loading) return { kind: "loading" };
	if (!hostRouteMatches(args.routeHostId, args.currentHostId)) return { kind: "wrongHost" };
	const machine = machineState(args);
	if (args.paired === null) return machine === "ok" ? { kind: "loading" } : { kind: machine };
	if (!args.paired) return { kind: "unpaired" };
	if (args.listed) return { kind: "screen", session: args.listed };
	const { lookup } = args;
	if (lookup.state === "found") {
		return lookup.session.isTerminated && lookup.session.kind === "orchestrator"
			? { kind: "ended" }
			: { kind: "screen", session: lookup.session };
	}
	if (lookup.state === "failed" && isSessionGone(lookup.status)) return { kind: "missing" };
	// The board's own poll was refused (a rejected pairing, the lockout), so it
	// has stopped and no reconnect is coming: say so, as the board does.
	if (machine === "rejected") return { kind: "rejected" };
	// A rejected lookup (401/403/429) is the daemon's own answer, not an app
	// switch: it is handed to the board, with no Retry, connected or not. Waiting
	// instead would spin for good, since the board's poll stops on the same
	// rejection and nothing asks again until it is open.
	if (lookup.state === "failed" && !shouldKeepPolling(lookup.status)) return { kind: "offline" };
	if (args.connection !== "open") return machine === "offline" ? { kind: "offline" } : { kind: "loading" };
	if (lookup.state === "pending") return { kind: "loading" };
	return { kind: "failed" };
}
