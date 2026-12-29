// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CloudCpError, type CloudCpChatEventsResponse, type CloudCpClientEvent } from "./cloud-cp";
import {
	CLOUD_CHAT_NEWEST,
	CLOUD_CHAT_READ_BACK_PAGES,
	clearCloudChatCaches,
	cloudChatEventsKey,
	cloudChatHistoryKey,
	cloudChatHistoryPartial,
	loadCloudChatHistory,
	loadOlderCloudChatEvents,
	readBackToCloudChat,
	readCloudChatEvents,
	streamedCloudChatEvents,
	type CloudChatHistory,
} from "./cloud-chat-history";

const ORG = "org-1";
const SESSION = "session-1";

const event = (sequence: number, createdAt = "2026-11-08T10:00:00.000Z"): CloudCpClientEvent => ({
	sessionId: SESSION, sequence, type: "chat.assistant_delta", payload: { text: String(sequence) }, createdAt,
});
const sequences = (events: readonly CloudCpClientEvent[] | undefined) => events?.map((item) => item.sequence);

/** A page read back from a sequence, as a control plane that supports it answers. */
const back = (events: CloudCpClientEvent[], hasOlder: boolean, nextBefore = events[0]?.sequence): CloudCpChatEventsResponse => ({
	events, hasMore: false, nextAfter: events.at(-1)?.sequence ?? 0, hasOlder, nextBefore,
});
/** A forward page, as an older control plane answers any read. */
const forward = (events: CloudCpClientEvent[], hasMore: boolean): CloudCpChatEventsResponse => ({
	events, hasMore, nextAfter: events.at(-1)?.sequence ?? 0,
});

function client(...pages: CloudCpChatEventsResponse[]) {
	const listChatEvents = vi.fn<(orgId: string, sessionId: string, query?: object) => Promise<CloudCpChatEventsResponse>>();
	for (const page of pages) listChatEvents.mockResolvedValueOnce(page);
	return { listChatEvents };
}

function history(queryClient: QueryClient) {
	return queryClient.getQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION));
}

describe("readCloudChatEvents", () => {
	it("reads the newest page first, turn aligned by the control plane", async () => {
		const cp = client(back([event(40), event(41), event(42)], true));
		const read = await readCloudChatEvents(cp, ORG, SESSION, undefined);
		expect(cp.listChatEvents).toHaveBeenCalledExactlyOnceWith(ORG, SESSION, { before: CLOUD_CHAT_NEWEST, limit: 150 });
		expect(sequences(read.events)).toEqual([40, 41, 42]);
		expect(read.startOver).toEqual({ history: { hasOlder: true, nextBefore: 40, recentPending: true } });
	});

	it("holds the whole history when the newest page reaches the session's start", async () => {
		const read = await readCloudChatEvents(client(back([event(1), event(2)], false)), ORG, SESSION, []);
		expect(read.startOver).toEqual({ history: undefined });
	});

	it("reads only what came after the newest cached event", async () => {
		const cp = client(back([event(43), event(44)], false));
		const read = await readCloudChatEvents(cp, ORG, SESSION, [event(40), event(42)]);
		expect(cp.listChatEvents).toHaveBeenCalledExactlyOnceWith(ORG, SESSION, { after: 42, before: CLOUD_CHAT_NEWEST, limit: 500 });
		expect(sequences(read.events)).toEqual([40, 42, 43, 44]);
		expect(read.startOver).toBeUndefined();
	});

	it("starts over at the newest page when more came than one read holds", async () => {
		const cp = client(back([event(900), event(901)], true), back([event(880), event(901)], true));
		const read = await readCloudChatEvents(cp, ORG, SESSION, [event(40), event(42)]);
		expect(cp.listChatEvents).toHaveBeenLastCalledWith(ORG, SESSION, { before: CLOUD_CHAT_NEWEST, limit: 150 });
		expect(sequences(read.events)).toEqual([880, 901]);
		expect(read.startOver?.history).toMatchObject({ hasOlder: true, nextBefore: 880 });
	});

	it("pages forward from the start on a control plane that cannot read back", async () => {
		const cp = client(forward([event(1), event(2)], true), forward([event(3)], false));
		const read = await readCloudChatEvents(cp, ORG, SESSION, undefined);
		expect(cp.listChatEvents.mock.calls.map((call) => call[2])).toEqual([{ before: CLOUD_CHAT_NEWEST, limit: 150 }, { after: 2, limit: 500 }]);
		expect(sequences(read.events)).toEqual([1, 2, 3]);
		expect(read.startOver).toEqual({ history: undefined });
	});

	it("pages forward from the newest cached event on a control plane that cannot read back", async () => {
		const cp = client(forward([event(43)], true), forward([event(44)], false));
		const read = await readCloudChatEvents(cp, ORG, SESSION, [event(42)]);
		expect(cp.listChatEvents.mock.calls.map((call) => call[2])).toEqual([{ after: 42, before: CLOUD_CHAT_NEWEST, limit: 500 }, { after: 43, limit: 500 }]);
		expect(sequences(read.events)).toEqual([42, 43, 44]);
		expect(read.startOver).toBeUndefined();
	});

	it("stops when the forward cursor does not advance", async () => {
		const cp = client(forward([], true));
		await expect(readCloudChatEvents(cp, ORG, SESSION, undefined)).rejects.toThrow("did not advance");
	});
});

