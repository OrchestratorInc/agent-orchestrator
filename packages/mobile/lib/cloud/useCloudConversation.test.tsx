import { useCloudTurnRecovery } from "./useCloudTurnRecovery";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetCloudAccountCaches } from "./accountCaches";
import type { ConversationSnapshot } from "../chat/types";
import { useChatModelWheel } from "../chat/useChatModelWheel";
import { NOT_REPORTED, turnSettingsRows } from "../chat/turnSettingsModel";
import { CLOUD_CHAT_NEWEST, CLOUD_CHAT_READ_BACK_PAGES } from "./chatHistory";
import { createCloudClient, type CloudClient } from "./client";
import { cachedAgentCatalog } from "./modelCatalog";
import { DELETE_UNCONFIRMED, QUEUED_STEER_STALE_MS, STEER_UNCONFIRMED } from "./queuedMessages";
import { CloudError } from "./errors";
import { isAbortError } from "../request";
import type { CloudChatEventsPage, CloudClientEvent, CloudSession } from "./types";
import { CLOUD_SETTINGS_WAIT_MS } from "../../../shared/chat/cloud-approval";
import { SETTINGS_SHARE_RETRY_MS, useCloudConversation, type CloudConversation } from "./useCloudConversation";

const storage = vi.hoisted(() => ({
	getItem: (async (_key: string) => null) as (key: string) => Promise<string | null>,
	setItem: (async (_key: string, _value: string) => undefined) as (key: string, value: string) => Promise<void>,
	removeItem: (async (_key: string) => undefined) as (key: string) => Promise<void>,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: (key: string) => storage.getItem(key),
	setItem: (key: string, value: string) => storage.setItem(key, value),
	removeItem: (key: string) => storage.removeItem(key),
} }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "key" }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
const streams = vi.hoisted(() => ({ opened: 0, onOpenChange: undefined as undefined | ((open: boolean) => void), onEvents: undefined as undefined | ((events: unknown[]) => void), onLive: undefined as undefined | ((live: unknown) => void) }));
vi.mock("./eventStream", () => ({
	followCloudSessionEvents: (input: { onOpenChange(open: boolean): void; onEvents(events: unknown[]): void; onLive?(live: unknown): void }) => {
		streams.opened++;
		streams.onOpenChange = input.onOpenChange;
		streams.onEvents = input.onEvents;
		streams.onLive = input.onLive;
		return () => { streams.onEvents = undefined; streams.onLive = undefined; };
	},
}));

// Cursor's worker lists no chat models, so no catalog is asked for.
const SESSION = {
	id: "s1", orgId: "org", projectId: "p", kind: "worker", harness: "cursor", displayName: "Long task", branch: "ao/long",
	mode: "trusted", interfaceMode: "chat", activityState: "active", status: "working", runtimeConnected: true, observedState: "running",
	isTerminated: false, createdAt: "2026-11-09T10:00:00Z", updatedAt: "2026-11-09T12:00:00Z",
} as unknown as CloudSession;

// One turn per 50 events, each opened by its prompt, as the control plane pages them.
const event = (sequence: number): CloudClientEvent => {
	const turnId = `t${Math.ceil(sequence / 50)}`;
	const opens = sequence % 50 === 1;
	return {
		sessionId: "s1", sequence, createdAt: new Date(Date.UTC(2026, 10, 9, 10, 0, sequence)).toISOString(),
		type: opens ? "chat.user_message" : sequence % 50 === 0 ? "chat.turn_completed" : "chat.assistant_delta",
		payload: opens ? { turnId, text: `Prompt ${turnId}` } : { turnId, itemId: "a", text: "." },
	};
};
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => event(from + index));
const page = (events: CloudClientEvent[], extra: Partial<CloudChatEventsPage> = {}): CloudChatEventsPage => ({ events, hasMore: false, nextAfter: events.at(-1)?.sequence ?? 0, ...extra });

type Query = { after?: number; before?: number; since?: string; limit?: number };
/** A control plane holding events 1–450 that reads back. */
function cloud(newest = 450) {
	const listChatEvents = vi.fn(async (_org: string, _session: string, query: Query): Promise<CloudChatEventsPage> => {
		if (query.after !== undefined) return page(range(query.after + 1, newest), { hasOlder: false, nextBefore: query.after + 1 });
		if (query.before === CLOUD_CHAT_NEWEST) return page(range(newest - 149, newest), { hasOlder: true, nextBefore: newest - 149 });
		if (query.since) return page(range(201, 300), { hasOlder: true, nextBefore: 201 });
		return page(range(1, 200), { hasOlder: false, nextBefore: 1 });
	});
	return {
		baseUrl: "https://cloud",
		listChatEvents,
		getSession: vi.fn(async () => ({ session: SESSION })),
		touchPresence: vi.fn(async () => undefined),
		listAgentModels: vi.fn(async () => ({ models: [] })),
	} as unknown as CloudClient & { listChatEvents: typeof listChatEvents };
}

let renderer: ReactTestRenderer | undefined;
let chat: CloudConversation;
function Probe({ client, active = true }: { client: CloudClient; active?: boolean }) {
	chat = useCloudConversation({ client, orgId: "org", sessionId: "s1", initial: SESSION, active });
	return null;
}
const settle = () => act(async () => { for (let tick = 0; tick < 6; tick++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const open = async (client: CloudClient) => {
	act(() => { renderer = create(<Probe client={client} />); });
};
const close = () => { act(() => renderer?.unmount()); renderer = undefined; };

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	forgetCloudAccountCaches();
});
afterEach(() => {
	close(); vi.unstubAllGlobals(); vi.useRealTimers();
	storage.getItem = async () => null;
	storage.setItem = async () => undefined;
	storage.removeItem = async () => undefined;
});

// Seen on the desktop: a long Cloud chat showed nothing for seconds while its
// whole history was read from the start, though each read took milliseconds.
it("opens a long chat on its newest page and the half hour before it, and reads older pages on request", async () => {
	const client = cloud();
	await open(client);
	await settle();
	expect(client.listChatEvents.mock.calls[0]?.[2]).toEqual({ before: CLOUD_CHAT_NEWEST, limit: 150 });
	expect(client.listChatEvents.mock.calls[1]?.[2]).toMatchObject({ before: 301, limit: 500, since: expect.any(String) });
	expect(chat.snapshot).toMatchObject({ oldestSequence: 201, latestSequence: 450, hasMoreBefore: true });

	await act(async () => { await chat.loadOlder(); });
	expect(chat.snapshot).toMatchObject({ oldestSequence: 1, hasMoreBefore: false });
	expect(chat.snapshot?.turns.map((turn) => turn.id)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"]);
});

it("reports a failed older page until a retry reads it", async () => {
	const client = cloud();
	await open(client);
	await settle();
	const serve = client.listChatEvents.getMockImplementation()!;
	client.listChatEvents.mockImplementation(async (org, session, query) => {
		if (query.before === 201) throw new Error("offline");
		return serve(org, session, query);
	});
	await act(async () => { await chat.loadOlder(); });
	expect(chat.olderError).toBe("offline");
	expect(chat.snapshot).toMatchObject({ oldestSequence: 201, hasMoreBefore: true });

	client.listChatEvents.mockImplementation(serve);
	await act(async () => { await chat.loadOlder(); });
	expect(chat.olderError).toBeUndefined();
	expect(chat.snapshot).toMatchObject({ oldestSequence: 1, hasMoreBefore: false });
});

it("drops streamed events below a page that lacks older history", async () => {
	await open(cloud());
	await settle();
	act(() => streams.onEvents?.([event(100), event(451)]));
	expect(chat.snapshot).toMatchObject({ oldestSequence: 201, latestSequence: 451 });
});

it("reopens a chat from what it held and reads only what is newer, until the account changes", async () => {
	await open(cloud());
	await settle();
	close();

	const again = cloud(455);
	await open(again);
	// From the first frame, before any read.
	expect(chat.snapshot).toMatchObject({ oldestSequence: 201, latestSequence: 450 });
	await settle();
	expect(again.listChatEvents.mock.calls[0]?.[2]).toEqual({ after: 450, before: CLOUD_CHAT_NEWEST, limit: 500 });
	expect(chat.snapshot?.latestSequence).toBe(455);
	close();

	forgetCloudAccountCaches();
	await open(cloud());
	expect(chat.snapshot).toBeNull();
});

describe("a newest page of only pull request updates", () => {
	// A paused session's newest events can all be scm.updated: every push to the
	// repository refreshed its open pull request while nobody talked to it.
	const update = (sequence: number): CloudClientEvent => ({
		sessionId: "s1", sequence, type: "scm.updated", createdAt: new Date(Date.UTC(2026, 10, 9, 10, sequence)).toISOString(),
		payload: { pullRequestId: "pr-1", number: 7, repository: "octo/widgets" },
	});
	const chatThen = (chatThrough: number, total: number) => Array.from({ length: total }, (_, index) => {
		const sequence = index + 1;
		return sequence > chatThrough ? update(sequence) : { ...event(sequence), createdAt: new Date(Date.UTC(2026, 10, 9, 10, sequence)).toISOString() };
	});
	/** The control plane's read back: the newest limit before `before`, cut at since. */
	function serving(events: CloudClientEvent[]) {
		const client = cloud();
		client.listChatEvents.mockImplementation(async (_org, _session, query) => {
			let held = events.filter((item) => item.sequence > (query.after ?? 0) && item.sequence < (query.before ?? Number.MAX_SAFE_INTEGER)).slice(-(query.limit ?? 500));
			if (query.since) held = held.filter((item) => item.createdAt >= query.since!);
			const first = held[0]?.sequence ?? query.before ?? 0;
			return page(held, { hasOlder: events.some((item) => item.sequence < first && item.sequence > (query.after ?? 0)), nextBefore: first });
		});
		return client;
	}
	const readBacks = (client: ReturnType<typeof cloud>) => client.listChatEvents.mock.calls.filter(([, , query]) => query.limit === 200);
	const settleLong = () => act(async () => { for (let tick = 0; tick < 60; tick++) await new Promise((resolve) => setTimeout(resolve, 0)); });

	it("reads back to the conversation, loading until it does", async () => {
		const client = serving(chatThen(100, 1000));
		await open(client);
		const frames: (ConversationSnapshot | null)[] = [];
		for (let round = 0; round < 10 && !chat.snapshot; round++) {
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
			frames.push(chat.snapshot);
		}
		await settleLong();
		// No frame showed the chat without its conversation.
		expect(frames.every((frame) => frame === null || frame.turns.length > 0)).toBe(true);
		expect(chat.snapshot?.turns.length).toBeGreaterThan(0);
		expect(readBacks(client).length).toBeGreaterThan(0);
		expect(readBacks(client).length).toBeLessThanOrEqual(CLOUD_CHAT_READ_BACK_PAGES);
	});

	it("stops at the bound and offers the earlier messages", async () => {
		const client = serving(chatThen(0, 3000));
		await open(client);
		await settleLong();
		expect(readBacks(client)).toHaveLength(CLOUD_CHAT_READ_BACK_PAGES);
		expect(chat.snapshot).toMatchObject({ hasMoreBefore: true, turns: [] });
		await act(async () => { await chat.loadOlder(); });
		expect(readBacks(client)).toHaveLength(CLOUD_CHAT_READ_BACK_PAGES + 1);
	});

	it("does not read back a newest page that holds the conversation", async () => {
		const client = cloud();
		await open(client);
		await settle();
		expect(readBacks(client)).toHaveLength(0);
	});

	/** Each session's events, read back as the control plane does (see serving). */
	function serveSessions(client: ReturnType<typeof cloud>, bySession: Record<string, CloudClientEvent[]>, hold?: (query: Query) => Promise<void> | undefined) {
		client.listChatEvents.mockImplementation(async (_org, sessionId, query) => {
			await hold?.(query);
			const events = bySession[sessionId] ?? [];
			let held = events.filter((item) => item.sequence > (query.after ?? 0) && item.sequence < (query.before ?? Number.MAX_SAFE_INTEGER)).slice(-(query.limit ?? 500));
			if (query.since) held = held.filter((item) => item.createdAt >= query.since!);
			const first = held[0]?.sequence ?? query.before ?? 0;
			return page(held, { hasOlder: events.some((item) => item.sequence < first && item.sequence > (query.after ?? 0)), nextBefore: first });
		});
	}
	const waitPoll = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_300)); });
	const messageCount = () => chat.snapshot?.items.filter((item) => item.kind === "message").length ?? 0;

	it("reads back a session opened in the same view after one that read back to its bound", async () => {
		// The view moves from a session of only updates (its read back ended at the
		// bound) to one not read yet: its first render still holds the last list.
		const client = cloud();
		serveSessions(client, { s1: chatThen(0, 3000), s2: chatThen(100, 1000) });
		function Switching({ sessionId }: { sessionId: string }) {
			chat = useCloudConversation({ client, orgId: "org", sessionId, initial: SESSION, active: true });
			return null;
		}
		act(() => { renderer = create(<Switching sessionId="s1" />); });
		await settleLong();
		expect(client.listChatEvents.mock.calls.filter(([, session, query]) => session === "s1" && query.limit === 200)).toHaveLength(CLOUD_CHAT_READ_BACK_PAGES);
		act(() => { renderer!.update(<Switching sessionId="s2" />); });
		await settleLong();
		expect(client.listChatEvents.mock.calls.filter(([, session, query]) => session === "s2" && query.limit === 200).length).toBeGreaterThan(0);
		expect(messageCount()).toBeGreaterThan(0);
	});

	it("reads back past comments and an edit whose message is older, which show none of the conversation", async () => {
		const events = chatThen(100, 1000);
		events[989] = { ...update(990), type: "chat.aside_reply", payload: { asideId: "aside-1", text: "looks good" } };
		events[994] = { ...update(995), type: "chat.user_message_edited", payload: { turnId: "t1", text: "edited" } };
		const client = cloud();
		serveSessions(client, { s1: events });
		await open(client);
		await settleLong();
		expect(readBacks(client).length).toBeGreaterThan(0);
		expect(messageCount()).toBeGreaterThan(0);
	});

	it("reads back again when the open chat's list starts over on a newest page of only updates", async () => {
		const client = cloud();
		serveSessions(client, { s1: chatThen(100, 400) });
		await open(client);
		await settleLong();
		expect(messageCount()).toBeGreaterThan(0);
		// More than a page of pull request updates arrive while the chat is open:
		// the next poll starts the list over at a newest page that shows none of it.
		serveSessions(client, { s1: chatThen(100, 1200) });
		await waitPoll();
		await settleLong();
		expect(chat.snapshot?.latestSequence).toBe(1200);
		expect(messageCount()).toBeGreaterThan(0);
	});

	it("still reads the half hour when the list starts over while an older page is being read", async () => {
		const client = cloud();
		let release: (() => void) | undefined;
		const holding = (query: Query) => query.limit === 200 && !release ? new Promise<void>((resolve) => { release = resolve; }) : undefined;
		serveSessions(client, { s1: chatThen(450, 450) }, holding);
		await open(client);
		await settle();
		// The reader asks for an older page, which is slow to come back.
		act(() => { void chat.loadOlder(); });
		await settle();
		expect(release).toBeDefined();
		// Meanwhile more than a page arrives: the next poll starts the list over.
		serveSessions(client, { s1: chatThen(450, 1500) }, holding);
		await waitPoll();
		const startedOver = client.listChatEvents.mock.calls.length;
		act(() => release!());
		await settleLong();
		// The half hour before the new newest page was read once the slow page landed.
		expect(client.listChatEvents.mock.calls.slice(startedOver).some(([, , query]) => query.since !== undefined)).toBe(true);
	});
});

