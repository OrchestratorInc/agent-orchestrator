import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

import { getSessions, type DashboardSession, type OrchestratorLink, resetArchivePagingProbes } from "../api";
import type { ServerConfig } from "../config";
import { lookUpSession } from "./sessionLookup";
import {
	archivedRouteSession,
	archivedSessionHref,
	currentSessionLookup,
	isRuntimeGone,
	rememberArchivedRow,
	sessionLookupDue,
	sessionLookupKey,
	sessionLookupSettled,
	sessionRouteView,
	showsArchivedChat,
	type SessionLookup,
} from "./sessionRoute";

// A daemon that pages its archive answers the live-only poll with its size.
const NO_ARCHIVE = { total: 0, byProject: {} };
const worker = (over: Partial<DashboardSession> = {}): DashboardSession =>
	({ id: "proj-1", projectId: "proj", mode: "chat", isTerminated: false, ...over }) as DashboardSession;

const orchestrator = (over: Partial<OrchestratorLink> = {}): OrchestratorLink => ({
	id: "proj-orchestrator",
	projectId: "proj",
	projectName: "proj",
	mode: "chat",
	...over,
});

const found = (session: DashboardSession): SessionLookup => ({ state: "found", session });
const failed = (status: number | undefined): SessionLookup => ({ state: "failed", status });
const pending: SessionLookup = { state: "pending" };

type ViewArgs = Parameters<typeof sessionRouteView>[0];
const view = (over: Partial<ViewArgs> = {}) =>
	sessionRouteView({ listed: undefined, paired: true, unreachable: false, connection: "open", error: null, errorStatus: null, loading: false, lookup: pending, routeHostId: "host-a", currentHostId: "host-a", ...over });

type DueArgs = Parameters<typeof sessionLookupDue>[0];
const due = (over: Partial<DueArgs> = {}) =>
	sessionLookupDue({ listed: false, paired: true, connection: "open", appActive: true, machineChanged: false, lookup: pending, ...over });