describe("loadCloudChatHistory", () => {
	it.each([
		["asks again when a read hangs", [Infinity, Infinity, 1_000], 46_000, 3],
		["takes a slow read's answer when it lands before the next one's", [20_000, 20_000], 20_000, 2],
		["takes the first answer when every read is slow", [180_000, 180_000, 180_000, 180_000, 180_000], 180_000, 5],
		["keeps a slow read when the one beside it fails", [20_000, -1_000, Infinity], 20_000, 3],
		["asks again soon when later reads fail beside one that hangs", [Infinity, -500, -500, 200], 19_200, 4],
	])("%s", async (_, answers, takes, asks) => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const cp = client();
		for (const ms of answers) {
			cp.listChatEvents.mockImplementationOnce(() => new Promise((resolve, reject) => {
				if (Number.isFinite(ms)) setTimeout(() => ms < 0 ? reject(new Error("refused")) : resolve(back([event(40)], true)), Math.abs(ms));
			}));
		}
		const started = Date.now();
		const read = loadCloudChatHistory(new QueryClient(), cp, ORG, SESSION).then((events) => ({ events, took: Date.now() - started }));
		await vi.advanceTimersByTimeAsync(takes);
		const { events, took } = await read;
		expect(sequences(events)).toEqual([40]);
		expect(took).toBe(takes);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(asks);
	});

	it.each([
		["does not ask again after a refusal", { status: 403 }, 2],
		["asks less and less often after other failures", { status: 503 }, 10],
		["keeps asking while the sign-in is renewed", { status: 401 }, 10],
		["waits as long as a rate limit says", { status: 429, retryAfterMs: 60_000 }, 3],
	])("%s beside a read still running, and takes that read's answer", async (_, failure, asks) => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const cp = client();
		cp.listChatEvents.mockImplementation(async () => { throw new CloudCpError("no", failure); });
		cp.listChatEvents.mockImplementationOnce(() => new Promise((resolve) => { setTimeout(() => resolve(back([event(40)], true)), 100_000); }));
		const read = loadCloudChatHistory(new QueryClient(), cp, ORG, SESSION);
		await vi.advanceTimersByTimeAsync(100_000);
		expect(sequences(await read)).toEqual([40]);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(asks);
	});

	it("asks for nothing in later reads until a rate limit has passed, even once the whole read has failed", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const cp = client();
		const limited = new CloudCpError("slow down", { status: 429, retryAfterMs: 60_000 });
		cp.listChatEvents
			.mockImplementationOnce(() => new Promise((_, reject) => { setTimeout(() => reject(new Error("dropped")), 20_000); }))
			.mockRejectedValueOnce(limited)
			.mockResolvedValue(back([event(40)], true));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const queryKey = cloudChatEventsKey(ORG, SESSION);
		const observer = new QueryObserver(queryClient, { queryKey, queryFn: () => loadCloudChatHistory(queryClient, cp, ORG, SESSION) });
		onTestFinished(observer.subscribe(() => undefined));
		const poll = setInterval(() => { void observer.refetch(); }, 1_000);
		onTestFinished(() => { clearInterval(poll); });
		await vi.advanceTimersByTimeAsync(70_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(2);
		expect(observer.getCurrentResult().error).toBe(limited);
		await vi.advanceTimersByTimeAsync(6_500);
		expect(cp.listChatEvents.mock.calls.length).toBeGreaterThan(2);
		expect(sequences(observer.getCurrentResult().data)).toEqual([40]);
	});

	it("waits out a rate limit that a replaced read meets", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const cp = client();
		cp.listChatEvents
			.mockImplementationOnce(() => new Promise((_, reject) => { setTimeout(() => reject(new CloudCpError("slow down", { status: 429, retryAfterMs: 60_000 })), 10_000); }))
			.mockReturnValue(new Promise(() => undefined));
		const queryClient = new QueryClient();
		const queryKey = cloudChatEventsKey(ORG, SESSION);
		queryClient.setQueryData(queryKey, [event(40)]);
		const observer = new QueryObserver(queryClient, { queryKey, queryFn: () => loadCloudChatHistory(queryClient, cp, ORG, SESSION) });
		onTestFinished(observer.subscribe(() => undefined));
		await vi.advanceTimersByTimeAsync(5_000);
		void queryClient.invalidateQueries({ queryKey });
		await vi.advanceTimersByTimeAsync(64_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(3);
	});

	it("asks again for a hung read only while the chat is open", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const cp = client();
		cp.listChatEvents.mockReturnValue(new Promise(() => undefined));
		const queryClient = new QueryClient();
		const observer = new QueryObserver(queryClient, { queryKey: cloudChatEventsKey(ORG, SESSION), queryFn: () => loadCloudChatHistory(queryClient, cp, ORG, SESSION) });
		observer.subscribe(() => undefined)();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(1);
		cp.listChatEvents.mockResolvedValue(back([event(40)], true));
		onTestFinished(observer.subscribe(() => undefined));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(2);
		expect(sequences(observer.getCurrentResult().data)).toEqual([40]);
	});

	it("asks again for a chat reopened during a wait once its newest request is as old as a first one gets", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const cp = client();
		cp.listChatEvents.mockReturnValue(new Promise(() => undefined));
		const queryClient = new QueryClient();
		const observer = new QueryObserver(queryClient, { queryKey: cloudChatEventsKey(ORG, SESSION), queryFn: () => loadCloudChatHistory(queryClient, cp, ORG, SESSION) });
		const close = observer.subscribe(() => undefined);
		await vi.advanceTimersByTimeAsync(46_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(3);
		close();
		await vi.advanceTimersByTimeAsync(4_000);
		cp.listChatEvents.mockResolvedValue(back([event(40)], true));
		onTestFinished(observer.subscribe(() => undefined));
		await vi.advanceTimersByTimeAsync(9_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(4);
		expect(sequences(observer.getCurrentResult().data)).toEqual([40]);
	});

	it("stops asking once a newer read replaces it", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const cp = client();
		cp.listChatEvents.mockReturnValue(new Promise(() => undefined));
		const queryClient = new QueryClient();
		const queryKey = cloudChatEventsKey(ORG, SESSION);
		queryClient.setQueryData(queryKey, [event(40)]);
		const observer = new QueryObserver(queryClient, { queryKey, queryFn: () => loadCloudChatHistory(queryClient, cp, ORG, SESSION) });
		onTestFinished(observer.subscribe(() => undefined));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(1);
		void queryClient.invalidateQueries({ queryKey });
		await vi.advanceTimersByTimeAsync(20_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(3);
	});

	it("reports a refused read as it came, and one that never answers", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const cp = client();
		const refusal = new Error("refused");
		cp.listChatEvents.mockRejectedValueOnce(refusal).mockReturnValue(new Promise(() => undefined));
		await expect(loadCloudChatHistory(new QueryClient(), cp, ORG, SESSION)).rejects.toBe(refusal);
		const unanswered = expect(loadCloudChatHistory(new QueryClient(), cp, ORG, SESSION)).rejects.toMatchObject({ name: "TimeoutError" });
		await vi.advanceTimersByTimeAsync(300_000);
		await unanswered;
	});

	it("records what the newest page holds", async () => {
		const queryClient = new QueryClient();
		const events = await loadCloudChatHistory(queryClient, client(back([event(40), event(41)], true)), ORG, SESSION);
		expect(sequences(events)).toEqual([40, 41]);
		expect(history(queryClient)).toEqual({ hasOlder: true, nextBefore: 40, recentPending: true, loadingOlder: false, generation: 1 });
		expect(cloudChatHistoryPartial(queryClient, ORG, SESSION)).toBe(true);
	});

	it("keeps events the stream added above a list that starts over, and none below it", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(cloudChatEventsKey(ORG, SESSION), [event(40), event(42)]);
		queryClient.setQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION), { hasOlder: true, nextBefore: 40, recentPending: false, loadingOlder: true, generation: 3 });
		const cp = client();
		cp.listChatEvents.mockImplementationOnce(async () => {
			// The stream replays from the old list's end while the read runs.
			queryClient.setQueryData(cloudChatEventsKey(ORG, SESSION), [event(40), event(42), event(43), event(901)]);
			return back([event(900)], true);
		}).mockResolvedValueOnce(back([event(880), event(900)], true));
		const events = await loadCloudChatHistory(queryClient, cp, ORG, SESSION);
		expect(sequences(events)).toEqual([880, 900, 901]);
		expect(history(queryClient)).toEqual({ hasOlder: true, nextBefore: 880, recentPending: true, loadingOlder: false, generation: 4 });
	});

	it("merges what came after the newest cached event with what the stream added", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(cloudChatEventsKey(ORG, SESSION), [event(40), event(42)]);
		const cp = client();
		cp.listChatEvents.mockImplementationOnce(async () => {
			queryClient.setQueryData(cloudChatEventsKey(ORG, SESSION), [event(40), event(42), event(44)]);
			return back([event(43)], false);
		});
		expect(sequences(await loadCloudChatHistory(queryClient, cp, ORG, SESSION))).toEqual([40, 42, 43, 44]);
	});

	it("marks a list that starts over with the whole history as having nothing older", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION), { hasOlder: true, nextBefore: 40, recentPending: false, loadingOlder: false, generation: 1 });
		await loadCloudChatHistory(queryClient, client(forward([event(1)], false)), ORG, SESSION);
		expect(history(queryClient)).toMatchObject({ hasOlder: false, generation: 2 });
	});
});