// A turn takes its model and effort from the session row, so a late answer for
// the session the view just left must not replace the one it shows now.
it("cancels the worker model download on blur and loads fresh choices on return", async () => {
	let pending: AbortSignal | null | undefined;
	let finish!: () => void;
	const worker = createCloudClient({
		baseUrl: "https://api.example.test",
		getToken: async () => "access",
		newKey: () => "key",
		fetch: async (_, init) => {
			if (pending) return Response.json({ models: [{ id: "opus", displayName: "Opus", default: true }] });
			pending = init?.signal;
			await new Promise<void>((resolve) => { finish = resolve; });
			return Response.json({ models: [] });
		},
	});
	const client = Object.assign(cloud(), {
		getSession: async () => ({ session: { ...SESSION, harness: "claude-code" } }),
		listChatModels: worker.listChatModels,
	});
	await act(async () => { renderer = create(<Probe client={client} />); });
	await settle();
	expect(pending?.aborted).toBe(false);
	await act(async () => { renderer?.update(<Probe client={client} active={false} />); });
	const cancelled = pending?.aborted;
	await act(async () => { finish(); });
	expect(cancelled).toBe(true);
	await act(async () => { renderer?.update(<Probe client={client} />); });
	await settle();
	expect(chat.models.map((item) => item.id)).toEqual(["opus"]);
});

it("drops a session read that answers after the view moved to another session", async () => {
	const client = cloud();
	const S2 = { ...SESSION, id: "s2", displayName: "Next task" } as CloudSession;
	let answerS1: (value: { session: CloudSession }) => void = () => {};
	(client.getSession as ReturnType<typeof vi.fn>).mockImplementation((_org: string, id: string) => id === "s1"
		? new Promise((resolve) => { answerS1 = resolve; })
		: Promise.resolve({ session: S2 }));
	function Switching({ sessionId, initial }: { sessionId: string; initial: CloudSession }) {
		chat = useCloudConversation({ client, orgId: "org", sessionId, initial, active: true });
		return null;
	}
	act(() => { renderer = create(<Switching sessionId="s1" initial={SESSION} />); });
	await settle();
	act(() => { renderer!.update(<Switching sessionId="s2" initial={S2} />); });
	await settle();
	await act(async () => { answerS1({ session: SESSION }); });
	await settle();
	expect(chat.session?.id).toBe("s2");
});

// Seen on the phone: a Cloud chat sat on "Starting agent" far longer than the
// same session opened on the desktop, which resumes every session it opens.
// A resume makes the control plane reconcile the sandbox now, not after its
// retry backoff, so the phone asks too, and reads the row as soon as the
// worker's connect arrives in the chat's events.
describe("opening a session whose agent is not connected", () => {
	const STARTING = { ...SESSION, runtimeConnected: false, desiredState: "running", observedState: "failed" } as CloudSession;
	const PAUSED = { ...SESSION, runtimeConnected: false, desiredState: "paused", observedState: "stopped" } as CloudSession;
	function withSession(row: CloudSession) {
		const client = cloud();
		(client.getSession as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ session: row }));
		const resumeSession = vi.fn(async () => ({ session: { id: "s1" } }));
		Object.assign(client, { resumeSession });
		return { client, resumeSession };
	}
	function Opened({ client, initial }: { client: CloudClient; initial: CloudSession }) {
		chat = useCloudConversation({ client, orgId: "org", sessionId: "s1", initial, active: true });
		return null;
	}

	it("nudges a session still starting, once, without the waking notice", async () => {
		const { client, resumeSession } = withSession(STARTING);
		act(() => { renderer = create(<Opened client={client} initial={STARTING} />); });
		await settle();
		expect(resumeSession).toHaveBeenCalledTimes(1);
		expect(chat.wake.phase).toBe("idle");
		await act(async () => { await chat.refresh(); });
		await settle();
		expect(resumeSession).toHaveBeenCalledTimes(1);
	});

	it("keeps quiet when the nudge is refused, and reads the row again", async () => {
		const { client, resumeSession } = withSession(STARTING);
		resumeSession.mockRejectedValueOnce(new Error("startup_retry_required"));
		act(() => { renderer = create(<Opened client={client} initial={STARTING} />); });
		await settle();
		expect(chat.wake.phase).toBe("idle");
		expect(chat.error).toBeNull();
		expect((client.getSession as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2);
	});

	it("wakes a paused session once, not again as it starts", async () => {
		const { client, resumeSession } = withSession(PAUSED);
		act(() => { renderer = create(<Opened client={client} initial={PAUSED} />); });
		await settle();
		(client.getSession as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ session: STARTING }));
		await act(async () => { await chat.refresh(); });
		await settle();
		expect(resumeSession).toHaveBeenCalledTimes(1);
	});

	// The wake's refusal came back after the session had connected (a plan
	// chosen on the desktop resumed it): it must not shut the composer.
	it("drops a wake refusal that arrives after the session connected", async () => {
		const { client, resumeSession } = withSession(PAUSED);
		let refuse = () => {};
		resumeSession.mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new CloudError("Your free hour is used.", { status: 402, code: "FREE_CLOUD_USED" })); }));
		act(() => { renderer = create(<Opened client={client} initial={PAUSED} />); });
		await settle();
		expect(chat.wake.phase).toBe("waking");
		(client.getSession as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ session: SESSION }));
		await act(async () => { await chat.refresh(); });
		await settle();
		await act(async () => { refuse(); });
		await settle();
		expect(chat.wake.phase).toBe("idle");
	});

	// A plan chosen on the desktop: the refused wake is asked once more. A plan
	// read that is behind and refused again is not retried in a loop.
	it("asks a wake the used free hour refused once more when a plan arrives", async () => {
		const { client, resumeSession } = withSession(PAUSED);
		resumeSession.mockImplementation(async () => { throw new CloudError("Your free hour is used.", { status: 402, code: "FREE_CLOUD_USED" }); });
		function Planned({ entitled }: { entitled: boolean }) {
			chat = useCloudConversation({ client, orgId: "org", sessionId: "s1", initial: PAUSED, active: true, entitled });
			return null;
		}
		act(() => { renderer = create(<Planned entitled={false} />); });
		await settle();
		expect(chat.wake).toMatchObject({ phase: "refused", code: "FREE_CLOUD_USED" });
		act(() => { renderer?.update(<Planned entitled />); });
		await settle();
		await settle();
		expect(resumeSession).toHaveBeenCalledTimes(2);
		expect(chat.wake).toMatchObject({ phase: "refused", code: "FREE_CLOUD_USED" });
	});

	it("leaves a connected session alone", async () => {
		const { client, resumeSession } = withSession(SESSION);
		act(() => { renderer = create(<Opened client={client} initial={SESSION} />); });
		await settle();
		expect(resumeSession).not.toHaveBeenCalled();
	});

	it("reads the row as soon as the worker's connect is streamed", async () => {
		const { client } = withSession(STARTING);
		act(() => { renderer = create(<Opened client={client} initial={STARTING} />); });
		await settle();
		const reads = (client.getSession as ReturnType<typeof vi.fn>).mock.calls.length;
		const connect = { sessionId: "s1", sequence: 451, createdAt: "2026-11-09T12:00:00Z", type: "worker.connected", payload: {} };
		await act(async () => { streams.onEvents?.([connect]); });
		await settle();
		expect((client.getSession as ReturnType<typeof vi.fn>).mock.calls.length).toBe(reads + 1);
	});

	it("reads the row when the first streamed event of an empty chat is the worker's connect", async () => {
		const { client } = withSession(STARTING);
		(client as unknown as { listChatEvents: ReturnType<typeof vi.fn> }).listChatEvents.mockImplementation(async () => page([], { hasOlder: false }));
		act(() => { renderer = create(<Opened client={client} initial={STARTING} />); });
		await settle();
		const reads = (client.getSession as ReturnType<typeof vi.fn>).mock.calls.length;
		const connect = { sessionId: "s1", sequence: 1, createdAt: "2026-11-09T12:00:00Z", type: "worker.connected", payload: {} };
		await act(async () => { streams.onEvents?.([connect]); });
		await settle();
		expect((client.getSession as ReturnType<typeof vi.fn>).mock.calls.length).toBe(reads + 1);
	});

	it("keeps the newest row when an older read answers last", async () => {
		const { client } = withSession(STARTING);
		act(() => { renderer = create(<Opened client={client} initial={STARTING} />); });
		await settle();
		let answerOld: (value: { session: CloudSession }) => void = () => {};
		const getSession = client.getSession as ReturnType<typeof vi.fn>;
		getSession.mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }));
		getSession.mockImplementationOnce(async () => ({ session: SESSION }));
		const older = chat.refresh();
		await act(async () => { await chat.refresh(); });
		expect(chat.session?.runtimeConnected).toBe(true);
		await act(async () => { answerOld({ session: STARTING }); await older; });
		expect(chat.session?.runtimeConnected).toBe(true);
	});

	it("applies a read that answers while a later one is still out", async () => {
		const { client } = withSession(STARTING);
		act(() => { renderer = create(<Opened client={client} initial={STARTING} />); });
		await settle();
		let answerFirst: (value: { session: CloudSession }) => void = () => {};
		const getSession = client.getSession as ReturnType<typeof vi.fn>;
		getSession.mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }));
		getSession.mockImplementationOnce(() => new Promise(() => {}));
		void chat.refresh();
		void chat.refresh();
		await act(async () => { answerFirst({ session: SESSION }); });
		await settle();
		expect(chat.session?.runtimeConnected).toBe(true);
	});

	it("keeps the new session's first read when the last session's wake settles late", async () => {
		const { client, resumeSession } = withSession(STARTING);
		let settleWake: () => void = () => {};
		resumeSession.mockImplementationOnce(() => new Promise((resolve) => { settleWake = () => resolve({ session: { id: "s1" } }); }));
		function Switching({ id, initial }: { id: string; initial: CloudSession }) {
			chat = useCloudConversation({ client, orgId: "org", sessionId: id, initial, active: true });
			return null;
		}
		act(() => { renderer = create(<Switching id="s1" initial={STARTING} />); });
		await settle();
		const getSession = client.getSession as ReturnType<typeof vi.fn>;
		const OTHER = { ...SESSION, id: "s2" } as CloudSession;
		let answerOther: (value: { session: CloudSession }) => void = () => {};
		getSession.mockImplementation((_org: string, id: string) => id === "s2" ? new Promise((resolve) => { answerOther = resolve; }) : Promise.resolve({ session: STARTING }));
		act(() => { renderer!.update(<Switching id="s2" initial={{ ...STARTING, id: "s2" }} />); });
		await settle();
		await act(async () => { settleWake(); });
		await settle();
		await act(async () => { answerOther({ session: OTHER }); });
		await settle();
		expect(chat.session?.id).toBe("s2");
		expect(chat.session?.runtimeConnected).toBe(true);
	});
});

