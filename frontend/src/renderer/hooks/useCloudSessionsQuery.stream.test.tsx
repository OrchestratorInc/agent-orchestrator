import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpStreamEvent } from "../../main/cloud-cp-proxy";
import type { PresenceLevel } from "../lib/app-presence";
import { aoBridge } from "../lib/bridge";
import { resetOrgSessionsHubsForTests, sessionListPollMs } from "../lib/cloud-cp/org-sessions-hub";
import { useBotLastMessage } from "./useBotLastMessage";
import { useOrchestratorChildren } from "./useOrchestratorChildren";
import { useCloudSessionQuery, useCloudSessionsQuery } from "./useWorkspaceQuery";
import type { WorkspaceSession } from "../types/workspace";

// A control plane that counts session list reads: it answers If-None-Match
// with 304 while the list is unchanged and can send X-AO-Poll-Interval and
// X-AO-List-Changes-In. Each test uses its own organization, so no ETag or
// stream carries over.
const cp = vi.hoisted(() => ({
	orgId: "org-0",
	userId: "u-1",
	version: 1,
	items: [] as Record<string, unknown>[],
	hint: undefined as string | undefined,
	/** X-AO-List-Changes-In on every answer while set. */
	changesIn: undefined as string | undefined,
	/** The If-None-Match of each list read, null when unconditional. */
	reads: [] as (string | null)[],
	/** When each list read, each one session's read and each read of an orchestrator's children began (Date.now()). */
	readAt: [] as number[],
	lookupAt: [] as number[],
	childrenAt: [] as number[],
	/** The session of each one session's read, and how long such a read takes. */
	lookups: [] as string[],
	slowMs: 100,
	/** When each read of a session's chat events began, and what they answer. */
	chatAt: [] as number[],
	chatEvents: [] as Record<string, unknown>[],
}));

vi.mock("./useCloudCp", async () => {
	const { createCloudCpClient } = await import("../lib/cloud-cp/client");
	const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
	// Answers from the list as it is when the request arrives, 100 ms later.
	// One session's read, an orchestrator's children and a session's chat
	// events are answered too; anything else (projects) is an empty page.
	const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const { pathname: path, searchParams } = new URL(input instanceof Request ? input.url : String(input));
		if (path.endsWith("/chat-events")) {
			// A read of the chat's end; one that shows nothing asks for the first message as well.
			if (searchParams.has("before")) cp.chatAt.push(Date.now());
			const events = [...cp.chatEvents];
			await new Promise((resolve) => setTimeout(resolve, 100));
			return json({ events, hasMore: false, nextAfter: events.length });
		}
		const one = /\/sessions\/([^/]+)(\/children)?$/.exec(path);
		if (one) {
			(one[2] ? cp.childrenAt : cp.lookupAt).push(Date.now());
			if (!one[2]) cp.lookups.push(one[1]!);
			const at = new Date(Date.now()).toISOString();
			const body = one[2]
				? { items: [], page: { hasMore: false } }
				: { session: { id: one[1], orgId: cp.orgId, projectId: "p-1", kind: "worker", status: "working", runtimeConnected: true, observedState: "running", desiredState: "running", isTerminated: false, createdAt: at, updatedAt: at } };
			await new Promise((resolve) => setTimeout(resolve, cp.slowMs));
			return json(body);
		}
		if (!path.endsWith("/sessions")) return json({ items: [], page: { hasMore: false } });
		const ifNoneMatch = new Headers(input instanceof Request ? input.headers : init?.headers).get("If-None-Match");
		cp.reads.push(ifNoneMatch);
		cp.readAt.push(Date.now());
		const etag = `W/"v${cp.version}"`;
		const headers: Record<string, string> = {
			ETag: etag,
			"Cache-Control": "private, no-cache",
			...(cp.hint === undefined ? {} : { "X-AO-Poll-Interval": cp.hint }),
			...(cp.changesIn === undefined ? {} : { "X-AO-List-Changes-In": cp.changesIn }),
		};
		const body = ifNoneMatch === etag ? null : JSON.stringify({ items: cp.items, page: { hasMore: false } });
		await new Promise((resolve) => setTimeout(resolve, 100));
		if (body === null) return new Response(null, { status: 304, headers });
		return new Response(body, { status: 200, headers: { ...headers, "Content-Type": "application/json" } });
	};
	const client = createCloudCpClient({ baseUrl: "https://cp.test", getToken: async () => "token", fetchImpl });
	return { useCloudCp: () => ({ client, ready: true, baseUrl: "https://cp.test", userId: cp.userId }) };
});
// An empty orgId stands for a /me that has not answered yet.
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: cp.orgId === "" ? undefined : { id: cp.orgId }, ready: true }) }));

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

// The organization's session-events stream: "up" sends the version on
// connect, a keepalive every 15 s as the control plane does, and then whatever
// a test sends; "missing" is a control plane
// without the route (404), "older" an older one (501); "failing" answers 503;
// "busy" cannot take another stream (429 with Retry-After).
const stream = {
	mode: "up" as "up" | "missing" | "older" | "failing" | "busy",
	/** The Retry-After a busy control plane sends, in seconds. */
	retryAfterSeconds: 300,
	/** How long after connecting the control plane sends the current version. */
	connectDelayMs: 0,
	/** No byte gets through an accepted stream: a dead connection, or a proxy that holds the response back. */
	quiet: false,
	opens: 0,
	closes: 0,
	listener: undefined as ((event: CloudCpStreamEvent) => void) | undefined,
};