describe("loadOlderCloudChatEvents", () => {
	function seeded(state: Partial<CloudChatHistory> = {}) {
		const queryClient = new QueryClient();
		queryClient.setQueryData(cloudChatEventsKey(ORG, SESSION), [event(40, "2026-11-08T10:00:00.000Z"), event(41)]);
		queryClient.setQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION), {
			hasOlder: true, nextBefore: 40, recentPending: true, loadingOlder: false, generation: 1, ...state,
		});
		return queryClient;
	}

	it("reads the half hour before the first page and adds it in front", async () => {
		const queryClient = seeded();
		const cp = client(back([event(30), event(35)], true));
		await loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true });
		expect(cp.listChatEvents).toHaveBeenCalledExactlyOnceWith(ORG, SESSION, { before: 40, limit: 500, since: "2026-11-08T09:30:00.000Z" });
		expect(sequences(queryClient.getQueryData(cloudChatEventsKey(ORG, SESSION)))).toEqual([30, 35, 40, 41]);
		expect(history(queryClient)).toEqual({ hasOlder: true, nextBefore: 30, recentPending: false, loadingOlder: false, generation: 1 });
	});

	it("reads the next older page on demand, until none remain", async () => {
		const queryClient = seeded({ recentPending: false });
		const cp = client(back([event(1), event(20)], false));
		await loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION);
		expect(cp.listChatEvents).toHaveBeenCalledExactlyOnceWith(ORG, SESSION, { before: 40, limit: 200, since: undefined });
		expect(sequences(queryClient.getQueryData(cloudChatEventsKey(ORG, SESSION)))).toEqual([1, 20, 40, 41]);
		expect(history(queryClient)).toMatchObject({ hasOlder: false, loadingOlder: false });
		await loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(1);
	});

	it("reads one older page at a time", async () => {
		const queryClient = seeded({ recentPending: false });
		let answer!: (page: CloudCpChatEventsResponse) => void;
		const cp = { listChatEvents: vi.fn(() => new Promise<CloudCpChatEventsResponse>((resolve) => { answer = resolve; })) };
		const first = loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION);
		expect(history(queryClient)?.loadingOlder).toBe(true);
		await loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(1);
		answer(back([event(39)], true));
		await first;
		expect(history(queryClient)).toMatchObject({ loadingOlder: false, nextBefore: 39 });
	});

	it("drops a page read for a list that has since started over", async () => {
		const queryClient = seeded({ recentPending: false });
		const cp = client();
		cp.listChatEvents.mockImplementationOnce(async () => {
			queryClient.setQueryData(cloudChatEventsKey(ORG, SESSION), [event(900)]);
			queryClient.setQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION), { hasOlder: true, nextBefore: 900, recentPending: true, loadingOlder: false, generation: 2 });
			return back([event(39)], true);
		});
		await loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION);
		expect(sequences(queryClient.getQueryData(cloudChatEventsKey(ORG, SESSION)))).toEqual([900]);
		expect(history(queryClient)).toMatchObject({ nextBefore: 900, generation: 2, recentPending: true });
	});

	it("marks the half hour unread until its read succeeds", async () => {
		const queryClient = seeded();
		const cp = { listChatEvents: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(back([event(30)], true)) };
		const failed = loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true });
		expect(history(queryClient)?.recentUnread).toBe(true);
		await expect(failed).rejects.toThrow("offline");
		expect(history(queryClient)).toMatchObject({ recentPending: false, loadingOlder: false, recentUnread: true });
		await loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION);
		expect(history(queryClient)?.recentUnread).toBeUndefined();
	});

	it("keeps the half hour pending through a rate limit, and reads it once that has passed", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const queryClient = seeded();
		const cp = client();
		cp.listChatEvents.mockRejectedValueOnce(new CloudCpError("slow down", { status: 429, retryAfterMs: 60_000 })).mockResolvedValue(back([event(30)], true));
		await expect(loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true })).rejects.toThrow("slow down");
		expect(history(queryClient)).toMatchObject({ recentPending: true, loadingOlder: false });
		const read = loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true });
		await vi.advanceTimersByTimeAsync(59_000);
		expect(cp.listChatEvents).toHaveBeenCalledTimes(1);
		expect(history(queryClient)).toMatchObject({ recentPending: true, loadingOlder: true });
		await vi.advanceTimersByTimeAsync(1_000);
		await read;
		expect(sequences(queryClient.getQueryData(cloudChatEventsKey(ORG, SESSION)))).toEqual([30, 40, 41]);
		expect(history(queryClient)).toMatchObject({ recentPending: false, loadingOlder: false });
	});

	it.each([
		["limited again after one wait", 60_000, 2],
		["told to wait an hour", 3_600_000, 1],
	])("gives up on the half hour when %s", async (_, retryAfterMs, asks) => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const queryClient = seeded();
		const cp = client();
		cp.listChatEvents.mockRejectedValue(new CloudCpError("slow down", { status: 429, retryAfterMs }));
		await expect(loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true })).rejects.toThrow("slow down");
		const again = expect(loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true })).rejects.toThrow("slow down");
		await vi.advanceTimersByTimeAsync(60_000);
		await again;
		expect(cp.listChatEvents).toHaveBeenCalledTimes(asks);
		expect(history(queryClient)).toMatchObject({ recentPending: false, recentUnread: true, loadingOlder: false });
	});

	it("gives up on the half hour when a second rate limit would hold it past two minutes", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const queryClient = seeded();
		const cp = client();
		const limited = new CloudCpError("slow down", { status: 429, retryAfterMs: 110_000 });
		cp.listChatEvents.mockImplementationOnce(() => new Promise((_, reject) => { setTimeout(() => reject(limited), 90_000); })).mockRejectedValueOnce(limited);
		void loadCloudChatHistory(queryClient, cp, ORG, SESSION).catch(() => undefined);
		await expect(loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true })).rejects.toBe(limited);
		const again = expect(loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true })).rejects.toBe(limited);
		await vi.advanceTimersByTimeAsync(89_000);
		expect(history(queryClient)).toMatchObject({ recentPending: true, loadingOlder: true });
		await vi.advanceTimersByTimeAsync(3_000);
		expect(history(queryClient)).toMatchObject({ recentPending: false, recentUnread: true, loadingOlder: false });
		await again;
		expect(cp.listChatEvents).toHaveBeenCalledTimes(2);
	});

	it("asks for no older page after a sign-out during a rate limit", async () => {
		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const queryClient = seeded();
		const cp = client();
		cp.listChatEvents.mockRejectedValue(new CloudCpError("slow down", { status: 429, retryAfterMs: 60_000 }));
		await expect(loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION)).rejects.toThrow("slow down");
		const read = loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION);
		clearCloudChatCaches(queryClient);
		await vi.advanceTimersByTimeAsync(60_000);
		await read;
		expect(cp.listChatEvents).toHaveBeenCalledTimes(1);
		expect(history(queryClient)).toBeUndefined();
	});

	it("only clears the pending half hour when nothing older remains", async () => {
		const queryClient = seeded({ hasOlder: false });
		const cp = client();
		await loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION, { recent: true });
		expect(cp.listChatEvents).not.toHaveBeenCalled();
		expect(history(queryClient)?.recentPending).toBe(false);
	});

	it("frees the next read after a failed one", async () => {
		const queryClient = seeded({ recentPending: false });
		const cp = { listChatEvents: vi.fn().mockRejectedValueOnce(new Error("offline")) };
		await expect(loadOlderCloudChatEvents(queryClient, cp, ORG, SESSION)).rejects.toThrow("offline");
		expect(history(queryClient)).toMatchObject({ loadingOlder: false, hasOlder: true, nextBefore: 40 });
	});

	it("reads the whole history again when the control plane stops reading back", async () => {
		const queryClient = seeded({ recentPending: false });
		await loadOlderCloudChatEvents(queryClient, client(forward([event(1)], false)), ORG, SESSION);
		expect(queryClient.getQueryData(cloudChatEventsKey(ORG, SESSION))).toBeUndefined();
		expect(history(queryClient)?.hasOlder).toBe(false);
	});
});