describe("sessionRouteView", () => {
	it("never opens another machine's same-ID session from a stale route", () => {
		const listed = worker({ id: "same-id" });
		expect(view({ listed, routeHostId: "host-a", currentHostId: "host-b" })).toEqual({ kind: "wrongHost" });
		expect(view({ listed, routeHostId: undefined })).toEqual({ kind: "wrongHost" });
	});
	it("waits for the saved config before judging anything", () => {
		expect(view({ paired: null, loading: true, listed: orchestrator(), lookup: failed(404) })).toEqual({ kind: "loading" });
	});
	it("shows an unreachable paired host as offline instead of another-machine or a permanent loader", () => {
		expect(view({ paired: null, connection: "closed", unreachable: true })).toEqual({ kind: "offline" });
		expect(view({ paired: null, connection: "closed", unreachable: true, currentHostId: "host-b" })).toEqual({ kind: "wrongHost" });
	});

	// Before the first resolution a closed connection is not an outage either.
	it("waits for a host that has not resolved yet unless it is unreachable", () => {
		for (const connection of ["closed", "connecting"] as const) {
			expect(view({ paired: null, connection })).toEqual({ kind: "loading" });
		}
		expect(view({ paired: null, connection: "closed", currentHostId: "host-b" })).toEqual({ kind: "wrongHost" });
	});

	// The store keeps the last machine's lists after Settings → forget, so a
	// cached id must not open a session screen with nothing paired.
	it("shows the unpaired state before consulting the lists", () => {
		expect(view({ paired: false, listed: orchestrator() })).toEqual({ kind: "unpaired" });
	});

	it("opens a listed session whatever the lookup or the link says", () => {
		const listed = orchestrator();
		for (const lookup of [pending, failed(404), failed(undefined), found(worker({ isTerminated: true }))]) {
			for (const connection of ["open", "connecting", "closed"] as const) {
				expect(view({ listed, lookup, connection })).toEqual({ kind: "screen", session: listed });
			}
		}
	});

	it("reports an unlisted orchestrator that has ended as ended, not as not found", () => {
		expect(view({ lookup: found(worker({ isTerminated: true, kind: "orchestrator" })) })).toEqual({ kind: "ended" });
	});

	// A machine that pages its archive leaves archived workers out of the poll.
	// Opening one (from a notification, say) shows its screen, which offers
	// Restore, rather than a dead end.
	it("opens an unlisted worker that has ended", () => {
		const archived = worker({ isTerminated: true, kind: "worker" });
		expect(view({ lookup: found(archived) })).toEqual({ kind: "screen", session: archived });
		const kindless = worker({ isTerminated: true });
		expect(view({ lookup: found(kindless) })).toEqual({ kind: "screen", session: kindless });
	});

	it("opens an unlisted session that is still live", () => {
		const live = worker({ id: "proj-9" });
		expect(view({ lookup: found(live) })).toEqual({ kind: "screen", session: live });
	});

	it("opens a standalone worker without a project id", () => {
		const standalone = worker({ id: "standalone-1", projectId: "" });
		expect(view({ listed: standalone })).toEqual({ kind: "screen", session: standalone });
		expect(view({ lookup: found(standalone) })).toEqual({ kind: "screen", session: standalone });
	});

	it.each([404, 410])("reports not found only on a %s", (status) => {
		expect(view({ lookup: failed(status) })).toEqual({ kind: "missing" });
	});

	// An answer the daemon gave is not withdrawn because the link dropped after.
	it("keeps a settled answer while the board is disconnected", () => {
		expect(view({ connection: "closed", lookup: found(worker({ isTerminated: true, kind: "orchestrator" })) })).toEqual({ kind: "ended" });
		expect(view({ connection: "closed", lookup: failed(404) })).toEqual({ kind: "missing" });
	});

	// The bug this replaces: "Session not found" was the fallback for anything the
	// cache did not hold, including a request that never reached the daemon.
	it.each([undefined, 500])("waits out a %s failure while the board reconnects, and asks again once it is open", (status) => {
		expect(view({ connection: "closed", lookup: failed(status) })).toEqual({ kind: "loading" });
		expect(view({ connection: "closed", lookup: failed(status), unreachable: true })).toEqual({ kind: "offline" });
	});

	// A rejection is the daemon's answer: the board's poll stops on it too, so
	// waiting would spin for good.
	it.each([401, 403, 429])("leaves a %s failure to the board while it is disconnected", (status) => {
		expect(view({ connection: "closed", lookup: failed(status) })).toEqual({ kind: "offline" });
	});

	// The app closes its connection on purpose every time it goes to the
	// background, so a session opened from a notification (not in the lists)
	// flashed "This machine is offline" during every reconnect.
	it("waits through the closed connection an app switch leaves behind", () => {
		expect(view({ connection: "closed" })).toEqual({ kind: "loading" });
		expect(view({ connection: "closed", lookup: failed(undefined) })).toEqual({ kind: "loading" });
	});

	it("reports the machine offline by the shared rule: unreachable after the link tracker gave up", () => {
		expect(view({ connection: "closed", unreachable: true })).toEqual({ kind: "offline" });
		expect(view({ connection: "closed", unreachable: true, lookup: failed(undefined) })).toEqual({ kind: "offline" });
	});

	it("waits while the board is still reaching the machine", () => {
		expect(view({ connection: "connecting" })).toEqual({ kind: "loading" });
		// The store starts "closed" and only flips to "connecting" in its own effect,
		// which runs after this route's; `loading` covers that first render.
		expect(view({ connection: "closed", loading: true })).toEqual({ kind: "loading" });
	});

	it("waits while the lookup is in flight", () => {
		expect(view({ lookup: pending })).toEqual({ kind: "loading" });
	});

	it.each([undefined, 500, 503])("offers a retry when the board is connected but a %s lookup failed", (status) => {
		expect(view({ lookup: failed(status) })).toEqual({ kind: "failed" });
	});

	// "open" can be a poll interval behind a regenerated password. A Retry on a 401
	// would spend one failed auth per tap, and five lock the phone out for a minute,
	// pairing scan included (`lan_listener.go`, `newLockout(5, time.Minute, ...)`).
	// Under a 429 a retry spends nothing but cannot succeed either; 403 travels with
	// them because `classifyConnectionFailure` groups it as "auth".
	it.each([401, 403, 429])("hands a %s lookup to the board instead of offering a retry", (status) => {
		expect(view({ lookup: failed(status) })).toEqual({ kind: "offline" });
	});

	// The board's own poll was refused (a password change, a removed device): it
	// has stopped, and nothing asks again, so the route used to spin for good.
	it.each([401, 403, 429])("says the machine refused this phone when the board's poll got a %s", (status) => {
		const refused = { connection: "closed" as const, error: "Your machine rejected this phone's password.", errorStatus: status };
		for (const lookup of [pending, failed(undefined), failed(status)]) {
			expect(view({ ...refused, lookup })).toEqual({ kind: "rejected" });
		}
		expect(view({ ...refused, paired: null })).toEqual({ kind: "rejected" });
		// The lists and settled answers still win.
		const listed = orchestrator();
		expect(view({ ...refused, listed })).toEqual({ kind: "screen", session: listed });
		expect(view({ ...refused, lookup: failed(404) })).toEqual({ kind: "missing" });
		// Asking again after the app came back is waited for, not a refusal.
		expect(view({ ...refused, connection: "connecting" })).toEqual({ kind: "loading" });
	});

	it("keeps waiting through an app switch and saying offline for an outage, apart from a refusal", () => {
		expect(view({ connection: "closed" })).toEqual({ kind: "loading" });
		expect(view({ connection: "closed", unreachable: true, error: "Couldn't reach your machine." })).toEqual({ kind: "offline" });
		// A 5xx answered, and the poll keeps going: waited for, as before.
		expect(view({ connection: "closed", error: "Something went wrong on your machine.", errorStatus: 500 })).toEqual({ kind: "loading" });
	});
});