const KEEPALIVE_MS = 15 * SECOND;

function chunk(data: string): void {
	if (!stream.quiet) stream.listener?.({ type: "chunk", data });
}

function send(version: string): void {
	chunk(`id: ${version}\nevent: sessions\ndata: {"version":"${version}"}\n\n`);
}

let presenceListener: ((presence: PresenceLevel) => void) | undefined;
let hidden = false;

function setHidden(next: boolean): void {
	hidden = next;
	document.dispatchEvent(new Event("visibilitychange"));
}

function session(id: string, overrides: Record<string, unknown> = {}) {
	const at = new Date(Date.now()).toISOString();
	return { id, orgId: cp.orgId, projectId: "p-1", kind: "worker", status: "working", runtimeConnected: true, observedState: "running", desiredState: "running", isTerminated: false, createdAt: at, updatedAt: at, ...overrides };
}

let orgCounter = 0;
let queryClient: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;

async function advance(ms: number): Promise<void> {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

/** Mounts a view of the list and lets it settle for 10 s. */
async function mount() {
	const view = renderHook(() => useCloudSessionsQuery(), { wrapper });
	await advance(10 * SECOND);
	return view;
}

/** Changes the list every second for ten minutes, ending at version 601. */
async function changeEverySecondForTenMinutes(): Promise<void> {
	for (let version = 2; version <= 601; version++) {
		cp.version = version;
		cp.items = [session(`s-${version}`)];
		send(`v${version}`);
		await advance(SECOND);
	}
}

/** List reads during the next `ms`. */
async function readsDuring(ms: number): Promise<number> {
	const before = cp.reads.length;
	await advance(ms);
	return cp.reads.length - before;
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-20T10:00:00Z"));
	// No jitter: the fallback read comes every 60 s exactly.
	vi.spyOn(Math, "random").mockReturnValue(0.5);
	cp.orgId = `org-${++orgCounter}`;
	cp.userId = "u-1";
	cp.version = 1;
	cp.items = [session("s-1")];
	cp.hint = undefined;
	cp.changesIn = undefined;
	cp.reads = [];
	cp.readAt = [];
	cp.lookupAt = [];
	cp.childrenAt = [];
	cp.lookups = [];
	cp.slowMs = 100;
	cp.chatAt = [];
	cp.chatEvents = [];
	stream.mode = "up";
	stream.retryAfterSeconds = 300;
	stream.connectDelayMs = 0;
	stream.quiet = false;
	stream.opens = 0;
	stream.closes = 0;
	stream.listener = undefined;
	vi.spyOn(aoBridge.cloudCp, "openStream").mockImplementation(async () => {
		stream.opens++;
		if (stream.mode === "missing") throw new Error("CLOUD_CP_STREAM_ERROR 404 not found");
		if (stream.mode === "older") throw new Error("CLOUD_CP_STREAM_ERROR 501 not implemented");
		if (stream.mode === "failing") throw new Error("CLOUD_CP_STREAM_ERROR 503 unavailable");
		if (stream.mode === "busy") throw new Error(`CLOUD_CP_STREAM_ERROR 429 retry-after=${stream.retryAfterSeconds} Too many streams.`);
		return { streamId: `stream-${stream.opens}` };
	});
	vi.spyOn(aoBridge.cloudCp, "onStreamEvent").mockImplementation((_id, listener) => {
		stream.listener = listener;
		// The control plane sends the current version on connect.
		setTimeout(() => send(`v${cp.version}`), stream.connectDelayMs);
		const keepalive = setInterval(() => chunk(": keepalive\n\n"), KEEPALIVE_MS);
		return () => {
			clearInterval(keepalive);
			if (stream.listener === listener) stream.listener = undefined;
		};
	});
	vi.spyOn(aoBridge.cloudCp, "closeStream").mockImplementation(() => {
		stream.closes++;
	});
	vi.spyOn(aoBridge.attention, "getPresence").mockResolvedValue("active");
	vi.spyOn(aoBridge.attention, "onPresenceChange").mockImplementation((listener) => {
		presenceListener = listener;
		return () => {
			presenceListener = undefined;
		};
	});
	hidden = false;
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
	queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000, refetchOnWindowFocus: false, networkMode: "always" } } });
});