describe("streamedCloudChatEvents", () => {
	it("drops streamed events below a list that lacks older history", () => {
		const queryClient = new QueryClient();
		const current = [event(880), event(900)];
		expect(sequences(streamedCloudChatEvents(queryClient, ORG, SESSION, current, [event(43), event(901)]))).toEqual([43, 901]);
		queryClient.setQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION), { hasOlder: true, nextBefore: 880, recentPending: false, loadingOlder: false, generation: 1 });
		expect(sequences(streamedCloudChatEvents(queryClient, ORG, SESSION, current, [event(43), event(900), event(901)]))).toEqual([900, 901]);
	});
});

describe("readBackToCloudChat", () => {
	const update = (sequence: number): CloudCpClientEvent => ({
		sessionId: SESSION, sequence, type: "scm.updated", payload: { pullRequestId: "pr-1" }, createdAt: "2026-11-08T10:00:00.000Z",
	});
	const range = (from: number, to: number, make: (sequence: number) => CloudCpClientEvent) =>
		Array.from({ length: to - from + 1 }, (_, index) => make(from + index));
	// The chat's own test: whether a message would show (the surface asks toSnapshot).
	const holdsConversation = (events: CloudCpClientEvent[]) => events.some((item) => item.type === "chat.assistant_delta");
	function held(events: CloudCpClientEvent[], nextBefore: number, loadingOlder = false) {
		const queryClient = new QueryClient();
		queryClient.setQueryData(cloudChatEventsKey(ORG, SESSION), events);
		queryClient.setQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION), { hasOlder: true, nextBefore, recentPending: false, loadingOlder, generation: 1 });
		return queryClient;
	}

	it("reads older pages until one brings in the conversation, and records the read on the list", async () => {
		const queryClient = held(range(801, 1000, update), 801);
		const cloud = client(back(range(601, 800, update), true), back([event(599), ...range(600, 600, update)], true));
		const reading = readBackToCloudChat(queryClient, cloud, ORG, SESSION, { holdsConversation });
		expect(history(queryClient)?.readBack).toBe("running");
		await reading;
		expect(cloud.listChatEvents).toHaveBeenCalledTimes(2);
		expect(cloud.listChatEvents).toHaveBeenNthCalledWith(1, ORG, SESSION, { before: 801, limit: 200, since: undefined });
		expect(cloud.listChatEvents).toHaveBeenNthCalledWith(2, ORG, SESSION, { before: 601, limit: 200, since: undefined });
		expect(queryClient.getQueryData<CloudCpClientEvent[]>(cloudChatEventsKey(ORG, SESSION))?.[0]?.sequence).toBe(599);
		expect(history(queryClient)).toMatchObject({ readBack: "ended", loadingOlder: false });
	});

	it("stops at the bound", async () => {
		const queryClient = held(range(5001, 5200, update), 5001);
		const listChatEvents = vi.fn(async (_org: string, _session: string, query?: object) => {
			const before = (query as { before: number }).before;
			return back(range(before - 200, before - 1, update), true);
		});
		await readBackToCloudChat(queryClient, { listChatEvents }, ORG, SESSION, { holdsConversation });
		expect(listChatEvents).toHaveBeenCalledTimes(CLOUD_CHAT_READ_BACK_PAGES);
		expect(history(queryClient)).toMatchObject({ hasOlder: true, loadingOlder: false, readBack: "ended" });
	});

	it("reads back once per list: a chat shown again, or in another view, does not read back again", async () => {
		const queryClient = held(range(5001, 5200, update), 5001);
		const listChatEvents = vi.fn(async (_org: string, _session: string, query?: object) => {
			const before = (query as { before: number }).before;
			return back(range(before - 200, before - 1, update), true);
		});
		await Promise.all([
			readBackToCloudChat(queryClient, { listChatEvents }, ORG, SESSION, { holdsConversation }),
			readBackToCloudChat(queryClient, { listChatEvents }, ORG, SESSION, { holdsConversation }),
		]);
		await readBackToCloudChat(queryClient, { listChatEvents }, ORG, SESSION, { holdsConversation });
		expect(listChatEvents).toHaveBeenCalledTimes(CLOUD_CHAT_READ_BACK_PAGES);
	});

	it("leaves a list that started over to read back on its own", async () => {
		const queryClient = held(range(801, 1000, update), 801);
		let release!: (page: CloudCpChatEventsResponse) => void;
		const listChatEvents = vi.fn(() => new Promise<CloudCpChatEventsResponse>((resolve) => { release = resolve; }));
		const reading = readBackToCloudChat(queryClient, { listChatEvents }, ORG, SESSION, { holdsConversation });
		await vi.waitFor(() => expect(listChatEvents).toHaveBeenCalledTimes(1));
		// The poll found more than a page of newer events: the list starts over at its newest page.
		queryClient.setQueryData(cloudChatEventsKey(ORG, SESSION), range(1801, 2000, update));
		queryClient.setQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION), { hasOlder: true, nextBefore: 1801, recentPending: false, loadingOlder: false, generation: 2 });
		release(back(range(601, 800, update), true));
		await reading;
		expect(listChatEvents).toHaveBeenCalledTimes(1);
		expect(history(queryClient)).toEqual({ hasOlder: true, nextBefore: 1801, recentPending: false, loadingOlder: false, generation: 2 });
		// The new list's own read back runs.
		const next = client(back([event(1700), ...range(1701, 1800, update)], true));
		await readBackToCloudChat(queryClient, next, ORG, SESSION, { holdsConversation });
		expect(next.listChatEvents).toHaveBeenCalledExactlyOnceWith(ORG, SESSION, { before: 1801, limit: 200, since: undefined });
		expect(history(queryClient)?.readBack).toBe("ended");
	});

	it("ends the read when a page fails, so the chat is not left pending", async () => {
		const queryClient = held(range(801, 1000, update), 801);
		const listChatEvents = vi.fn(async () => { throw new Error("offline"); });
		await expect(readBackToCloudChat(queryClient, { listChatEvents }, ORG, SESSION, { holdsConversation })).rejects.toThrow("offline");
		expect(history(queryClient)).toMatchObject({ readBack: "ended", loadingOlder: false });
	});

	it("stops when nothing older remains, and reads nothing once the conversation is held", async () => {
		const empty = held(range(201, 400, update), 201);
		const cloud = client(back(range(1, 200, update), false));
		await readBackToCloudChat(empty, cloud, ORG, SESSION, { holdsConversation });
		expect(cloud.listChatEvents).toHaveBeenCalledTimes(1);
		expect(history(empty)?.hasOlder).toBe(false);
		const chatting = held([event(300), ...range(301, 400, update)], 300);
		const idle = client();
		await readBackToCloudChat(chatting, idle, ORG, SESSION, { holdsConversation });
		expect(idle.listChatEvents).not.toHaveBeenCalled();
	});

	it("waits for a page already being read instead of counting it", async () => {
		const queryClient = held(range(801, 1000, update), 801, true);
		const cloud = client(back([event(700)], false));
		const reading = readBackToCloudChat(queryClient, cloud, ORG, SESSION, { pages: 1, holdsConversation });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(cloud.listChatEvents).not.toHaveBeenCalled();
		queryClient.setQueryData<CloudChatHistory>(cloudChatHistoryKey(ORG, SESSION), (current) => current && { ...current, loadingOlder: false });
		await reading;
		expect(cloud.listChatEvents).toHaveBeenCalledTimes(1);
	});

	it("stops waiting for a page that never settles, and ends the read back", async () => {
		// Another read's page is stuck in flight (loadingOlder never clears).
		const queryClient = held(range(801, 1000, update), 801, true);
		const cloud = client();
		await readBackToCloudChat(queryClient, cloud, ORG, SESSION, { holdsConversation, waitMs: 150 });
		expect(cloud.listChatEvents).not.toHaveBeenCalled();
		expect(history(queryClient)).toMatchObject({ readBack: "ended", hasOlder: true });
	});
});