describe("sessionLookupDue", () => {
	it("asks about an unlisted id once the board is connected", () => {
		expect(due()).toBe(true);
	});

	// Asking on "closed" too cost an extra 401 per app switch under a rotated password.
	it.each(["closed", "connecting"] as const)("never asks while the board is %s, even to retry a failure", (connection) => {
		for (const lookup of [pending, failed(undefined), failed(401), failed(429), failed(500)]) {
			expect(due({ connection, lookup })).toBe(false);
		}
	});

	// A tick in flight when the app was backgrounded still lands and sets "open".
	it("never asks from the background", () => {
		for (const lookup of [pending, failed(undefined), failed(500)]) {
			expect(due({ appActive: false, lookup })).toBe(false);
		}
	});

	it("asks again for a failure once the board has reconnected", () => {
		expect(due({ lookup: failed(undefined) })).toBe(true);
		expect(due({ lookup: failed(500) })).toBe(true);
	});

	// On a re-pair the route's effect runs before the store restarts its poll, so
	// "open" in that render is the previous machine's.
	it("never asks in the render where the machine changed", () => {
		expect(due({ machineChanged: true })).toBe(false);
	});

	it("never asks for a listed id, or without a paired machine", () => {
		expect(due({ listed: true })).toBe(false);
		expect(due({ paired: false })).toBe(false);
		expect(due({ paired: null })).toBe(false);
	});

	it("never asks again once the daemon has answered", () => {
		expect(due({ lookup: found(worker({ isTerminated: true })) })).toBe(false);
		expect(due({ lookup: found(worker()) })).toBe(false);
		expect(due({ lookup: failed(404) })).toBe(false);
		expect(due({ lookup: failed(410) })).toBe(false);
	});
});

describe("sessionLookupSettled", () => {
	it("keeps an answer the daemon gave", () => {
		expect(sessionLookupSettled(found(worker({ isTerminated: true })))).toBe(true);
		expect(sessionLookupSettled(found(worker()))).toBe(true);
		expect(sessionLookupSettled(failed(404))).toBe(true);
		expect(sessionLookupSettled(failed(410))).toBe(true);
	});

	it.each([undefined, 401, 429, 500])("leaves a %s failure open", (status) => {
		expect(sessionLookupSettled(failed(status))).toBe(false);
	});

	it("leaves a lookup that has not answered open", () => {
		expect(sessionLookupSettled(pending)).toBe(false);
	});
});

describe("currentSessionLookup", () => {
	const answer = { key: sessionLookupKey("host.h_a", "proj-1"), lookup: failed(404) };

	it("returns the answer for the machine and id it was asked about", () => {
		expect(currentSessionLookup(answer, sessionLookupKey("host.h_a", "proj-1"))).toBe(answer.lookup);
	});

	it("ignores an answer about the id the screen showed before", () => {
		expect(currentSessionLookup(answer, sessionLookupKey("host.h_a", "proj-2"))).toEqual(pending);
	});

	it("ignores an answer from the machine the phone was paired with before", () => {
		expect(currentSessionLookup(answer, sessionLookupKey("host.h_b", "proj-1"))).toEqual(pending);
	});

	it("starts pending when nothing was asked yet", () => {
		expect(currentSessionLookup(null, sessionLookupKey("host.h_a", "proj-1"))).toEqual(pending);
	});
});