afterEach(() => {
	presenceListener?.("active");
	setHidden(false);
	cleanup();
	resetOrgSessionsHubsForTests();
	queryClient.clear();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the cloud session list follows the organization's stream", () => {
	it("reads nothing in an idle hour while the stream is up", async () => {
		await mount();
		// The first read, then one conditional read for the version the stream
		// opened with, 3 s after the first began.
		expect(cp.reads).toEqual([null, 'W/"v1"']);
		// Keepalives alone keep a stream with nothing to say open.
		expect(await readsDuring(HOUR)).toBe(0);
		expect([stream.opens, stream.closes]).toEqual([1, 0]);
	});

	it("reads once per change, conditionally, and shows the change within a second", async () => {
		const { result } = await mount();
		cp.version = 2;
		cp.items = [session("s-1"), session("s-2")];
		send("v2");
		expect(await readsDuring(SECOND)).toBe(1);
		expect(cp.reads.at(-1)).toBe('W/"v1"');
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-1", "s-2"]);

		// A repeated version reads nothing.
		send("v2");
		expect(await readsDuring(SECOND)).toBe(0);
	});

	it("keeps the cached list on a 304", async () => {
		const { result } = await mount();
		const before = result.current.data;
		// Mounting already ended on a 304 (the stream's first version), so the stored page must be what it shows.
		expect(before?.map((item) => item.id)).toEqual(["s-1"]);
		// A change this person's list does not show: the ETag stays.
		send("v9");
		expect(await readsDuring(SECOND)).toBe(1);
		expect(cp.reads.at(-1)).toBe('W/"v1"');
		expect(result.current.data).toBe(before);
	});

	it("follows a burst of changes during a read with one more read, 3 s after the first began", async () => {
		await mount();
		const before = cp.reads.length;
		cp.version = 2;
		send("v2");
		await advance(10);
		cp.version = 4;
		send("v3");
		send("v4");
		await advance(2 * SECOND);
		expect(cp.reads.slice(before)).toEqual(['W/"v1"']);
		await advance(SECOND);
		expect(cp.reads.slice(before)).toEqual(['W/"v1"', 'W/"v2"']);
	});

	it("reads at most once every 3 s while the list changes every second, and shows the last change", async () => {
		const { result } = await mount();
		const before = cp.reads.length;
		await changeEverySecondForTenMinutes();
		const reads = cp.reads.length - before;
		expect(reads).toBeGreaterThanOrEqual(195);
		expect(reads).toBeLessThanOrEqual(201);
		await advance(3 * SECOND);
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-601"]);
	});

	it("keeps the stream while idle and reads at most once a minute, showing the last change", async () => {
		const { result } = await mount();
		presenceListener?.("idle");
		const before = cp.reads.length;
		await changeEverySecondForTenMinutes();
		const reads = cp.reads.length - before;
		expect(reads).toBeGreaterThanOrEqual(9);
		expect(reads).toBeLessThanOrEqual(11);
		expect(stream.closes).toBe(0);
		await advance(MINUTE);
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-601"]);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("reads a change it held back while idle at once when someone is back", async () => {
		const { result } = await mount();
		presenceListener?.("idle");
		cp.version = 2;
		cp.items = [session("s-1"), session("s-2")];
		send("v2");
		expect(await readsDuring(10 * SECOND)).toBe(0);
		presenceListener?.("active");
		expect(await readsDuring(SECOND)).toBe(1);
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-1", "s-2"]);
	});

	it("shares one stream, one timer and one read per change among every view of the list", async () => {
		const views = [];
		for (let index = 0; index < 5; index++) views.push(await mount());
		expect(stream.opens).toBe(1);
		const settled = cp.reads.length;
		cp.version = 2;
		send("v2");
		expect(await readsDuring(SECOND)).toBe(1);
		expect(cp.reads.length - settled).toBe(1);
		// A view that closes and opens again keeps the stream and reads nothing.
		views[0]!.unmount();
		await mount();
		expect(stream.opens).toBe(1);
		expect(await readsDuring(HOUR)).toBe(0);
		// An hour on, the cached list is still current: a new view reads nothing.
		const settledAgain = cp.reads.length;
		await mount();
		expect(cp.reads.length).toBe(settledAgain);
	});

	it("does not read for the version the stream opened with when a read started after it opened", async () => {
		stream.connectDelayMs = 2 * SECOND;
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await advance(500);
		// A read that starts after the stream opened, before its first event.
		act(() => {
			void result.current.refetch();
		});
		await advance(500);
		expect(cp.reads).toHaveLength(2);
		await advance(5 * SECOND);
		expect(cp.reads).toHaveLength(2);
	});

	it("joins a read under way instead of restarting it", async () => {
		// The stream's first version comes while a refetch of a list already shown is under way.
		stream.connectDelayMs = 550;
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await advance(500);
		act(() => {
			void result.current.refetch();
		});
		await advance(400);
		expect(cp.reads).toHaveLength(2);
		// That read started before the version came, so one more follows, 3 s after the hub's read began.
		await advance(3 * SECOND);
		expect(cp.reads).toEqual([null, 'W/"v1"', 'W/"v1"']);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("never sends one person's ETag with another person's read", async () => {
		const first = await mount();
		expect(cp.reads[0]).toBeNull();
		first.unmount();
		// Signing out clears the cache; someone else signs in to the same organization.
		queryClient.clear();
		cp.userId = "u-2";
		const before = cp.reads.length;
		await mount();
		expect(cp.reads[before]).toBeNull();
	});

	it.each([500, 3 * SECOND])("gives another person who signs in to the same organization without a sign-out their own list and stream (/me takes %i ms)", async (meMs) => {
		const view = await mount();
		expect(view.result.current.data?.map((item) => item.id)).toEqual(["s-1"]);
		const orgId = cp.orgId;
		// Nothing changed in the organization, so its stream says nothing.
		cp.userId = "u-2";
		cp.items = [session("s-of-u-2")];
		cp.orgId = "";
		view.rerender();
		await advance(meMs);
		cp.orgId = orgId;
		view.rerender();
		expect(view.result.current.data).toBeUndefined();
		await advance(10 * SECOND);
		expect(view.result.current.data?.map((item) => item.id)).toEqual(["s-of-u-2"]);
		expect([stream.opens, stream.closes]).toEqual([2, 1]);
	});

	it("reads a change that came after the last view closed, once another opens while the stream still lingers", async () => {
		const view = await mount();
		view.unmount();
		await advance(200);
		cp.version = 2;
		cp.items = [session("s-2")];
		send("v2");
		await advance(200);
		const reads = cp.reads.length;
		const again = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await advance(SECOND);
		expect(again.result.current.data?.map((item) => item.id)).toEqual(["s-2"]);
		expect(cp.reads.length - reads).toBe(1);
		expect(stream.opens).toBe(1);
		// Nothing changed: closing and opening a view reads nothing.
		again.unmount();
		await advance(200);
		renderHook(() => useCloudSessionsQuery(), { wrapper });
		expect(await readsDuring(MINUTE)).toBe(0);
	});

	it("reads a change by time alone that came due after the last view closed", async () => {
		cp.changesIn = "10";
		const view = await mount();
		cp.changesIn = undefined;
		// Due 10 to 12 s after the read 3 s in was answered.
		await advance(3_600);
		view.unmount();
		cp.version = 2;
		cp.items = [session("s-2")];
		await advance(800);
		const again = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await advance(SECOND);
		expect(again.result.current.data?.map((item) => item.id)).toEqual(["s-2"]);
	});

	it("closes the stream and reads nothing more once no view of the list is left, as after signing out", async () => {
		const view = await mount();
		expect(stream.opens).toBe(1);
		view.unmount();
		await advance(2 * SECOND);
		expect(stream.closes).toBe(1);
		// A change the closing stream still sends reads nothing.
		cp.version = 2;
		send("v2");
		expect(await readsDuring(HOUR)).toBe(0);
		expect(stream.opens).toBe(1);
	});

	it("closes one organization's stream and opens the other's when the organization changes", async () => {
		const view = await mount();
		const openStream = vi.mocked(aoBridge.cloudCp.openStream);
		const first = cp.orgId;
		cp.orgId = `org-${++orgCounter}`;
		cp.items = [session("s-other")];
		view.rerender();
		await advance(10 * SECOND);
		expect(stream.opens).toBe(2);
		expect(stream.closes).toBe(1);
		expect(JSON.stringify(openStream.mock.calls[0])).toContain(first);
		expect(JSON.stringify(openStream.mock.calls[1])).toContain(cp.orgId);
		expect(view.result.current.data?.map((item) => item.id)).toEqual(["s-other"]);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("reads every 60 s while the stream fails, and retries the stream with backoff", async () => {
		stream.mode = "failing";
		await mount();
		const opens = stream.opens;
		const reads = await readsDuring(HOUR);
		expect(reads).toBeGreaterThanOrEqual(59);
		expect(reads).toBeLessThanOrEqual(60);
		// Backoff grows to a minute: far fewer than one attempt every few seconds.
		expect(stream.opens - opens).toBeLessThanOrEqual(90);
		expect(cp.reads.slice(-3)).toEqual(['W/"v1"', 'W/"v1"', 'W/"v1"']);
	});

	// The pace the app had before there was a stream, so a control plane that
	// does not have it yet shows changes no later than it did.
	it.each([
		["without the stream (404)", "missing", "active"],
		["without the stream (404), while idle", "missing", "idle"],
		["that is older (501)", "older", "active"],
	] as const)("reads every 5 s from a control plane %s, and tries the stream again every 30 minutes", async (_what, mode, presence) => {
		stream.mode = mode;
		await mount();
		presenceListener?.(presence);
		expect(stream.opens).toBe(1);
		const reads = await readsDuring(HOUR);
		// Each read takes 100 ms before the next 5 s start.
		expect(reads).toBeGreaterThanOrEqual(700);
		expect(reads).toBeLessThanOrEqual(710);
		expect(stream.opens).toBe(3);
	});

	it("reads slower than every 5 s from a control plane without the stream that asks for more than 60 s", async () => {
		stream.mode = "missing";
		cp.hint = "120";
		await mount();
		await advance(2 * MINUTE);
		const reads = await readsDuring(HOUR);
		expect(reads).toBeGreaterThanOrEqual(29);
		expect(reads).toBeLessThanOrEqual(30);
	});

	it("reads on the timer while an accepted stream delivers nothing, and opens it again with backoff", async () => {
		// A proxy that holds the response back until it ends.
		stream.quiet = true;
		const { result } = await mount();
		cp.version = 2;
		cp.items = [session("s-1"), session("s-2")];
		await advance(MINUTE);
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-1", "s-2"]);
		const opens = stream.opens;
		const reads = await readsDuring(HOUR);
		expect(reads).toBeGreaterThanOrEqual(59);
		expect(reads).toBeLessThanOrEqual(60);
		// 45 to 50 s of silence, then up to a minute of backoff.
		expect(stream.opens - opens).toBeGreaterThanOrEqual(30);
		expect(stream.opens - opens).toBeLessThanOrEqual(50);
		expect(stream.closes).toBe(stream.opens - 1);
	});

	it("opens a stream that went silent again, and shows what changed meanwhile", async () => {
		const { result } = await mount();
		await advance(6 * SECOND);
		// The network changes a second after a keepalive: nothing arrives any more, and nothing says so.
		stream.quiet = true;
		cp.version = 2;
		cp.items = [session("s-2")];
		await advance(40 * SECOND);
		expect([stream.opens, stream.closes]).toEqual([1, 0]);
		await advance(5 * SECOND);
		expect(stream.closes).toBe(1);
		stream.quiet = false;
		await advance(8 * SECOND);
		expect(stream.opens).toBe(2);
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-2"]);
		expect(await readsDuring(HOUR)).toBe(0);
		expect([stream.opens, stream.closes]).toEqual([2, 1]);
	});

	it("opens a new stream on return from sleep, and keeps the one that is alive on return from a hidden window", async () => {
		const { result } = await mount();
		setHidden(true);
		await advance(2 * MINUTE);
		setHidden(false);
		await advance(10 * SECOND);
		expect([stream.opens, stream.closes]).toEqual([1, 0]);

		// Asleep: no timer runs and no byte arrives while the clock moves on.
		presenceListener?.("away");
		vi.setSystemTime(Date.now() + HOUR);
		cp.version = 2;
		cp.items = [session("s-2")];
		presenceListener?.("active");
		await advance(SECOND);
		expect([stream.opens, stream.closes]).toEqual([2, 1]);
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-2"]);
	});

	it.each([
		["refused with Retry-After", "busy", 5 * MINUTE],
		["the control plane does not have", "missing", 30 * MINUTE],
	] as const)("opens a stream %s no sooner for a new view, a shown window or a return", async (_what, mode, wait) => {
		stream.mode = mode;
		const views = [await mount()];
		const refusedAt = Date.now() - 10 * SECOND;
		for (let i = 0; i < 5; i++) {
			views.push(renderHook(() => useCloudSessionsQuery(), { wrapper }));
			setHidden(true);
			await advance(SECOND);
			setHidden(false);
			await advance(SECOND);
			presenceListener?.("away");
			await advance(SECOND);
			presenceListener?.("active");
			await advance(SECOND);
		}
		expect(stream.opens).toBe(1);
		// Nor for a view that opens after the last one closed.
		for (const view of views) view.unmount();
		await advance(5 * SECOND);
		renderHook(() => useCloudSessionsQuery(), { wrapper });
		await advance(refusedAt + wait - Date.now() - SECOND);
		expect(stream.opens).toBe(1);
		await advance(MINUTE);
		expect(stream.opens).toBe(2);
	});

	it("keeps the backoff of a stream that fails when views mount and the window is shown", async () => {
		stream.mode = "failing";
		// Failures 0, 3.75 and 11.25 s in; the next open is due 26.25 s in.
		await mount();
		await advance(2 * SECOND);
		expect(stream.opens).toBe(3);
		for (let i = 0; i < 5; i++) {
			renderHook(() => useCloudSessionsQuery(), { wrapper });
			setHidden(true);
			await advance(SECOND);
			setHidden(false);
			await advance(SECOND);
		}
		expect(stream.opens).toBe(3);
		await advance(5 * SECOND);
		expect(stream.opens).toBe(4);
	});

	it("reads every 60 s while the control plane cannot take another stream, and opens it again only after Retry-After", async () => {
		stream.mode = "busy";
		await mount();
		expect(stream.opens).toBe(1);
		// Retry-After 300 s, plus 10% (half the 20% jitter at Math.random 0.5): 330 s after the refusal.
		const reads = await readsDuring(310 * SECOND);
		expect(stream.opens).toBe(1);
		expect(reads).toBeGreaterThanOrEqual(5);
		expect(reads).toBeLessThanOrEqual(6);
		await advance(20 * SECOND);
		expect(stream.opens).toBe(2);
		// Never sooner, however often it is refused: one open every 330 s, 10 or 11 in the hour.
		const hourReads = await readsDuring(HOUR);
		expect(hourReads).toBeGreaterThanOrEqual(59);
		expect(hourReads).toBeLessThanOrEqual(60);
		expect(stream.opens).toBeLessThanOrEqual(2 + 11);
		expect(stream.opens).toBeGreaterThanOrEqual(2 + 10);
	});

	it.each([
		[0, 300],
		[0.99, 359.4],
	])("spreads the retries of apps refused together: at Math.random %f it opens the stream %f s after the refusal", async (random, seconds) => {
		vi.mocked(Math.random).mockReturnValue(random);
		stream.mode = "busy";
		await mount();
		await advance(seconds * SECOND - 10 * SECOND - 2 * SECOND);
		expect(stream.opens).toBe(1);
		await advance(4 * SECOND);
		expect(stream.opens).toBe(2);
	});

	it("waits at most 30 minutes, plus jitter, however long Retry-After says", async () => {
		stream.mode = "busy";
		stream.retryAfterSeconds = 40 * 24 * 60 * 60;
		await mount();
		// 30 minutes plus 10%: 33 minutes after the refusal.
		await advance(32 * MINUTE);
		expect(stream.opens).toBe(1);
		await advance(2 * MINUTE);
		expect(stream.opens).toBe(2);
	});

	it("follows the stream once the control plane can take it again, and reads only on change", async () => {
		stream.mode = "busy";
		stream.retryAfterSeconds = 30;
		await mount();
		stream.mode = "up";
		await advance(MINUTE);
		expect(stream.opens).toBe(2);
		expect(await readsDuring(HOUR)).toBe(0);
		cp.version = 2;
		cp.items = [session("s-2")];
		send("v2");
		expect(await readsDuring(SECOND)).toBe(1);
	});

	it("switches to the stream when the control plane gains it", async () => {
		stream.mode = "missing";
		await mount();
		stream.mode = "up";
		await advance(31 * MINUTE);
		expect(stream.opens).toBe(2);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it.each([
		["120", 120],
		["5", 15],
		["3600", 600],
	])("honors a poll hint of %s s as %i s while the stream is down", async (hint, seconds) => {
		stream.mode = "failing";
		cp.hint = hint;
		await mount();
		await advance(10 * MINUTE);
		const reads = await readsDuring(HOUR);
		// Each read takes 100 ms before the next interval starts.
		const expected = HOUR / (seconds * SECOND);
		expect(reads).toBeGreaterThanOrEqual(Math.floor(expected * 0.99) - 1);
		expect(reads).toBeLessThanOrEqual(Math.ceil(expected));
	});

	it("reads every 15 s while a session is starting and the stream is down", async () => {
		stream.mode = "failing";
		cp.items = [session("s-1", { observedState: "provisioning", runtimeConnected: false })];
		await mount();
		const reads = await readsDuring(10 * MINUTE);
		expect(reads).toBeGreaterThanOrEqual(38);
		expect(reads).toBeLessThanOrEqual(40);
	});

	it("reads nothing while the app is hidden, closes the stream after 5 minutes, and reads once when shown", async () => {
		const { result } = await mount();
		setHidden(true);
		cp.version = 2;
		cp.items = [session("s-1"), session("s-2")];
		send("v2");
		expect(await readsDuring(MINUTE)).toBe(0);
		await advance(4 * MINUTE);
		expect(stream.closes).toBe(1);
		expect(await readsDuring(HOUR)).toBe(0);
		expect(stream.opens).toBe(1);

		setHidden(false);
		expect(await readsDuring(2 * SECOND)).toBe(1);
		expect(cp.reads.at(-1)).toBe('W/"v1"');
		expect(stream.opens).toBe(2);
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-1", "s-2"]);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("reads nothing while the window is minimized or the screen locked, and once on return", async () => {
		stream.mode = "missing";
		await mount();
		presenceListener?.("away");
		expect(await readsDuring(HOUR)).toBe(0);
		presenceListener?.("active");
		expect(await readsDuring(SECOND)).toBe(1);
	});

	it("reads every 120 s while idle and the stream is down, even while a session is starting", async () => {
		stream.mode = "failing";
		cp.items = [session("s-1", { observedState: "provisioning", runtimeConnected: false })];
		await mount();
		presenceListener?.("idle");
		const reads = await readsDuring(HOUR);
		expect(reads).toBeGreaterThanOrEqual(29);
		expect(reads).toBeLessThanOrEqual(30);
	});
});

// A change that comes from time alone (a session going silent, a hold that
// resets) moves no stream version; the list says when it is due. Math.random
// is 0.5, so each such read comes 1 s after the time the list names.
describe("a list that changes by time alone", () => {
	it("is read once when the control plane says, and shows the change", async () => {
		cp.changesIn = "40";
		const { result } = await mount();
		// Both reads while mounting named it; the newer one (3 s in) counts.
		cp.changesIn = undefined;
		expect(await readsDuring(30 * SECOND)).toBe(0);
		// The list changes by time alone: a new ETag, and no stream event.
		cp.version = 2;
		cp.items = [session("s-1"), session("s-2")];
		expect(await readsDuring(5 * SECOND)).toBe(1);
		expect(cp.reads.at(-1)).toBe('W/"v1"');
		expect(result.current.data?.map((item) => item.id)).toEqual(["s-1", "s-2"]);
		// That list names no time: nothing more.
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("lets a newer list replace the time an older one named", async () => {
		cp.changesIn = "40";
		await mount();
		// A change the stream sends, 10 s in; the list it reads changes by time 100 s later.
		cp.changesIn = "100";
		cp.version = 2;
		send("v2");
		expect(await readsDuring(SECOND)).toBe(1);
		cp.changesIn = undefined;
		expect(await readsDuring(95 * SECOND)).toBe(0);
		expect(await readsDuring(10 * SECOND)).toBe(1);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("drops the read when a newer list names no time", async () => {
		cp.changesIn = "40";
		await mount();
		cp.changesIn = undefined;
		cp.version = 2;
		send("v2");
		expect(await readsDuring(SECOND)).toBe(1);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("reads nothing for it while away, and once on return", async () => {
		cp.changesIn = "40";
		await mount();
		presenceListener?.("away");
		expect(await readsDuring(2 * MINUTE)).toBe(0);
		cp.changesIn = undefined;
		presenceListener?.("active");
		expect(await readsDuring(SECOND)).toBe(1);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("reads at most once every 3 s however soon the list changes", async () => {
		cp.changesIn = "0";
		await mount();
		const reads = await readsDuring(30 * SECOND);
		expect(reads).toBeGreaterThanOrEqual(9);
		expect(reads).toBeLessThanOrEqual(11);
		cp.changesIn = undefined;
		await advance(5 * SECOND);
		expect(await readsDuring(HOUR)).toBe(0);
	});

	it("reads at most once a minute while idle", async () => {
		cp.changesIn = "0";
		await mount();
		presenceListener?.("idle");
		const reads = await readsDuring(5 * MINUTE);
		expect(reads).toBeGreaterThanOrEqual(4);
		expect(reads).toBeLessThanOrEqual(6);
		cp.changesIn = undefined;
		await advance(2 * MINUTE);
		expect(await readsDuring(HOUR)).toBe(0);
	});
});

describe("reads that follow the list", () => {
	// An orchestrator in the organization, and a session the list does not show
	// (one the person opened before the list had it, or past its first page).
	const orchestrator = () => ({ id: "o-1", kind: "orchestrator", cloud: { orgId: cp.orgId } }) as unknown as WorkspaceSession;
	const since = (times: number[], at: number) => times.filter((time) => time >= at).length;
	const counts = (at: number) => [since(cp.readAt, at), since(cp.lookupAt, at), since(cp.childrenAt, at)];

	/** Mounts a view of the list, a lookup of a session it does not show and an orchestrator's children; settles for 10 s. */
	async function mountFollowers(poll = true) {
		const view = renderHook(() => ({
			list: useCloudSessionsQuery(),
			lookup: useCloudSessionQuery(cp.orgId, "s-9", true, poll),
			children: useOrchestratorChildren(orchestrator()),
		}), { wrapper });
		await advance(10 * SECOND);
		return view;
	}

	it("reads them right after the list takes in a change, not on their timers", async () => {
		await mountFollowers();
		const at = Date.now();
		cp.version = 2;
		send("v2");
		// The list is read first; they follow once it has the change.
		await advance(50);
		expect(counts(at)).toEqual([1, 0, 0]);
		await advance(SECOND);
		expect(counts(at)).toEqual([1, 1, 1]);
	});

	it("reads them at most once every 3 s while the list changes every second", async () => {
		await mountFollowers();
		const at = Date.now();
		for (let version = 2; version <= 61; version++) {
			cp.version = version;
			send(`v${version}`);
			await advance(SECOND);
		}
		await advance(SECOND);
		const [list, lookups, children] = counts(at);
		expect(list).toBeGreaterThanOrEqual(19);
		expect(list).toBeLessThanOrEqual(21);
		expect([lookups, children]).toEqual([list, list]);
	});

	it("reads them when the list changes by time alone", async () => {
		cp.changesIn = "40";
		await mountFollowers();
		cp.changesIn = undefined;
		const at = Date.now();
		cp.version = 2;
		await advance(40 * SECOND);
		expect(since(cp.readAt, at)).toBe(1);
		const read = cp.readAt.at(-1)!;
		const right = (time: number) => time >= read && time <= read + 300;
		expect([cp.lookupAt.some(right), cp.childrenAt.some(right)]).toEqual([true, true]);
	});

	it("reads nothing while away, and each once when someone is back", async () => {
		await mountFollowers();
		const at = Date.now();
		setHidden(true);
		cp.version = 2;
		send("v2");
		await advance(2 * MINUTE);
		expect(counts(at)).toEqual([0, 0, 0]);
		setHidden(false);
		await advance(SECOND);
		expect(counts(at)).toEqual([1, 1, 1]);
	});

	it("starts no read of them for a list read that ends after everyone left, and reads each once when someone is back", async () => {
		await mountFollowers();
		const at = Date.now();
		cp.version = 2;
		send("v2");
		await advance(50);
		setHidden(true);
		await advance(2 * MINUTE);
		expect(counts(at)).toEqual([1, 0, 0]);
		setHidden(false);
		await advance(SECOND);
		expect(counts(at)).toEqual([2, 1, 1]);
	});

	it("reads them once more when the list takes in a change while their first read is still under way", async () => {
		await mount();
		const at = Date.now();
		cp.version = 2;
		send("v2");
		await advance(50);
		renderHook(() => ({
			lookup: useCloudSessionQuery(cp.orgId, "s-9", true, true),
			children: useOrchestratorChildren(orchestrator()),
		}), { wrapper });
		await advance(2 * SECOND);
		// Those began after the stream said so: one each is enough.
		expect(counts(at)).toEqual([1, 1, 1]);
		cp.slowMs = 5 * SECOND;
		renderHook(() => useCloudSessionQuery(cp.orgId, "s-10", true, true), { wrapper });
		await advance(3 * SECOND);
		const before = cp.lookups.filter((id) => id === "s-10").length;
		cp.version = 3;
		send("v3");
		await advance(20 * SECOND);
		expect([before, cp.lookups.filter((id) => id === "s-10").length]).toEqual([1, 2]);
	});

	it("leaves a change to the return when everyone left before the first read it waits for ended", async () => {
		await mount();
		cp.slowMs = 5 * SECOND;
		renderHook(() => useCloudSessionQuery(cp.orgId, "s-10", true, true), { wrapper });
		await advance(3 * SECOND);
		cp.version = 2;
		send("v2");
		// The list has the change; the lookup's first read, from before it, runs on.
		await advance(SECOND);
		setHidden(true);
		await advance(MINUTE);
		expect(cp.lookups).toEqual(["s-10"]);
		setHidden(false);
		await advance(20 * SECOND);
		expect(cp.lookups).toEqual(["s-10", "s-10"]);
	});

	it("reads them after the stream comes back when the list changed while it was down", async () => {
		const { result } = await mountFollowers();
		const at = Date.now();
		stream.connectDelayMs = 3 * SECOND;
		act(() => stream.listener?.({ type: "end" }));
		cp.version = 2;
		// The stream opens again 3.75 s later; a read after that, before its first event, takes the change in.
		await advance(5 * SECOND);
		act(() => {
			void result.current.list.refetch();
		});
		await advance(500);
		expect(counts(at)).toEqual([1, 0, 0]);
		// Its first event names the version that read already had.
		await advance(2500);
		expect(counts(at)).toEqual([1, 1, 1]);
	});

	it("reads them with every read of the list from a control plane without the stream", async () => {
		stream.mode = "missing";
		await mountFollowers();
		const at = Date.now();
		await advance(MINUTE);
		const [list, lookups, children] = counts(at);
		expect(list).toBeGreaterThanOrEqual(11);
		expect(list).toBeLessThanOrEqual(12);
		// The last list read's followers may still be due.
		expect(lookups).toBeGreaterThanOrEqual(list - 1);
		expect(lookups).toBeLessThanOrEqual(list + 1);
		expect(children).toBe(lookups);
	});

	it("leaves a session the list shows to the list", async () => {
		await mountFollowers(false);
		const at = Date.now();
		cp.version = 2;
		send("v2");
		await advance(SECOND);
		expect(counts(at)).toEqual([1, 0, 1]);
	});

	it("reads a session once per change, however many views show it", async () => {
		renderHook(() => ({
			list: useCloudSessionsQuery(),
			first: useCloudSessionQuery(cp.orgId, "s-9", true, true),
			second: useCloudSessionQuery(cp.orgId, "s-9", true, true),
		}), { wrapper });
		await advance(10 * SECOND);
		for (const version of [2, 3]) {
			const at = Date.now();
			cp.version = version;
			send(`v${version}`);
			await advance(4 * SECOND);
			expect([since(cp.readAt, at), since(cp.lookupAt, at)]).toEqual([1, 1]);
		}
	});

	it("reads a Cloud orchestrator's chat with the list until someone writes to it", async () => {
		renderHook(() => ({ list: useCloudSessionsQuery(), lastMessage: useBotLastMessage("o-1", undefined, cp.orgId) }), { wrapper });
		await advance(10 * SECOND);
		const change = async (version: number) => {
			const at = Date.now();
			cp.version = version;
			send(`v${version}`);
			await advance(SECOND);
			return [since(cp.readAt, at), since(cp.chatAt, at)];
		};
		expect(await change(2)).toEqual([1, 1]);
		// Someone writes; the read after the next change sees it.
		cp.chatEvents = [{ sessionId: "o-1", sequence: 1, type: "chat.user_message", createdAt: new Date(Date.now()).toISOString(), payload: {} }];
		await advance(3 * SECOND);
		expect(await change(3)).toEqual([1, 1]);
		// From then on the page is left to its timer.
		await advance(3 * SECOND);
		expect(await change(4)).toEqual([1, 0]);
	});

	it("opens no stream of its own without a view of the list", async () => {
		renderHook(() => ({
			lookup: useCloudSessionQuery(cp.orgId, "s-9", true, true),
			children: useOrchestratorChildren(orchestrator()),
		}), { wrapper });
		await advance(MINUTE);
		expect(stream.opens).toBe(0);
		expect(cp.reads).toHaveLength(0);
		// Each is read on its own timer instead.
		expect(cp.lookupAt.length).toBeGreaterThanOrEqual(2);
		expect(cp.childrenAt.length).toBeGreaterThanOrEqual(2);
	});
});

describe("the fallback read interval", () => {
	it("clamps the hint to 15..600 s, defaults to 60 s, and jitters by 20%", () => {
		expect(sessionListPollMs(undefined, false, () => 0.5)).toBe(60 * SECOND);
		expect(sessionListPollMs(1, false, () => 0.5)).toBe(15 * SECOND);
		expect(sessionListPollMs(86_400, false, () => 0.5)).toBe(600 * SECOND);
		expect(sessionListPollMs(60, false, () => 0)).toBe(48 * SECOND);
		expect(sessionListPollMs(60, false, () => 1)).toBe(72 * SECOND);
		// A starting session reads at the minimum unless the control plane asks for slower than the default.
		expect(sessionListPollMs(undefined, true, () => 0.5)).toBe(15 * SECOND);
		expect(sessionListPollMs(300, true, () => 0.5)).toBe(300 * SECOND);
	});
});