describe("a shared session's owner-set settings", () => {
	const live = (extra: Record<string, unknown>) => ({
		type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "u", chatSettings: {}, canConfigure: false, ...extra,
	});
	const withSettings = () => Object.assign(cloud(), { setSessionChatSettings: vi.fn(async (_org: string, _session: string, _settings: { model?: string }) => ({})) });

	it("never shares an older model when its local save finishes after a newer pick", async () => {
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "original" } })));
		const first = Promise.withResolvers<void>();
		storage.setItem = async (_, value) => { if (JSON.parse(value).model === "early") await first.promise; };
		let saving!: Promise<void>;
		act(() => { saving = chat.chooseSettings({ model: "early" }); });
		await act(async () => { await chat.chooseSettings({ model: "latest" }); });
		await act(async () => { first.resolve(); await saving; });
		expect(chat.settings.model).toBe("latest");
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "latest" });
	});

	it("hides another session's model immediately while the same harness reads its settings", async () => {
		const client = cloud();
		const read = Promise.withResolvers<string | null>();
		storage.getItem = async (key) => key.endsWith("s2.cursor") ? read.promise : null;
		const seen: (string | undefined)[] = [];
		function Session({ id }: { id: string }) {
			chat = useCloudConversation({ client, orgId: "org", sessionId: id, initial: SESSION, active: true });
			seen.push(chat.settings.model);
			return null;
		}
		await act(async () => { renderer = create(<Session id="s1" />); });
		await act(async () => chat.chooseSettings({ model: "first" }));
		const stalePick = chat.chooseSettings;
		seen.length = 0;
		await act(async () => renderer!.update(<Session id="s2" />));
		await act(async () => stalePick({ model: "late" }));
		expect(seen.every((model) => !model)).toBe(true);
		await act(async () => read.resolve(JSON.stringify({ model: "second" })));
		expect(chat.settings.model).toBe("second");
	});

	it("waits for the owner's in-flight model share before Resume and rejects a superseded pick", async () => {
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "original" } })));
		const first = Promise.withResolvers<object>();
		client.setSessionChatSettings.mockReturnValueOnce(first.promise);
		await act(async () => chat.chooseSettings({ model: "next" }));
		const saving = chat.shareModelForResume().catch((error: Error) => error);
		expect(client.setSessionChatSettings).toHaveBeenCalledExactlyOnceWith("org", "s1", { model: "next" });
		await act(async () => chat.chooseSettings({ model: "last" }));
		await act(async () => first.resolve({}));
		expect(await saving).toBeInstanceOf(Error);
		await chat.shareModelForResume();
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "last" });
	});

	it("holds Resume for a local model until live permissions distinguish owner from guest", async () => {
		const client = withSettings();
		await open(client);
		await settle();
		await act(async () => chat.chooseSettings({ model: "next" }));
		await expect(chat.shareModelForResume()).rejects.toThrow(/permission/i);
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "original" } })));
		await chat.shareModelForResume();
		expect(client.setSessionChatSettings).toHaveBeenCalledExactlyOnceWith("org", "s1", { model: "next" });
		act(() => streams.onLive?.(undefined));
		await expect(chat.shareModelForResume()).rejects.toThrow(/permission/i);
		act(() => streams.onLive?.(live({ chatSettings: { model: "owner" } })));
		await chat.shareModelForResume();
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(1);
	});

	it.each(["saved", "failed"])("applies the newest model last before Resume when the older write is %s", async (outcome) => {
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "original" } })));
		const first = Promise.withResolvers<object>();
		const latest = Promise.withResolvers<object>();
		const applied: string[] = [];
		client.setSessionChatSettings
			.mockImplementationOnce(async () => { await first.promise; applied.push("early"); return {}; })
			.mockImplementationOnce(async () => { await latest.promise; applied.push("latest"); return {}; });
		await act(async () => chat.chooseSettings({ model: "early" }));
		await act(async () => chat.chooseSettings({ model: "latest" }));
		const resumed = chat.shareModelForResume().then(() => applied.at(-1));
		await act(async () => latest.resolve({}));
		expect(applied).toEqual([]);
		await act(async () => {
			if (outcome === "failed") first.reject(new Error("offline"));
			else first.resolve({});
		});
		expect(await resumed).toBe("latest");
		expect(applied).toEqual(outcome === "failed" ? ["latest"] : ["early", "latest"]);
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(2);
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "latest" });
	});

	it("drops an owner's queued model and holds Resume when the stream reconnects as a guest", async () => {
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "original" } })));
		const first = Promise.withResolvers<object>();
		client.setSessionChatSettings.mockReturnValueOnce(first.promise);
		await act(async () => chat.chooseSettings({ model: "early" }));
		await act(async () => chat.chooseSettings({ model: "queued" }));
		const resumed = chat.shareModelForResume().catch((error: Error) => error);
		act(() => streams.onLive?.(undefined));
		act(() => streams.onLive?.(live({ chatSettings: { model: "owner" } })));
		await act(async () => first.resolve({}));
		expect(await resumed).toBeInstanceOf(Error);
		expect(client.setSessionChatSettings).toHaveBeenCalledExactlyOnceWith("org", "s1", { model: "early" });
		expect(chat.settings.model).toBe("owner");
	});

	it("shows a guest the owner's settings, read-only", async () => {
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ chatSettings: { model: "opus", reasoningEffort: "high", mode: "read-only" } })));
		expect(chat.settingsLocked).toBe(true);
		expect(chat.settings).toEqual({ model: "opus", reasoningEffort: "high", plan: true });
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		await chat.shareModelForResume();
		expect(chat.settings.model).toBe("opus");
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		// The stream dropping hands the composer back to the phone's own settings.
		act(() => streams.onLive?.(undefined));
		expect(chat.settingsLocked).toBe(false);
	});

	it.each([
		["a member", "bob", false, true],
		["its creator", "alice", false, false],
		["an organization owner or admin", "bob", true, false],
	])("lets only those who manage the session set it before its live state arrives: %s", async (_, viewerUserId, managesOrg, locked) => {
		const session = { ...SESSION, createdByUserId: "alice", currentModel: "opus" } as CloudSession;
		const client = Object.assign(withSettings(), { getSession: vi.fn(async () => ({ session })) });
		storage.getItem = async () => JSON.stringify({ model: "own-pick" });
		function Reader() {
			chat = useCloudConversation({ client, orgId: "org", sessionId: "s1", initial: session, active: true, viewerUserId, managesOrg });
			return null;
		}
		act(() => { renderer = create(<Reader />); });
		await settle();
		expect(chat.settingsLocked).toBe(locked);
		expect(chat.settings.model).toBe(locked ? undefined : "own-pick");
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		expect(chat.settings.model).toBe(locked ? undefined : "sonnet");
	});

	// A session's effort may be "default", which a message can't carry: the server refused the turn.
	it("sends no \"default\" effort from the owner's settings", async () => {
		const sendMessage = vi.fn(async (_org: string, _session: string, _input: object) => ({}));
		const client = Object.assign(withSettings(), { sendMessage });
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ chatSettings: { model: "opus", reasoningEffort: "default" } })));
		expect(chat.settings).toEqual({ model: "opus" });
		await act(async () => { await chat.send("hi"); });
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(sendMessage.mock.calls[0]?.[2]).not.toHaveProperty("reasoningEffort", "default");
	});

	it.each([
		{ name: "live pick on an older server", current: {}, liveModel: "available" },
		{ name: "explicit account default", current: { currentModel: "" }, liveModel: "locked" },
	])("checks the $name before the unavailable launch model on Resume", async ({ current, liveModel }) => {
		storage.getItem = async (key) => key.endsWith(".agy") ? JSON.stringify({ model: "locked" }) : null;
		const models = [{ id: "available", displayName: "Available", default: true }];
		const client = Object.assign(withSettings(), {
			getSession: async () => ({ session: { ...SESSION, harness: "agy", model: "locked", ...current,
				agentUsageLimit: { turnId: "t9", heldAt: "first", autoResume: false } } }),
			listChatModels: async () => ({ models, accountListed: true }),
			listAgentModels: async () => ({ models, unavailableModels: [{ id: "locked", displayName: "Locked", default: false, description: "Unavailable" }] }),
		});
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: liveModel } })));
		expect(chat.models.find((item) => item.id === "locked")?.unavailableReason).toBeTruthy();
		expect(chat.useSessionSettings).toBe(true);
		await chat.shareModelForResume();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("shows the account default and keeps locked models before and after the AGY worker answers", async () => {
		const reason = "Needs Google AI Pro or Ultra";
		const model = "gemini-4-neon-high";
		const models = [
			{ id: "gemini-4-hydrogen-high", displayName: "Gemini 4 Hydrogen (High)", default: true },
			{ id: "gemini-4-hydrogen-low", displayName: "Gemini 4 Hydrogen (Low)", default: false },
		];
		const unavailableModels = [model, "gemini-4-neon-low"].map((id) => ({ id, displayName: "Gemini 4 Neon", default: false, description: reason }));
		let answerWorker!: () => void;
		const worker = new Promise<void>((resolve) => { answerWorker = resolve; });
		storage.getItem = async (key) => key.endsWith(".agy") ? JSON.stringify({ model }) : null;
		const client = Object.assign(withSettings(), {
			getSession: async () => ({ session: { ...SESSION, harness: "agy", currentModel: model, agentUsageLimit: { turnId: "t9", heldAt: "now", autoResume: false } } }),
			listChatModels: async () => { await worker; return { models, model, accountListed: true }; },
			listAgentModels: vi.fn(async () => ({ models, unavailableModels }))
				.mockResolvedValueOnce({ models, unavailableModels: unavailableModels.slice(0, 1) }),
			sendMessage: vi.fn(async () => ({})),
			setSessionChatSettings: vi.fn(async () => ({})),
		});
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: models[0].id } })));
		expect(chat.settings.model).toBe(model);
		expect(chat.useSessionSettings).toBe(true);
		const rows = () => turnSettingsRows(chat.snapshot!, chat.models, []);
		for (const stage of ["waking", "ready"]) {
			if (stage === "ready") {
				await act(async () => { answerWorker(); });
				await settle();
			}
			const controls = rows();
			const button = controls.find((row) => row.id === "model");
			const effort = controls.find((row) => row.id === "variant-effort");
			expect(button?.value, stage).toBe("Gemini 4 Hydrogen");
			expect(button?.choices, stage).toContainEqual(expect.objectContaining({ label: "Gemini 4 Neon", unavailableReason: reason, selected: false }));
			expect(effort?.value, stage).toBe("High");
			expect(effort?.choices.map((choice) => choice.value).sort(), stage).toEqual(models.map((item) => item.id));
			expect(chat.session?.currentModel).toBe(model);
			await expect(chat.shareModelForResume()).rejects.toThrow(/choose another model/i);
			expect(client.setSessionChatSettings).not.toHaveBeenCalled();
			await act(async () => { await chat.send(stage); });
			expect(client.sendMessage).toHaveBeenCalledWith("org", "s1", { text: stage });
		}
		await act(async () => { await chat.chooseSettings({ model }); });
		await act(async () => { await chat.chooseSettings({ ...chat.snapshot!.settings, approvalMode: "auto" }); });
		expect(chat.settings).toMatchObject({ model, approvalMode: "auto" });
		expect(rows().find((row) => row.id === "model")?.value).toBe("Gemini 4 Hydrogen");
		await expect(chat.chooseSettings({ model: "gemini-4-neon-low" })).rejects.toThrow(reason);
		let wheel!: ReturnType<typeof useChatModelWheel>;
		function Picker() {
			wheel = useChatModelWheel({ snapshot: chat.snapshot!, models: chat.models, options: [], onSettings: chat.chooseSettings, onOption: async () => [] });
			return null;
		}
		let picker!: ReactTestRenderer;
		act(() => { picker = create(<Picker />); });
		try {
			expect(wheel.chosenModel).toBe(models[0].id);
			await act(async () => wheel.choose("agy", models[0].id));
			expect(chat.settings.model).toBe(models[0].id);
			expect(chat.resumeModel).toBe(models[0].displayName);
			expect(chat.useSessionSettings).toBe(false);
			await act(async () => chat.shareModelForResume());
			expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", expect.objectContaining({ model: models[0].id }));
		} finally {
			act(() => picker.unmount());
		}
		await act(async () => { await chat.chooseSettings({ model: models[1].id }); });
		expect(rows().find((row) => row.id === "variant-effort")?.value).toBe("Low");
		await chat.shareModelForResume();
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", expect.objectContaining({ model: models[1].id }));
	});

	it("names no AGY model from the release list's default until the account's list answers", async () => {
		const names: Record<string, string> = {
			"gemini-4-neon-high": "Gemini 4 Neon (High)",
			"gemini-4-neon-low": "Gemini 4 Neon (Low)",
			"gemini-4-hydrogen-high": "Gemini 4 Hydrogen (High)",
			"gemini-4-hydrogen-low": "Gemini 4 Hydrogen (Low)",
		};
		const listed = (defaultId: string) => Object.entries(names).map(([id, displayName]) => ({ id, displayName, default: id === defaultId }));
		let answerWorker!: () => void;
		const worker = new Promise<void>((resolve) => { answerWorker = resolve; });
		const client = Object.assign(cloud(), {
			getSession: async () => ({ session: { ...SESSION, harness: "agy", currentModel: "" } }),
			listChatModels: async () => { await worker; return { models: listed("gemini-4-neon-high"), accountListed: true }; },
			listAgentModels: vi.fn(async () => ({ models: listed("gemini-4-hydrogen-high"), source: "release" })),
		});
		await open(client);
		await settle();
		const model = () => turnSettingsRows(chat.snapshot!, chat.models, []).find((row) => row.id === "model")?.value;
		expect(model()).toBe(NOT_REPORTED);
		await act(async () => { answerWorker(); });
		await settle();
		expect(model()).toBe("Gemini 4 Neon");
	});

	// The new agent answers a message sent with an agent switch, on the model the
	// switch named: Claude's "opus" went to Codex before.
	it("sends none of the old agent's picks with a message sent after an agent switch", async () => {
		const sendMessage = vi.fn(async (_org: string, _session: string, _input: object) => ({}));
		const client = Object.assign(withSettings(), { sendMessage });
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ chatSettings: { model: "opus", reasoningEffort: "high", mode: "read-only" } })));
		expect(chat.settings).toEqual({ model: "opus", reasoningEffort: "high", plan: true });
		await act(async () => { await chat.send("hi", [], { afterSwitch: true }); });
		expect(sendMessage.mock.calls[0]?.[2]).toEqual({ text: "hi" });
		await act(async () => { await chat.send("again"); });
		expect(sendMessage.mock.calls[1]?.[2]).toMatchObject({ model: "opus", reasoningEffort: "high", mode: "read-only" });
	});

	// The saved choice was the session's, so after a switch to Codex the next
	// plain message carried Claude's "opus" and effort again. (OpenCode stands in
	// for the new agent: it lists no catalog this test would have to answer.)
	it("keeps each agent's own choice, so a switched session drops the old agent's", async () => {
		const saved = new Map<string, string>([
			["ao.cloud.turnSettings.org.s1", JSON.stringify({ model: "opus", reasoningEffort: "high" })],
			["ao.cloud.turnSettings.org.s1.opencode", JSON.stringify({ model: "zen" })],
		]);
		storage.getItem = async (key) => saved.get(key) ?? null;
		storage.setItem = async (key, value) => { saved.set(key, value); };
		storage.removeItem = async (key) => { saved.delete(key); };
		const client = cloud();
		await open(client);
		await settle();
		// A choice from before choices were the agent's goes to the agent running now.
		expect(chat.settings).toEqual({ model: "opus", reasoningEffort: "high" });
		expect(saved.has("ao.cloud.turnSettings.org.s1")).toBe(false);
		expect(JSON.parse(saved.get("ao.cloud.turnSettings.org.s1.cursor") ?? "{}")).toEqual({ model: "opus", reasoningEffort: "high" });
		vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, harness: "opencode" } } as never);
		await act(async () => { await chat.refresh(); });
		await settle();
		expect(chat.settings).toEqual({ model: "zen" });
		await act(async () => { await chat.chooseSettings({ model: "zen-mini" }); });
		expect(JSON.parse(saved.get("ao.cloud.turnSettings.org.s1.opencode") ?? "{}")).toEqual({ model: "zen-mini" });
		expect(JSON.parse(saved.get("ao.cloud.turnSettings.org.s1.cursor") ?? "{}")).toEqual({ model: "opus", reasoningEffort: "high" });
	});

	// A move whose removal failed left the older choice behind for the next agent to import too.
	it("never hands an older choice another agent already took to the agent switched to", async () => {
		const saved = new Map<string, string>([
			["ao.cloud.turnSettings.org.s1", JSON.stringify({ model: "opus" })],
			["ao.cloud.turnSettings.org.s1.claimedBy", "claude-code"],
			["ao.cloud.turnSettings.org.s1.claude-code", JSON.stringify({ model: "opus" })],
		]);
		storage.getItem = async (key) => saved.get(key) ?? null;
		storage.setItem = async (key, value) => { saved.set(key, value); };
		storage.removeItem = async (key) => { saved.delete(key); };
		await open(cloud());
		await settle();
		expect(chat.settings).toEqual({});
		expect(saved.has("ao.cloud.turnSettings.org.s1")).toBe(false);
		expect(saved.has("ao.cloud.turnSettings.org.s1.cursor")).toBe(false);
	});

	// A move whose copy failed after its claim left the older choice as its only copy, and the next agent deleted it.
	it("keeps an older choice another agent claimed but never copied", async () => {
		const saved = new Map<string, string>([
			["ao.cloud.turnSettings.org.s1", JSON.stringify({ model: "opus" })],
			["ao.cloud.turnSettings.org.s1.claimedBy", "claude-code"],
			["ao.cloud.turnSettings.org.s1.cursor", JSON.stringify({ model: "composer" })],
		]);
		storage.getItem = async (key) => saved.get(key) ?? null;
		storage.setItem = async (key, value) => { saved.set(key, value); };
		storage.removeItem = async (key) => { saved.delete(key); };
		await open(cloud());
		await settle();
		expect(chat.settings).toEqual({ model: "composer" });
		expect(JSON.parse(saved.get("ao.cloud.turnSettings.org.s1") ?? "{}")).toEqual({ model: "opus" });
	});

	it("keeps an older choice another agent claimed but never copied, for an agent with no choice of its own", async () => {
		const saved = new Map<string, string>([
			["ao.cloud.turnSettings.org.s1", JSON.stringify({ model: "opus" })],
			["ao.cloud.turnSettings.org.s1.claimedBy", "claude-code"],
		]);
		storage.getItem = async (key) => saved.get(key) ?? null;
		storage.setItem = async (key, value) => { saved.set(key, value); };
		storage.removeItem = async (key) => { saved.delete(key); };
		await open(cloud());
		await settle();
		expect(chat.settings).toEqual({});
		expect(saved.has("ao.cloud.turnSettings.org.s1.cursor")).toBe(false);
		expect(JSON.parse(saved.get("ao.cloud.turnSettings.org.s1") ?? "{}")).toEqual({ model: "opus" });
	});

	// A choice made while the older one was read, whose save failed, let the move delete the older one too.
	it("keeps an older choice when a newer one made while it was read failed to save", async () => {
		const saved = new Map<string, string>([["ao.cloud.turnSettings.org.s1", JSON.stringify({ model: "opus" })]]);
		let answerLegacy: () => void = () => {};
		storage.getItem = async (key) => {
			if (key === "ao.cloud.turnSettings.org.s1" && !saved.has("ao.cloud.turnSettings.org.s1.claimedBy")) await new Promise<void>((resolve) => { answerLegacy = resolve; });
			return saved.get(key) ?? null;
		};
		storage.setItem = async (key, value) => {
			if (key === "ao.cloud.turnSettings.org.s1.cursor") throw new Error("disk full");
			saved.set(key, value);
		};
		storage.removeItem = async (key) => { saved.delete(key); };
		await open(cloud());
		await settle();
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		await act(async () => { answerLegacy(); });
		await settle();
		expect(chat.settings).toEqual({ model: "sonnet" });
		expect(JSON.parse(saved.get("ao.cloud.turnSettings.org.s1") ?? "{}")).toEqual({ model: "opus" });
	});

	// The picker kept Claude's models after a switch (catalogs were the session's,
	// not its agent's), so an Opus pick went out with the new agent's messages.
	it("offers only the running agent's models across a switch", async () => {
		const model = (id: string) => ({ id, displayName: id, default: true });
		const catalogs: Record<string, string[]> = { "claude-code": ["opus"], codex: ["gpt-5.5"], agy: ["gemini-4-neon-high", "gemini-4-neon-low"], cursor: ["auto"] };
		let running = "claude-code";
		const client = Object.assign(cloud(), {
			listChatModels: vi.fn(async () => ({ models: (catalogs[running] ?? []).map(model), accountListed: running === "agy" })),
			listAgentModels: vi.fn(async (_org: string, agent: string) => ({ models: (catalogs[agent] ?? []).map(model), source: "release" })),
		});
		const switchTo = async (harness: string) => {
			running = harness;
			vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, harness, workerEpoch: 1 } } as never);
			await act(async () => { await chat.refresh(); });
			await settle();
		};
		vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, harness: "claude-code", workerEpoch: 1 } } as never);
		await open(client);
		await settle();
		expect(chat.models.map((item) => item.id)).toEqual(["opus"]);
		await switchTo("codex");
		expect(chat.models.map((item) => item.id)).toEqual(["gpt-5.5"]);
		await switchTo("opencode");
		expect(chat.models).toEqual([]);
		await switchTo("cursor");
		expect(chat.models.map((item) => item.id)).toEqual(["auto"]);
		await switchTo("agy");
		expect(chat.models.map((item) => item.id)).toEqual(["gemini-4-neon-high", "gemini-4-neon-low"]);
		expect(client.listChatModels).toHaveBeenCalledTimes(3);
		expect(cachedAgentCatalog("org", "agy")?.models.map((item) => item.id)).toEqual(catalogs.agy);
	});

	// The old agent's move, still before its claim when the session switched, let the new agent's read copy the same choice.
	it("never hands an older choice to two agents whose reads overlap", async () => {
		const saved = new Map<string, string>([["ao.cloud.turnSettings.org.s1", JSON.stringify({ model: "opus" })]]);
		let answerClaim: () => void = () => {};
		let claimReads = 0;
		storage.getItem = async (key) => {
			if (key === "ao.cloud.turnSettings.org.s1.claimedBy" && claimReads++ === 0) await new Promise<void>((resolve) => { answerClaim = resolve; });
			return saved.get(key) ?? null;
		};
		storage.setItem = async (key, value) => { saved.set(key, value); };
		storage.removeItem = async (key) => { saved.delete(key); };
		const client = cloud();
		await open(client);
		await settle();
		vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, harness: "opencode" } } as never);
		await act(async () => { await chat.refresh(); });
		await settle();
		await act(async () => { answerClaim(); });
		await settle();
		expect(chat.settings).toEqual({});
		expect(JSON.parse(saved.get("ao.cloud.turnSettings.org.s1.cursor") ?? "{}")).toEqual({ model: "opus" });
		expect(saved.has("ao.cloud.turnSettings.org.s1.opencode")).toBe(false);
	});

	// Moving the older choice across wrote it over one made while it was being read.
	it("never moves an older choice over one made while it was read", async () => {
		const saved = new Map<string, string>([["ao.cloud.turnSettings.org.s1", JSON.stringify({ model: "opus" })]]);
		let answerLegacy: () => void = () => {};
		storage.getItem = async (key) => {
			if (key === "ao.cloud.turnSettings.org.s1") await new Promise<void>((resolve) => { answerLegacy = resolve; });
			return saved.get(key) ?? null;
		};
		storage.setItem = async (key, value) => { saved.set(key, value); };
		storage.removeItem = async (key) => { saved.delete(key); };
		await open(cloud());
		await settle();
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		await act(async () => { answerLegacy(); });
		await settle();
		expect(chat.settings).toEqual({ model: "sonnet" });
		expect(JSON.parse(saved.get("ao.cloud.turnSettings.org.s1.cursor") ?? "{}")).toEqual({ model: "sonnet" });
		expect(saved.has("ao.cloud.turnSettings.org.s1")).toBe(false);
	});

	// The composer hands every setting it shows back with a pick.
	it("keeps the approval mode the session runs on out of the owner's choices until they pick one", async () => {
		const client = withSettings();
		const base = client.getSession;
		client.getSession = vi.fn(async (...args: Parameters<typeof base>) => {
			const answer = await base(...args);
			return { ...answer, session: { ...answer.session, currentApprovalMode: "bypass-permissions" } };
		}) as typeof base;
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: {} })));
		await settle();
		expect(chat.snapshot!.settings.approvalMode).toBe("bypass-permissions");
		await act(async () => { await chat.chooseSettings({ ...chat.snapshot!.settings, model: "sonnet" }); });
		await settle();
		expect(chat.settings).toMatchObject({ model: "sonnet" });
		expect(chat.settings.approvalMode).toBeUndefined();
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", expect.not.objectContaining({ approvalMode: expect.anything() }));
		await act(async () => { await chat.chooseSettings({ ...chat.snapshot!.settings, approvalMode: "auto" }); });
		await act(async () => { await chat.chooseSettings({ ...chat.snapshot!.settings, approvalMode: "bypass-permissions" }); });
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
	});

	// Live state that arrived before the phone read its stored choice marked the
	// session seeded with nothing, and the restored choice never reached anyone.
	it("seeds the session with the owner's stored choice once it has been read", async () => {
		let answerRead: (value: string | null) => void = () => {};
		storage.getItem = () => new Promise((resolve) => { answerRead = resolve; });
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: {} })));
		await settle();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		await act(async () => { answerRead(JSON.stringify({ model: "sonnet" })); });
		await settle();
		expect(client.setSessionChatSettings).toHaveBeenCalledWith("org", "s1", { model: "sonnet" });
	});

	it("shares a stored Fast mode only where the session's model lists it, and keeps the choice", async () => {
		storage.getItem = async () => JSON.stringify({ model: "sonnet", fastMode: true });
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: {} })));
		await settle();
		expect(client.setSessionChatSettings).toHaveBeenCalledWith("org", "s1", { model: "sonnet" });
		await act(async () => { await chat.chooseSettings({ reasoningEffort: "high" }); });
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "sonnet", reasoningEffort: "high" });
		expect(chat.settings).toMatchObject({ model: "sonnet", fastMode: true });
	});

	it("shares a stored Fast choice once the list says the model has it, once", async () => {
		storage.getItem = async () => JSON.stringify({ model: "sonnet", fastMode: true });
		let answer: (value: unknown) => void = () => {};
		const client = Object.assign(withSettings(), { listAgentModels: vi.fn(() => new Promise((resolve) => { answer = resolve; })) });
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: {} })));
		await settle();
		expect(client.setSessionChatSettings).toHaveBeenCalledWith("org", "s1", { model: "sonnet" });
		await act(async () => { answer({ models: [{ id: "sonnet", displayName: "Sonnet", default: true, supportsFast: true }] }); });
		await settle();
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "sonnet", fastMode: true });
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(2);
	});

	// The read started on open could land after the person chose, putting the
	// old model back on their screen and in the turns they send.
	it("keeps a choice made while the stored settings were still being read", async () => {
		let answerRead: (value: string | null) => void = () => {};
		storage.getItem = () => new Promise((resolve) => { answerRead = resolve; });
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "opus" } })));
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		await act(async () => { answerRead(JSON.stringify({ model: "opus" })); });
		await settle();
		expect(chat.settings.model).toBe("sonnet");
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "sonnet" });
	});

	// A refused write left everyone else on the old settings, with nothing said and no retry.
	it("says when the owner's choice didn't reach the session, and offers it again", async () => {
		vi.useFakeTimers();
		const client = withSettings();
		client.setSessionChatSettings.mockRejectedValueOnce(new Error("Network request failed"));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "opus" } })));
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(chat.settings.model).toBe("sonnet");
		expect(chat.settingsShareError).toBe("Network request failed");
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS); });
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(2);
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "sonnet" });
		expect(chat.settingsShareError).toBeUndefined();
	});

	it("does not restore saved approval and plan mode over a newer shared policy on Resume", async () => {
		storage.getItem = async () => JSON.stringify({ model: "sonnet", approvalMode: "auto", plan: true });
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "sonnet", mode: "standard", approvalMode: "default" } })));
		await chat.shareModelForResume();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "another-device", mode: "standard", approvalMode: "default" } })));
		await expect(chat.shareModelForResume()).rejects.toThrow(/shared model changed/i);
		expect(chat.snapshot?.modelNeedsConfirmation).toBe(true);
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it.each([
		{ during: "no live update" },
		{ during: "a viewer joining", update: { viewers: [{ userId: "guest", name: "Guest", role: "viewer" }], chatSettings: { model: "original", mode: "standard" } } },
		{ during: "an approval change on the original model", update: { chatSettings: { model: "original", mode: "standard", approvalMode: "accept-edits" } } },
		{ during: "a newer shared approval", update: { chatSettings: { model: "local", mode: "read-only", approvalMode: "accept-edits" } } },
	])("waits for a successful Plan save without overwriting policy on Resume with $during", async ({ update }) => {
		const client = Object.assign(withSettings(), { listChatModels: async () => ({ models: [], modes: ["plan"] }) });
		vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, harness: "claude-code", currentModel: "original",
			agentUsageLimit: { turnId: "t9", heldAt: "first", autoResume: false } } });
		const save = Promise.withResolvers<object>();
		client.setSessionChatSettings.mockReturnValueOnce(save.promise);
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "original", mode: "standard" } })));
		expect(chat.planAvailable).toBe(true);
		await act(async () => chat.chooseSettings({ model: "local", plan: true }));
		expect(chat.resumeModel).toBe("local");
		const resumed = vi.fn();
		const waiting = chat.shareModelForResume().then(resumed);
		await act(async () => { await Promise.resolve(); });
		expect(resumed).not.toHaveBeenCalled();
		if (update) act(() => streams.onLive?.(live({ canConfigure: true, ...update })));
		await act(async () => { save.resolve({ chatSettings: { model: "local", mode: "read-only" } }); await waiting; });
		expect(client.setSessionChatSettings).toHaveBeenCalledExactlyOnceWith("org", "s1", { model: "local", mode: "read-only" });
		expect(chat.settings.approvalMode).toBe(update?.chatSettings.approvalMode);
		await chat.shareModelForResume();
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(1);
	});

	it("keeps a failed Plan change pending when Resume saved only the model", async () => {
		vi.useFakeTimers();
		const client = withSettings();
		client.setSessionChatSettings.mockRejectedValueOnce(new Error("offline"));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "original" } })));
		await act(async () => chat.chooseSettings({ model: "local", plan: true }));
		await act(async () => chat.shareModelForResume());
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "local" });
		expect(chat.settingsShareError).toBe("offline");
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS); });
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "local", mode: "read-only" });
		expect(chat.settingsShareError).toBeUndefined();
	});

	it("cancels the failed share's retry once Resume saves the same model", async () => {
		vi.useFakeTimers();
		const client = withSettings();
		client.setSessionChatSettings.mockRejectedValueOnce(new Error("offline"));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "original" } })));
		await act(async () => chat.chooseSettings({ model: "local" }));
		expect(chat.settingsShareError).toBe("offline");
		await act(async () => chat.shareModelForResume());
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "another-device" } })));
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS); });
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(2);
		expect(chat.settingsShareError).toBeUndefined();
	});

	it("cannot retry an old model after choosing another while live permissions reconnect", async () => {
		vi.useFakeTimers();
		const client = withSettings();
		client.setSessionChatSettings.mockImplementation(async (_org, _session, { model }) => {
			if (model === "early") throw new Error("offline");
			return {};
		});
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		const owner = live({ canConfigure: true, chatSettings: { model: "original" } });
		act(() => streams.onLive?.(owner));
		await act(async () => chat.chooseSettings({ model: "early" }));
		expect(chat.settingsShareError).toBe("offline");
		act(() => streams.onLive?.(undefined));
		await act(async () => chat.chooseSettings({ model: "latest" }));
		await act(async () => { streams.onLive?.(owner); });
		await act(async () => chat.shareModelForResume());
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS); });
		expect(client.setSessionChatSettings.mock.calls.map(([, , settings]) => settings.model)).toEqual(["early", "latest"]);
		expect(chat.settingsShareError).toBeUndefined();
	});

	it("leaves settings another device shared alone when Fast was never left out", async () => {
		storage.getItem = async () => JSON.stringify({ model: "sonnet", fastMode: true });
		const client = Object.assign(withSettings(), { listAgentModels: vi.fn(async () => ({ models: [{ id: "sonnet", displayName: "Sonnet", default: true, supportsFast: true }] })) });
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "haiku", reasoningEffort: "low" } })));
		await settle();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("applies the models listed now to each attempt at sharing the owner's choice", async () => {
		vi.useFakeTimers();
		let answer: (value: unknown) => void = () => {};
		const client = Object.assign(withSettings(), { listAgentModels: vi.fn(() => new Promise((resolve) => { answer = resolve; })) });
		client.setSessionChatSettings.mockRejectedValueOnce(new Error("Network request failed"));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "sonnet", fastMode: true } })));
		await act(async () => { await chat.chooseSettings({ fastMode: true, reasoningEffort: "high" }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { reasoningEffort: "high" });
		await act(async () => { answer({ models: [{ id: "sonnet", displayName: "Sonnet", default: true, supportsFast: true }] }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS); });
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(2);
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { reasoningEffort: "high", fastMode: true });
	});

	// A share still retrying after a switch put the old agent's model back on the session.
	it("drops the old agent's choice still waiting to be shared when the session switches agents", async () => {
		vi.useFakeTimers();
		const client = withSettings();
		client.setSessionChatSettings.mockRejectedValueOnce(new Error("Network request failed"));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "opus" } })));
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(chat.settingsShareError).toBe("Network request failed");
		vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, harness: "opencode" } } as never);
		await act(async () => { await chat.refresh(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS * 2); });
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(1);
		expect(chat.settingsShareError).toBeUndefined();
		expect(chat.settings).toEqual({});
	});

	it("makes the owner's choice the session's", async () => {
		const client = withSettings();
		await open(client);
		await settle();
		act(() => streams.onLive?.(live({ canConfigure: true, chatSettings: { model: "opus" } })));
		expect(chat.settingsLocked).toBe(false);
		await act(async () => { await chat.chooseSettings({ model: "sonnet", plan: true }); });
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "sonnet", mode: "read-only" });
	});
});