// Orchestrator records copied from a daemon built from origin/main (dev data,
// 2026-09-13): project `scratch` has two, the first terminated. The /sessions
// mock is trimmed to those two; the 404 body is the daemon's, requestId renamed.
const scratch1 = {
	id: "scratch-1", projectId: "scratch", kind: "orchestrator", harness: "claude-code", reviewerConfig: {},
	autoReviewEnabled: false, mode: "chat", activity: { state: "exited", lastActivityAt: "2026-08-26T14:55:38.347578Z" },
	isTerminated: true, terminateOnPrMerge: false, autoInjectReview: true, autoInjectCI: true,
	createdAt: "2026-08-25T10:00:51.945665Z", updatedAt: "2026-08-26T14:55:38.347578Z", isPinned: false,
	chatProviderPreserved: false, status: "terminated", kanbanColumn: "archive", displayStatus: "Terminated", prs: [],
};
const scratch2 = {
	id: "scratch-2", projectId: "scratch", kind: "orchestrator", harness: "claude-code", reviewerConfig: {},
	autoReviewEnabled: false, mode: "chat", activity: { state: "exited", lastActivityAt: "2026-09-01T17:25:46.152243Z" },
	isTerminated: false, terminateOnPrMerge: false, autoInjectReview: true, autoInjectCI: true,
	createdAt: "2026-09-01T15:27:57.219478Z", updatedAt: "2026-09-13T16:11:05.51102Z", isPinned: false,
	chatProviderPreserved: false, status: "exited", kanbanColumn: "building", displayStatus: "Exited", prs: [],
};
const notFoundBody = { error: "not_found", code: "SESSION_NOT_FOUND", message: "Unknown session", requestId: "req-6" };

const cfg: ServerConfig = { host: "ao.test", httpPort: "3011", muxPort: "3011", secure: false, password: "secret12" };

function response(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("lookUpSession, the request the route sends", () => {
	beforeEach(() => {
		resetArchivePagingProbes();
		vi.stubGlobal("fetch", vi.fn());
	});
	afterEach(() => vi.unstubAllGlobals());

	it("finds the orchestrator the board's lists dropped, and reports it ended", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(response({ archived: NO_ARCHIVE, sessions: [scratch1, scratch2] }))
			.mockResolvedValueOnce(response({ sessions: [scratch1, scratch2] }))
			.mockResolvedValueOnce(response({ projects: [{ id: "scratch", name: "Scratch", kind: "scratch", sessionPrefix: "scratch" }] }))
			.mockResolvedValueOnce(response({ session: scratch1 }));

		const board = await getSessions(cfg);
		const listed = board.sessions.find((s) => s.id === "scratch-1") ?? board.orchestrators.find((s) => s.id === "scratch-1");
		// The precondition #4844 is about: one orchestrator per project, so the
		// terminated first one is not on the phone at all.
		expect(board.orchestrators.map((o) => o.id)).toEqual(["scratch-2"]);
		expect(listed).toBeUndefined();

		const lookup = await lookUpSession(cfg, "scratch-1");
		expect(vi.mocked(fetch).mock.calls[3]?.[0]).toBe("http://ao.test:3011/api/v1/sessions/scratch-1");
		expect(view({ listed, lookup })).toEqual({ kind: "ended" });
	});

	it("carries the daemon's 404 through as not found", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(response(notFoundBody, 404));
		const lookup = await lookUpSession(cfg, "no-such-session");
		expect(lookup).toEqual(failed(404));
		expect(view({ lookup })).toEqual({ kind: "missing" });
	});

	it("resolves a request that never reached the daemon to a failure without a status", async () => {
		vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Network request failed"));
		const lookup = await lookUpSession(cfg, "scratch-1");
		expect(lookup).toEqual(failed(undefined));
		expect(view({ lookup })).toEqual({ kind: "failed" });
	});
});