// "Accept edits" picked on one device, or for the first message, was lost on the
// next: the turn ran with full permissions while the person thought it would ask.
describe("the owner's permission mode across devices", () => {
	const KEY = "ao.cloud.turnSettings.org.s1.cursor";
	const live = (chatSettings: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
		type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "u", chatSettings, canConfigure: true, ...extra,
	});
	const keep = (value?: Record<string, unknown>) => {
		const saved = new Map<string, string>(value ? [[KEY, JSON.stringify(value)]] : []);
		storage.getItem = async (key) => saved.get(key) ?? null;
		storage.setItem = async (key, next) => { saved.set(key, next); };
		storage.removeItem = async (key) => { saved.delete(key); };
		return () => JSON.parse(saved.get(KEY) ?? "{}");
	};
	const owner = () => {
		const sendMessage = vi.fn(async (_org: string, _session: string, _input: Record<string, unknown>) => ({}));
		return Object.assign(cloud(0), {
			setSessionChatSettings: vi.fn(async (_org: string, _session: string, settings: Record<string, unknown>) => ({ chatSettings: settings })), sendMessage,
			sentMode: () => sendMessage.mock.lastCall?.[2].approvalMode,
		});
	};
	const show = async (frame: unknown) => { await act(async () => { streams.onLive?.(frame); }); await settle(); };
	const start = async (client: CloudClient) => { await open(client); await settle(); };
	const say = () => act(async () => { await chat.send("hi"); });
	const prompt = (sequence: number, payload: Record<string, unknown>): CloudClientEvent => ({
		sessionId: "s1", sequence, createdAt: "2026-11-09T10:00:00Z", type: "chat.user_message", payload: { turnId: `t${sequence}`, text: "x", ...payload },
	});

	it("shows and sends the mode picked on another device", async () => {
		keep();
		const client = owner();
		await start(client);
		await show(live({ approvalMode: "accept-edits" }));
		expect(chat.snapshot?.settings.approvalMode).toBe("accept-edits");
		await say();
		expect(client.sentMode()).toBe("accept-edits");
	});

	it("replaces this phone's older, wider mode with the one saved in Cloud, and keeps it for the next open", async () => {
		const stored = keep({ model: "sonnet", approvalMode: "bypass-permissions" });
		const client = owner();
		await start(client);
		await show(live({ approvalMode: "accept-edits" }));
		await say();
		expect(client.sentMode()).toBe("accept-edits");
		expect(stored()).toEqual({ model: "sonnet", approvalMode: "accept-edits" });
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("keeps the mode saved in Cloud when only the model is changed here", async () => {
		keep();
		const client = owner();
		await start(client);
		await show(live({ model: "opus", approvalMode: "accept-edits" }));
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		await settle();
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "sonnet", approvalMode: "accept-edits" });
	});

	it("leaves the model saved in Cloud alone when only the mode is changed here", async () => {
		keep();
		const client = owner();
		await start(client);
		await show(live({ model: "opus", reasoningEffort: "high" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "auto" }); });
		await settle();
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "opus", reasoningEffort: "high", approvalMode: "auto" });
	});

	it("keeps a pick while it is being saved, and follows the other devices again after", async () => {
		const stored = keep();
		let saved: () => void = () => {};
		const client = owner();
		client.setSessionChatSettings.mockImplementationOnce((_org, _session, chatSettings) => new Promise((resolve) => { saved = () => resolve({ chatSettings }); }));
		await start(client);
		await show(live({ approvalMode: "accept-edits" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await show(live({ approvalMode: "accept-edits" }));
		await say();
		expect(client.sentMode()).toBe("bypass-permissions");
		await act(async () => { saved(); });
		await settle();
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
		await show(live({ approvalMode: "bypass-permissions" }));
		expect(stored()).toEqual({ approvalMode: "bypass-permissions" });
		await show(live({ approvalMode: "default" }));
		expect(chat.settings.approvalMode).toBe("default");
	});

	it("keeps the last of two quick picks", async () => {
		keep();
		const answers: (() => void)[] = [];
		const client = owner();
		client.setSessionChatSettings.mockImplementation((_org, _session, chatSettings) => new Promise((resolve) => { answers.push(() => resolve({ chatSettings })); }));
		await start(client);
		await show(live({ approvalMode: "default" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "accept-edits" }); });
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await show(live({ approvalMode: "accept-edits" }));
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
		// The second save waits for the first, so it is the one Cloud ends with.
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(1);
		await act(async () => { answers[0]?.(); });
		await settle();
		await show(live({ approvalMode: "accept-edits" }));
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { approvalMode: "bypass-permissions" });
		await act(async () => { answers[1]?.(); });
		await show(live({ approvalMode: "accept-edits" }));
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
		await show(live({ approvalMode: "bypass-permissions" }));
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
		await show(live({ approvalMode: "accept-edits" }));
		expect(chat.settings.approvalMode).toBe("accept-edits");
	});

	// Seen on two phones: the other phone's newer pick was taken for this one's own late save.
	it.each([["while the chat stays open", false], ["after the app was closed", true]])("gives way to a mode another device saved when this phone's own saves of it and of a wider one failed, %s", async (_when, reopened) => {
		keep();
		const first = owner();
		first.setSessionChatSettings.mockRejectedValue(new CloudError("Bad gateway", { status: 502 }));
		await start(first);
		await show(live({ approvalMode: "default" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "accept-edits" }); });
		await settle();
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await settle();
		expect(first.setSessionChatSettings.mock.calls.map(([, , settings]) => settings.approvalMode)).toEqual(["accept-edits", "bypass-permissions"]);
		let client = first;
		if (reopened) {
			close();
			client = owner();
			await start(client);
		} else first.setSessionChatSettings.mockReset().mockImplementation(async (_org, _session, chatSettings) => ({ chatSettings }));
		await show(live({ approvalMode: "accept-edits" }));
		expect(chat.settings.approvalMode).toBe("accept-edits");
		await say();
		expect(client.sentMode()).toBe("accept-edits");
		await show(live({ approvalMode: "default" }));
		expect(chat.settings.approvalMode).toBe("default");
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("saves nothing after a save that never reached Cloud until Cloud's settings are read again", async () => {
		vi.useFakeTimers();
		keep();
		const client = owner();
		client.setSessionChatSettings.mockRejectedValueOnce(new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0 }));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		await act(async () => { streams.onLive?.(live({ approvalMode: "default" })); });
		await act(async () => { await chat.chooseSettings({ approvalMode: "accept-edits" }); });
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS * 3); });
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(1);
		expect(chat.settingsShareError).toContain("Couldn't reach Orchestrator Cloud.");
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		expect(client.sendMessage).not.toHaveBeenCalled();
		await act(async () => { streams.onLive?.(live({ approvalMode: "accept-edits" })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS * 2); await sent; });
		expect(client.sentMode()).toBe("accept-edits");
		expect(chat.settings.approvalMode).toBe("accept-edits");
		expect(chat.settingsShareError).toBeUndefined();
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(1);
	});

	const pickOffline = async (client: ReturnType<typeof owner>, cloudMode: string, mode: "accept-edits" | "bypass-permissions") => {
		client.setSessionChatSettings.mockRejectedValue(new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0 }));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		await act(async () => { streams.onLive?.(live({ approvalMode: cloudMode })); });
		await act(async () => { await chat.chooseSettings({ approvalMode: mode }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS * 4); });
		client.setSessionChatSettings.mockReset().mockImplementation(async (_org, _session, chatSettings) => ({ chatSettings }));
	};

	// Seen on real phones, 3 of 3: the stream was still pausing before its next try when the wait ended.
	it("reconnects at once for a message sent with a pick Cloud does not hold", async () => {
		vi.useFakeTimers();
		keep();
		const client = owner();
		await pickOffline(client, "default", "bypass-permissions");
		const opened = streams.opened;
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		expect(streams.opened).toBe(opened + 1);
		await act(async () => { streams.onLive?.(live({ approvalMode: "accept-edits" })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); await sent; });
		expect(client.sentMode()).toBe("accept-edits");
	});

	it("reconnects at once for a message sent with the mode Cloud held before the connection dropped", async () => {
		keep();
		const client = owner();
		await start(client);
		await show(live({ approvalMode: "bypass-permissions" }));
		await show(undefined);
		const opened = streams.opened;
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await settle();
		expect(streams.opened).toBe(opened + 1);
		await show(live({ approvalMode: "accept-edits" }));
		await act(async () => { await sent; });
		expect(client.sentMode()).toBe("accept-edits");
	});

	it("leaves a stream alone that is open and about to send Cloud's settings", async () => {
		vi.useFakeTimers();
		keep();
		const client = owner();
		await pickOffline(client, "default", "bypass-permissions");
		await act(async () => { streams.onOpenChange?.(true); });
		const opened = streams.opened;
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		expect(streams.opened).toBe(opened);
		await act(async () => { streams.onLive?.(live({ approvalMode: "default" })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); await sent; });
		expect(client.sentMode()).toBe("bypass-permissions");
	});

	it("sends with the mode Cloud last held when it is stricter than an unsaved pick and Cloud can't be read", async () => {
		vi.useFakeTimers();
		keep();
		const client = owner();
		await pickOffline(client, "default", "bypass-permissions");
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
		expect(client.sentMode()).toBe("default");
		expect(chat.settings.approvalMode).toBe("default");
	});

	it("waits again for the next message while a pick is unsaved", async () => {
		vi.useFakeTimers();
		keep();
		const client = owner();
		await pickOffline(client, "auto", "accept-edits");
		client.sendMessage.mockRejectedValueOnce(new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0 }));
		let failed: Promise<void> | undefined;
		act(() => { failed = chat.send("hi").catch(() => undefined); });
		await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await failed; });
		expect(client.sentMode()).toBe("accept-edits");
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		expect(client.sendMessage).toHaveBeenCalledTimes(1);
		await act(async () => { streams.onLive?.(live({ approvalMode: "default" })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); await sent; });
		expect(client.sentMode()).toBe("default");
	});

	it("keeps a pick made here when the chat is covered or in the background for a moment", async () => {
		keep();
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits", authorUserId: "u" })]));
		client.setSessionChatSettings.mockRejectedValue(new CloudError("Bad gateway", { status: 502 }));
		await start(client);
		await show(live({ model: "opus" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await settle();
		await act(async () => { renderer?.update(<Probe client={client} active={false} />); });
		await settle();
		await act(async () => { renderer?.update(<Probe client={client} />); });
		await settle();
		await show(live({ model: "opus" }));
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
	});

	it("saves a pick that never reached Cloud once Cloud's settings are read again unchanged", async () => {
		keep();
		const client = owner();
		client.setSessionChatSettings.mockRejectedValueOnce(new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0 }));
		await start(client);
		await show(live({ approvalMode: "default" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await settle();
		await show(live({ approvalMode: "default" }));
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(2);
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { approvalMode: "bypass-permissions" });
	});

	it("does not let a wider mode picked long before Cloud's settings loaded replace a stricter one", async () => {
		vi.useFakeTimers();
		keep();
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits" })]));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); });
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		expect(client.sendMessage).not.toHaveBeenCalled();
		// Cloud's settings never came: another device may have picked since.
		await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
		expect(client.sentMode()).toBe("accept-edits");
		await act(async () => { streams.onLive?.(live({ approvalMode: "accept-edits" })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		expect(chat.settings.approvalMode).toBe("accept-edits");
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("saves a pick whose save failed when the chat is opened again", async () => {
		const stored = keep();
		const first = owner();
		first.setSessionChatSettings.mockRejectedValue(new Error("offline"));
		await start(first);
		await show(live({ approvalMode: "bypass-permissions" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "accept-edits" }); });
		await settle();
		close();
		const client = owner();
		await start(client);
		await show(live({ approvalMode: "bypass-permissions" }));
		expect(chat.settings.approvalMode).toBe("accept-edits");
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { approvalMode: "accept-edits" });
		await show(live({ approvalMode: "accept-edits" }));
		expect(stored()).toEqual({ approvalMode: "accept-edits" });
	});

	it("gives way to a stricter mode another device saved while this phone's pick was not", async () => {
		keep();
		const first = owner();
		first.setSessionChatSettings.mockRejectedValue(new Error("offline"));
		await start(first);
		await show(live({ approvalMode: "auto" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await settle();
		close();
		const client = owner();
		await start(client);
		await show(live({ approvalMode: "default" }));
		expect(chat.settings.approvalMode).toBe("default");
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("gives way to a stricter mode another device saved while the stream was down", async () => {
		keep();
		const client = owner();
		await start(client);
		await show(live({ approvalMode: "auto" }));
		await show(undefined);
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await show(live({ approvalMode: "default" }));
		expect(chat.settings.approvalMode).toBe("default");
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("saves a pick made before the live settings loaded", async () => {
		keep();
		const client = owner();
		await start(client);
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await say();
		expect(client.sentMode()).toBe("bypass-permissions");
		await show(live({ approvalMode: "accept-edits" }));
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { approvalMode: "bypass-permissions" });
	});

	it("holds a message sent before the live settings loaded until they have", async () => {
		keep();
		const client = owner();
		await start(client);
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await settle();
		expect(client.sendMessage).not.toHaveBeenCalled();
		await show(live({ approvalMode: "accept-edits" }));
		await act(async () => { await sent; });
		expect(client.sentMode()).toBe("accept-edits");
	});

	it("sends with the stricter of the kept mode and the last one sent when the live settings never load", async () => {
		vi.useFakeTimers();
		keep({ approvalMode: "bypass-permissions" });
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits" }), prompt(2, {})]));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
		expect(client.sentMode()).toBe("accept-edits");
		expect(chat.snapshot?.settings.approvalMode).toBe("accept-edits");
		// The next one does not wait again.
		await act(async () => { sent = chat.send("again"); await vi.advanceTimersByTimeAsync(0); await sent; });
		expect(client.sendMessage).toHaveBeenCalledTimes(2);
	});

	it("takes the mode the task was started with from its first message when no device saved it", async () => {
		keep();
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits", authorUserId: "u" }), prompt(2, { approvalMode: "auto", authorUserId: "someone" })]));
		await start(client);
		await show(live({}));
		await say();
		expect(client.sentMode()).toBe("accept-edits");
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { approvalMode: "accept-edits" });
	});

	it("does not take a mode the agent before a switch was sent", async () => {
		keep();
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([
			prompt(1, { approvalMode: "accept-edits", authorUserId: "u" }), { ...prompt(2, {}), type: "chat.agent_switched" },
		]));
		await start(client);
		await show(live({}));
		await say();
		expect(client.sentMode()).toBeUndefined();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("sends no mode in a chat where nobody picked one", async () => {
		keep();
		const client = owner();
		await start(client);
		await show(live({ model: "opus" }));
		await say();
		expect(client.sendMessage).toHaveBeenCalledTimes(1);
		expect(client.sentMode()).toBeUndefined();
	});

	it("sends a waiting message with the stricter mode when another chat is opened", async () => {
		keep({ approvalMode: "bypass-permissions" });
		const client = owner();
		function Switching({ sessionId }: { sessionId: string }) {
			chat = useCloudConversation({ client, orgId: "org", sessionId, active: true });
			return null;
		}
		act(() => { renderer = create(<Switching sessionId="s1" />); });
		await settle();
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		// Sent from another device during the wait.
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits" })]));
		await act(async () => { await chat.refresh(); });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
		act(() => { renderer!.update(<Switching sessionId="s2" />); });
		await act(async () => { await sent; });
		expect(client.sendMessage.mock.lastCall?.[1]).toBe("s1");
		expect(client.sentMode()).toBe("accept-edits");
	});

	it.each(["covered", "closed"])("sends a waiting message at once, with the stricter mode, when the chat is %s", async (how) => {
		keep({ approvalMode: "bypass-permissions" });
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits" })]));
		function Covered({ active }: { active: boolean }) {
			chat = useCloudConversation({ client, orgId: "org", sessionId: "s1", active });
			return null;
		}
		act(() => { renderer = create(<Covered active />); });
		await settle();
		act(() => { void chat.send("hi"); });
		act(() => { if (how === "closed") renderer!.unmount(); else renderer!.update(<Covered active={false} />); });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(client.sendMessage).toHaveBeenCalledTimes(1);
		expect(client.sentMode()).toBe("accept-edits");
	});

	it("holds a message for Cloud's settings when the unsaved pick is from an earlier visit", async () => {
		keep({ approvalMode: "bypass-permissions", unsavedApproval: { replaces: ["default"] } });
		const client = owner();
		await start(client);
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await settle();
		expect(client.sendMessage).not.toHaveBeenCalled();
		await show(live({ approvalMode: "accept-edits" }));
		await act(async () => { await sent; });
		expect(client.sentMode()).toBe("accept-edits");
	});

	it("sends with the strictest of an earlier visit's unsaved pick, the mode it replaces and the last one sent when the live settings never load", async () => {
		vi.useFakeTimers();
		keep({ approvalMode: "bypass-permissions", unsavedApproval: { replaces: ["default"] } });
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits" })]));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
		expect(client.sentMode()).toBe("default");
	});

	it("does not count a pick that was never sent to Cloud as one the next pick replaces", async () => {
		keep();
		const client = owner();
		await start(client);
		await show(live({ approvalMode: "default" }));
		await show(undefined);
		await act(async () => { await chat.chooseSettings({ approvalMode: "accept-edits" }); });
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await show(live({ approvalMode: "accept-edits" }));
		expect(chat.settings.approvalMode).toBe("accept-edits");
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("puts a stricter mode sent later before the kept one when Cloud holds none", async () => {
		keep({ approvalMode: "bypass-permissions" });
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits", authorUserId: "u" })]));
		await start(client);
		await show(live({ model: "opus" }));
		await say();
		expect(client.sentMode()).toBe("accept-edits");
		expect(client.setSessionChatSettings.mock.calls.map(([, , settings]) => settings.approvalMode)).toEqual(["accept-edits"]);
	});

	it("puts a stricter mode sent later before an earlier visit's unsaved pick when Cloud holds none", async () => {
		keep({ approvalMode: "bypass-permissions", unsavedApproval: { replaces: ["default"] } });
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits", authorUserId: "u" })]));
		await start(client);
		await show(live({ model: "opus" }));
		await say();
		expect(client.sentMode()).toBe("accept-edits");
		expect(client.setSessionChatSettings.mock.calls.map(([, , settings]) => settings.approvalMode)).toEqual(["accept-edits"]);
	});

	it("keeps a wider mode picked after the last message when Cloud holds none and its save fails", async () => {
		vi.useFakeTimers();
		keep();
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits", authorUserId: "u" })]));
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		await act(async () => { streams.onLive?.(live({ model: "opus" })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		client.setSessionChatSettings.mockRejectedValue(new CloudError("Bad gateway", { status: 502 }));
		await act(async () => { streams.onLive?.(live({ model: "opus" })); });
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_SHARE_RETRY_MS * 3); });
		expect(chat.settings.approvalMode).toBe("bypass-permissions");
	});

	it("saves and sends no kept mode from a reopened chat's old history before the new one is read", async () => {
		keep({ approvalMode: "bypass-permissions" });
		const first = owner();
		first.listChatEvents.mockImplementation(async () => page([prompt(1, {})]));
		await start(first);
		close();
		const client = owner();
		let answer: (value: CloudChatEventsPage) => void = () => {};
		client.listChatEvents.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
		await start(client);
		await show(live({}));
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await settle();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		expect(client.sendMessage).not.toHaveBeenCalled();
		client.listChatEvents.mockImplementation(async () => page([]));
		await act(async () => { answer(page([prompt(2, { approvalMode: "accept-edits", authorUserId: "u" })])); });
		await act(async () => { await sent; });
		await settle();
		expect(client.sentMode()).toBe("accept-edits");
		expect(client.setSessionChatSettings.mock.calls.map(([, , settings]) => settings.approvalMode)).toEqual(["accept-edits"]);
	});

	it("follows the mode another person who may configure the chat saved, as the chat's one setting", async () => {
		keep({ approvalMode: "accept-edits" });
		const client = owner();
		client.listChatEvents.mockImplementation(async () => page([
			prompt(1, { approvalMode: "accept-edits", authorUserId: "u" }), prompt(2, { approvalMode: "bypass-permissions", authorUserId: "admin" }),
		]));
		await start(client);
		await show(live({ approvalMode: "bypass-permissions" }));
		expect(chat.snapshot?.settings.approvalMode).toBe("bypass-permissions");
		await say();
		expect(client.sentMode()).toBe("bypass-permissions");
	});

	it("names no mode when the chat is left before Cloud's settings load and this phone knows none", async () => {
		keep();
		const client = owner();
		await start(client);
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		act(() => renderer!.unmount());
		await act(async () => { await sent; });
		expect(client.sendMessage).toHaveBeenCalledTimes(1);
		expect(client.sentMode()).toBeUndefined();
	});

	it("follows a stricter mode sent from another device while the live settings are still missing", async () => {
		vi.useFakeTimers();
		keep({ approvalMode: "bypass-permissions" });
		const client = owner();
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		let sent: Promise<void> | undefined;
		act(() => { sent = chat.send("hi"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS + 100); await sent; });
		expect(client.sentMode()).toBe("bypass-permissions");
		client.listChatEvents.mockImplementation(async () => page([prompt(1, { approvalMode: "accept-edits" })]));
		await act(async () => { await chat.refresh(); });
		await act(async () => { sent = chat.send("again"); await vi.advanceTimersByTimeAsync(0); await sent; });
		expect(client.sentMode()).toBe("accept-edits");
	});

	it("resumes a held turn on Cloud's model after changing only approval on this phone", async () => {
		keep({ model: "phone", approvalMode: "auto", plan: true });
		const client = owner();
		vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, currentModel: "shared",
			agentUsageLimit: { turnId: "t9", heldAt: "first", autoResume: false } } });
		await start(client);
		await show(live({ model: "shared", mode: "standard" }));
		await chat.shareModelForResume();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		await act(async () => chat.chooseSettings({ ...chat.settings, approvalMode: "accept-edits" }));
		await settle();
		expect(chat.resumeModel).toBeUndefined();
		await act(async () => chat.shareModelForResume());
		expect(client.setSessionChatSettings).toHaveBeenCalledExactlyOnceWith("org", "s1", {
			model: "shared", mode: "standard", approvalMode: "accept-edits",
		});
	});

	it("keeps a model just saved when the mode is changed before Cloud's settings are read again", async () => {
		keep();
		const client = owner();
		await start(client);
		await show(live({ model: "opus", approvalMode: "default" }));
		await act(async () => { await chat.chooseSettings({ model: "sonnet" }); });
		await settle();
		await act(async () => { await chat.chooseSettings({ approvalMode: "auto" }); });
		await settle();
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { model: "sonnet", approvalMode: "auto" });
	});

	it("saves a missing mode without putting this phone's stored model and Fast mode over Cloud's", async () => {
		keep({ model: "sonnet", fastMode: true, approvalMode: "accept-edits" });
		const client = Object.assign(owner(), { listAgentModels: vi.fn(async () => ({ models: [{ id: "sonnet", displayName: "Sonnet", default: true, supportsFast: true }] })) });
		await start(client);
		await show(live({ model: "haiku", reasoningEffort: "low" }));
		await settle();
		expect(client.setSessionChatSettings.mock.calls).toEqual([["org", "s1", { model: "haiku", reasoningEffort: "low", approvalMode: "accept-edits" }]]);
	});

	it("keeps a pick back to Cloud's mode marked until the save before it is undone", async () => {
		const stored = keep();
		const answers: (() => void)[] = [];
		const client = owner();
		client.setSessionChatSettings.mockImplementation((_org, _session, chatSettings) => new Promise((resolve) => { answers.push(() => resolve({ chatSettings })); }));
		await start(client);
		await show(live({ approvalMode: "default" }));
		await act(async () => { await chat.chooseSettings({ approvalMode: "bypass-permissions" }); });
		await act(async () => { await chat.chooseSettings({ approvalMode: "default" }); });
		await settle();
		// Closed now, the first save still lands: the next open must still save the pick.
		expect(stored()).toEqual({ approvalMode: "default", unsavedApproval: { replaces: ["default"] } });
		await act(async () => { answers[0]?.(); });
		await settle();
		expect(stored()).toEqual({ approvalMode: "default", unsavedApproval: { replaces: ["default", "bypass-permissions"] } });
		await act(async () => { answers[1]?.(); });
		await settle();
		expect(client.setSessionChatSettings).toHaveBeenCalledTimes(2);
		expect(client.setSessionChatSettings).toHaveBeenLastCalledWith("org", "s1", { approvalMode: "default" });
		expect(stored()).toEqual({ approvalMode: "default" });
	});

	it("never saves the old agent's mode for the agent switched to", async () => {
		keep({ approvalMode: "bypass-permissions" });
		const client = owner();
		await start(client);
		await show(live({ model: "opus", approvalMode: "bypass-permissions" }));
		// Cloud clears the settings with the switch, before the phone has read the new agent.
		await show(live({}));
		vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, harness: "opencode" } } as never);
		await act(async () => { await chat.refresh(); });
		await settle();
		expect(chat.settings.approvalMode).toBeUndefined();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("reads Cloud's settings again after an agent switch, when the ones it holds are the old agent's", async () => {
		const stored = keep();
		const client = owner();
		await start(client);
		await show(live({ model: "opus", approvalMode: "default" }));
		vi.mocked(client.getSession).mockResolvedValue({ session: { ...SESSION, harness: "codex" } } as never);
		await act(async () => { await chat.refresh(); });
		await settle();
		expect(chat.settings.approvalMode).toBeUndefined();
		expect(chat.live).toBeUndefined();
		await show(live({}));
		expect(chat.settings.approvalMode).toBeUndefined();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		expect(stored()).toEqual({ approvalMode: "default" });
		await show(live({ approvalMode: "auto" }));
		expect(chat.settings.approvalMode).toBe("auto");
	});

	it.each([[{}], [5], ["default"], [["nonsense"]]])("opens a chat whose stored unsaved pick is damaged (%j)", async (replaces) => {
		keep({ approvalMode: "bypass-permissions", unsavedApproval: { replaces } });
		const client = owner();
		await start(client);
		await show(live({ approvalMode: "default" }));
		expect(chat.settings.approvalMode).toBe("default");
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
	});
});

describe("queued messages", () => {
	const at = (sequence: number, type: string, payload: Record<string, unknown>): CloudClientEvent =>
		({ sessionId: "s1", sequence, type, payload, createdAt: new Date(Date.UTC(2026, 10, 9, 10, 0, sequence)).toISOString() });
	function queuedCloud(answer: (log: CloudClientEvent[], requested: CloudClientEvent) => CloudClientEvent[]) {
		const log: CloudClientEvent[] = [
			at(1, "chat.user_message", { turnId: "run", text: "Long job" }),
			at(2, "chat.turn_started", { turnId: "run" }),
			at(3, "chat.turn_capabilities", { turnId: "run", steering: true }),
			at(4, "chat.user_message", { turnId: "later", text: "Use staging" }),
		];
		const next = () => (log.at(-1)?.sequence ?? 0) + 1;
		return {
			log,
			client: {
				baseUrl: "https://cloud",
				listChatEvents: vi.fn(async (_org: string, _session: string, query: Query) =>
					page(log.filter((item) => query.after === undefined || item.sequence > query.after), { hasOlder: false, nextBefore: 1 })),
				getSession: vi.fn(async () => ({ session: SESSION })),
				touchPresence: vi.fn(async () => undefined),
				listAgentModels: vi.fn(async () => ({ models: [] })),
				steerQueuedMessage: vi.fn(async (_org: string, _session: string, turnId: string) => {
					const requested = at(next(), "chat.turn_steer_requested", { turnId: "run", queuedTurnId: turnId, text: "Use staging" });
					log.push(requested, ...answer(log, requested));
					return { event: requested };
				}),
				deleteQueuedMessage: vi.fn(async () => ({ ok: true, pending: true })),
			} as unknown as CloudClient,
		};
	}
	const queuedIds = () => chat.snapshot!.turns.filter((turn) => turn.state === "queued").map((turn) => turn.id);

	it("steers a queued message once the agent takes it, which leaves the queue for the steer", async () => {
		const { client } = queuedCloud((log, requested) => [
			at(requested.sequence + 1, "chat.turn_steered", { ...(requested.payload as Record<string, unknown>) }),
			at(requested.sequence + 2, "chat.turn_interrupted", { turnId: "later", reason: "steered" }),
		]);
		await open(client);
		await settle();
		expect(queuedIds()).toEqual(["later"]);
		await act(async () => { await chat.promoteQueuedTurn("later"); });
		expect(queuedIds()).toEqual([]);
		expect(chat.snapshot!.items.some((item) => item.kind === "message" && item.text === "Use staging")).toBe(false);
		expect(chat.snapshot!.items.filter((item) => item.kind === "activity" && item.detail?.event === "steer")).toHaveLength(1);
	});

	it("puts a message back in the queue when its steer goes unanswered, with no event to say so", async () => {
		vi.useFakeTimers();
		const { client, log } = queuedCloud(() => []);
		const expiresSoon = new Date(Date.now() - QUEUED_STEER_STALE_MS + 1_000).toISOString();
		log.push({ ...at(5, "chat.turn_steer_requested", { turnId: "run", queuedTurnId: "later", text: "Use staging" }), createdAt: expiresSoon });
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(999); });
		expect(chat.snapshot!.turns.find((turn) => turn.id === "later")?.steering).toBe(true);
		await act(async () => { await vi.advanceTimersByTimeAsync(1); });
		expect(chat.snapshot!.turns.find((turn) => turn.id === "later")?.steering).toBeUndefined();
		expect(queuedIds()).toEqual(["later"]);
	});

	it("says why the agent didn't take a steer, and keeps the message queued", async () => {
		const { client } = queuedCloud((log, requested) => [
			at(requested.sequence + 1, "chat.turn_steer_failed", { ...(requested.payload as Record<string, unknown>), error: "The agent finished first." }),
		]);
		await open(client);
		await settle();
		let failure: unknown;
		await act(async () => { await chat.promoteQueuedTurn("later").catch((error: unknown) => { failure = error; }); });
		expect((failure as Error).message).toBe("The agent finished first. It's back in the queue.");
		expect(queuedIds()).toEqual(["later"]);
	});

	it("reports a delete that came after the agent took the message as a steer", async () => {
		const { client, log } = queuedCloud(() => []);
		(client.deleteQueuedMessage as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			log.push(at(5, "chat.turn_steered", { turnId: "run", queuedTurnId: "later", text: "Use staging", deleteRequested: true }));
			return { ok: true, pending: true };
		});
		await open(client);
		await settle();
		let failure: unknown;
		await act(async () => { await chat.cancelQueuedTurn("later").catch((error: unknown) => { failure = error; }); });
		expect((failure as Error).message).toMatch(/already taken this message as a steer/);
	});

	it("says a steer is unconfirmed, not back in the queue, when no answer comes in time", async () => {
		vi.useFakeTimers();
		const { client } = queuedCloud(() => []);
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		let failure: unknown;
		await act(async () => {
			const steering = chat.promoteQueuedTurn("later").catch((error: unknown) => { failure = error; });
			await vi.advanceTimersByTimeAsync(QUEUED_STEER_STALE_MS + 1_000);
			await steering;
		});
		expect((failure as Error).message).toBe(STEER_UNCONFIRMED);
	});

	it("does not count a delete as done when no outcome comes in time", async () => {
		vi.useFakeTimers();
		const { client } = queuedCloud(() => []);
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		let failure: unknown;
		await act(async () => {
			const deleting = chat.cancelQueuedTurn("later").catch((error: unknown) => { failure = error; });
			await vi.advanceTimersByTimeAsync(QUEUED_STEER_STALE_MS + 1_000);
			await deleting;
		});
		expect((failure as Error).message).toBe(DELETE_UNCONFIRMED);
	});

	it("ends a queued message's wait when the chat closes, as no failure, and reads no more", async () => {
		const { client } = queuedCloud(() => []);
		await open(client);
		await settle();
		let failure: unknown;
		const steering = chat.promoteQueuedTurn("later").catch((error: unknown) => { failure = error; });
		await settle();
		close();
		await steering;
		expect(isAbortError(failure)).toBe(true);
		const reads = (client.listChatEvents as ReturnType<typeof vi.fn>).mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect((client.listChatEvents as ReturnType<typeof vi.fn>).mock.calls.length).toBe(reads);
	});

	it("ends a queued message's wait when another chat covers this one, so nothing alerts over it", async () => {
		const { client } = queuedCloud(() => []);
		await open(client);
		await settle();
		let failure: unknown;
		const deleting = chat.cancelQueuedTurn("later").catch((error: unknown) => { failure = error; });
		await settle();
		act(() => { renderer!.update(<Probe client={client} active={false} />); });
		await deleting;
		expect(isAbortError(failure)).toBe(true);
	});

	it("reports no refusal for a steer or delete the server turns down after the chat closed", async () => {
		const { client } = queuedCloud(() => []);
		let refuse!: () => void;
		const refused = new Promise<void>((resolve) => { refuse = resolve; });
		const refusal = async () => { await refused; throw new CloudError("Turn not queued", { status: 409, code: "TURN_NOT_QUEUED" }); };
		(client.steerQueuedMessage as ReturnType<typeof vi.fn>).mockImplementation(refusal);
		(client.deleteQueuedMessage as ReturnType<typeof vi.fn>).mockImplementation(refusal);
		await open(client);
		await settle();
		const failures: unknown[] = [];
		const steering = chat.promoteQueuedTurn("later").catch((error: unknown) => { failures.push(error); });
		const deleting = chat.cancelQueuedTurn("later").catch((error: unknown) => { failures.push(error); });
		close();
		refuse();
		await Promise.all([steering, deleting]);
		expect(failures).toHaveLength(2);
		expect(failures.every(isAbortError)).toBe(true);
	});

	it("ends a wait as closed, not unconfirmed, when the chat is covered during its last pause", async () => {
		vi.useFakeTimers();
		const { client } = queuedCloud(() => []);
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		let failure: unknown;
		const deleting = chat.cancelQueuedTurn("later").catch((error: unknown) => { failure = error; });
		await act(async () => { await vi.advanceTimersByTimeAsync(QUEUED_STEER_STALE_MS - 100); });
		// Past the deadline while the last pause still runs.
		vi.setSystemTime(Date.now() + 200);
		act(() => { renderer!.update(<Probe client={client} active={false} />); });
		await act(async () => { await deleting; });
		expect(isAbortError(failure)).toBe(true);
	});

	it("gives up on a delete at its deadline even while a read hangs", async () => {
		vi.useFakeTimers();
		const { client } = queuedCloud(() => []);
		await open(client);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		(client.listChatEvents as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => {}));
		let failure: unknown;
		void chat.cancelQueuedTurn("later").catch((error: unknown) => { failure = error; });
		await act(async () => { await vi.advanceTimersByTimeAsync(QUEUED_STEER_STALE_MS + 50); });
		expect((failure as Error).message).toBe(DELETE_UNCONFIRMED);
	});

	it("deletes a queued message", async () => {
		const { client, log } = queuedCloud(() => []);
		(client.deleteQueuedMessage as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			log.push(at(5, "chat.turn_interrupted", { turnId: "later", reason: "deleted" }));
			return { ok: true };
		});
		await open(client);
		await settle();
		await act(async () => { await chat.cancelQueuedTurn("later"); });
		expect(queuedIds()).toEqual([]);
		expect(chat.snapshot!.items.some((item) => item.kind === "message" && item.text === "Use staging")).toBe(false);
	});
});

describe("worker model capabilities", () => {
	function worker(model = "sonnet", held = true) {
		let epoch = 1;
		const stored = { model, reasoningEffort: "high", plan: true };
		storage.getItem = async (key) => key.endsWith(".claude-code") ? JSON.stringify(stored) : null;
		const catalog = (id: string, efforts?: string[]) => ({ models: [{ id, displayName: id, default: true, efforts, defaultEffort: efforts?.[0] }], modes: ["plan"] });
		const old = catalog("sonnet", ["low", "high"]);
		const client = Object.assign(cloud(), {
			getSession: async () => ({ session: { ...SESSION, harness: "claude-code", currentModel: model, workerEpoch: epoch,
				agentUsageLimit: held ? { turnId: "t9", heldAt: "first", autoResume: false } : undefined } }),
			listChatModels: vi.fn(async () => old), listAgentModels: async () => old,
			sendMessage: vi.fn(async (_org: string, _id: string, _input: object) => ({})),
			setSessionChatSettings: vi.fn(async (_org: string, _id: string, _settings: object) => ({})),
			resumeAgentUsageLimit: vi.fn(async () => ({})),
		});
		const frame = (effort = "high") => streams.onLive?.({
			type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false,
			you: "u", canConfigure: true, chatSettings: held ? { model, reasoningEffort: effort, mode: "read-only", approvalMode: "default" } : {},
		});
		let recovery: ReturnType<typeof useCloudTurnRecovery>;
		function Reader() {
			chat = useCloudConversation({ client, orgId: "org", sessionId: "s1", initial: SESSION, active: true });
			recovery = useCloudTurnRecovery({ client, orgId: "org", sessionId: "s1", limitedTurnId: "t9", heldAt: "first",
				harness: "claude-code", workerEpoch: chat.session?.workerEpoch, switching: false, shareModel: chat.shareModelForResume, refresh: async () => {}, start: async () => {} });
			return null;
		}
		return {
			client, catalog, frame, resume: () => recovery!.resume!("t9"),
			start: async () => { await act(async () => { renderer = create(<Reader />); }); await settle(); },
			restart: async (next = 2) => { epoch = next; await act(async () => { await chat.refresh(); }); },
		};
	}

	it.each(["same", "alias", "removed", "unknown"])("rechecks saved effort for Send, Plan and Resume (%s)", async (kind) => {
		const model = kind === "alias" ? "sonnet[1m]" : "sonnet";
		const { client, start, frame, catalog, restart, resume } = worker(model);
		await start();
		await act(async () => frame());
		client.listChatModels.mockResolvedValue(catalog(kind === "removed" ? "opus" : "sonnet", kind === "unknown" ? undefined : ["low"]));
		await restart();
		if (kind === "unknown") {
			await act(async () => { await chat.send("hello"); await resume(); });
			expect(client.sendMessage.mock.calls[0][2]).toMatchObject({ model, reasoningEffort: "high", mode: "read-only" });
			expect(client.resumeAgentUsageLimit).toHaveBeenCalledOnce();
			return;
		}
		await act(async () => {
			await expect(chat.send("hello")).rejects.toThrow(/model|effort/i);
			await expect(resume()).rejects.toThrow(/model|effort/i);
			await expect(chat.chooseSettings({ ...chat.settings, plan: false })).rejects.toThrow(/model|effort/i);
		});
		expect(chat.settings).toMatchObject({ model, reasoningEffort: "high", plan: true });
		expect(client.sendMessage).not.toHaveBeenCalled();
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		const next = kind === "removed" ? "opus" : model;
		await act(async () => chat.chooseSettings({ ...chat.settings, model: next, reasoningEffort: "low" }));
		await act(async () => { await chat.send("again"); await resume(); });
		expect(client.sendMessage.mock.calls[0][2]).toMatchObject({ model: next, reasoningEffort: "low", mode: "read-only" });
		expect(client.setSessionChatSettings.mock.calls[0][2]).toMatchObject({ model: next, reasoningEffort: "low", mode: "read-only" });
		expect(client.resumeAgentUsageLimit).toHaveBeenCalledOnce();
	});

	it("keeps a plain restore on the live Low setting without publishing the saved High", async () => {
		const { start, client, catalog, resume, frame } = worker();
		client.listChatModels.mockResolvedValue(catalog("sonnet", ["low"]));
		await start();
		await act(async () => frame("low"));
		await act(async () => { await resume(); });
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		expect(client.resumeAgentUsageLimit).toHaveBeenCalledOnce();
		expect(chat.settings.reasoningEffort).toBe("high");
	});

	it("never seeds an empty session with an incompatible preference", async () => {
		const { start, client, catalog, frame } = worker("sonnet", false);
		client.listChatModels.mockResolvedValue(catalog("sonnet", ["low"]));
		await start();
		await act(async () => frame());
		expect(client.setSessionChatSettings).not.toHaveBeenCalled();
		expect(chat.settings.reasoningEffort).toBe("high");
	});

	it.each(["restart", "account"])("drops a queued save and Resume across a %s", async (change) => {
		const { start, client, catalog, restart, resume, frame } = worker();
		await start();
		await act(async () => frame("low"));
		const gate = Promise.withResolvers<object>();
		client.setSessionChatSettings.mockReturnValueOnce(gate.promise);
		await act(async () => chat.chooseSettings({ model: "sonnet", reasoningEffort: "low", plan: true }));
		await act(async () => chat.chooseSettings({ model: "sonnet", reasoningEffort: "high", plan: true }));
		let result!: Promise<unknown>;
		act(() => { result = resume().catch((error: unknown) => error); });
		if (change === "restart") {
			client.listChatModels.mockResolvedValue(catalog("sonnet", ["low"]));
			await restart();
		} else forgetCloudAccountCaches();
		await act(async () => { gate.resolve({}); await result; });
		expect(client.setSessionChatSettings).toHaveBeenCalledOnce();
		expect(client.resumeAgentUsageLimit).not.toHaveBeenCalled();
	});

	it("drops Send waiting for permissions across worker A → B → A", async () => {
		const { start, client, restart, frame } = worker();
		storage.getItem = async (key) => key.endsWith(".claude-code") ? JSON.stringify({ model: "sonnet", reasoningEffort: "high" }) : null;
		await start();
		vi.useFakeTimers();
		let sent!: Promise<unknown>;
		act(() => { sent = chat.send("waiting").catch((error: unknown) => error); });
		await restart(2);
		await restart(1);
		await act(async () => { frame(); await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS); });
		expect(await sent).toBeInstanceOf(Error);
		expect(client.sendMessage).not.toHaveBeenCalled();
		await act(async () => { await chat.send("retry"); });
		expect(client.sendMessage.mock.calls[0][2]).toMatchObject({ text: "retry", reasoningEffort: "high" });
	});

	it("holds a saved pick through delayed and failed replacement discovery and recovers", async () => {
		const { start, client, catalog, restart, frame } = worker();
		await start();
		await act(async () => frame());
		const delayed = Promise.withResolvers<ReturnType<typeof catalog>>();
		client.listChatModels.mockReturnValueOnce(delayed.promise);
		await restart();
		await act(async () => { await expect(chat.send("waiting")).rejects.toThrow(); });
		await act(async () => delayed.reject(new Error("offline")));
		await act(async () => { await expect(chat.send("failed")).rejects.toThrow(); });
		expect(client.listChatModels).toHaveBeenCalledTimes(3);
		await act(async () => { await chat.send("back"); });
		expect(client.sendMessage).toHaveBeenCalledOnce();
	});
});