describe("isRuntimeGone", () => {
	it("keeps the terminal for a merged or errored worker whose runtime is still live", () => {
		expect(isRuntimeGone(worker({ status: "merged" }))).toBe(false);
		expect(isRuntimeGone(worker({ status: "errored" }))).toBe(false);
		expect(isRuntimeGone(worker({ status: "working" }))).toBe(false);
	});

	it("treats a terminated worker as gone", () => {
		expect(isRuntimeGone(worker({ isTerminated: true, status: "merged" }))).toBe(true);
		expect(isRuntimeGone(worker({ status: "terminated" }))).toBe(true);
	});

	it("reads an orchestrator's runtime flags, never a missing field", () => {
		expect(isRuntimeGone(orchestrator({ status: "merged" }))).toBe(false);
		expect(isRuntimeGone(orchestrator({ isTerminal: true }))).toBe(true);
		expect(isRuntimeGone(orchestrator({ hasRuntime: false }))).toBe(true);
	});
});

describe("showsArchivedChat", () => {
	const ended = worker({ isTerminated: true, status: "terminated" });

	it("shows an archived chat opened from the archive read-only", () => {
		expect(showsArchivedChat(ended, "1")).toBe(true);
	});

	it("shows the live chat once it is restored, or when it was not opened from the archive", () => {
		expect(showsArchivedChat(worker({ status: "working" }), "1")).toBe(false);
		expect(showsArchivedChat(ended, undefined)).toBe(false);
	});

	it("leaves a terminal session and an orchestrator to their own screens", () => {
		expect(showsArchivedChat(worker({ isTerminated: true, mode: "tui" }), "1")).toBe(false);
		expect(showsArchivedChat(orchestrator({ isTerminal: true }), "1")).toBe(false);
	});
});

describe("archivedSessionHref", () => {
	it("opens the session on its own machine, marked archived", () => {
		expect(archivedSessionHref({ ...worker(), hostId: "mac" } as DashboardSession, "host-1")).toEqual({
			pathname: "/session/[id]",
			params: { id: "proj-1", projectId: "proj", hostId: "mac", archived: "1" },
		});
		expect(archivedSessionHref(worker(), "host-1").params.hostId).toBe("host-1");
	});

	it("opens a session shared from another organization in that organization", () => {
		const shared = worker({ cloudShare: { orgId: "org-2" } as DashboardSession["cloudShare"] });
		expect(archivedSessionHref(shared, "cloud").params).toMatchObject({ orgId: "org-2", archived: "1" });
	});
});

describe("archivedRouteSession", () => {
	const row = worker({ id: "old-1", status: "terminated", isTerminated: true });
	beforeEach(() => rememberArchivedRow(row, "host-a"));

	// A paged archive row is in neither list, and offline the route never asks the
	// daemon: it said "This machine is offline" instead of showing the chat.
	it("shows the row an archived route was opened from while offline", () => {
		const shown = archivedRouteSession("1", "host-a", "old-1", pending);
		expect(shown).toBe(row);
		const offline = view({ listed: shown, connection: "closed", unreachable: true });
		expect(offline).toEqual({ kind: "screen", session: row });
		expect(offline.kind === "screen" && showsArchivedChat(offline.session, "1")).toBe(true);
	});

	it("stands in only for an archived route on the machine it was opened on", () => {
		expect(archivedRouteSession(undefined, "host-a", "old-1", pending)).toBeUndefined();
		expect(archivedRouteSession("1", "host-b", "old-1", pending)).toBeUndefined();
		expect(archivedRouteSession("1", "host-a", "old-2", pending)).toBeUndefined();
	});

	it("gives way to the daemon's answer, and to a session that is gone", () => {
		const fresh = worker({ id: "old-1", status: "terminated", isTerminated: true, displayName: "Renamed" });
		expect(archivedRouteSession("1", "host-a", "old-1", found(fresh))).toBeUndefined();
		expect(archivedRouteSession("1", "host-a", "old-1", failed(404))).toBeUndefined();
		expect(archivedRouteSession("1", "host-a", "old-1", failed(undefined))).toBe(row);
	});

	it("keeps only the rows opened most recently", () => {
		for (let n = 0; n < 20; n += 1) rememberArchivedRow(worker({ id: `later-${n}` }), "host-a");
		expect(archivedRouteSession("1", "host-a", "old-1", pending)).toBeUndefined();
		expect(archivedRouteSession("1", "host-a", "later-19", pending)?.id).toBe("later-19");
	});
});
