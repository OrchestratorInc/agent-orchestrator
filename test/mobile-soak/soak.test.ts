import { createElement, useLayoutEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { setAppStateForPolling } from "../../packages/mobile/lib/appStatePoll";
import { useConversationEventTransport } from "../../packages/mobile/lib/chat/conversationEvents";
import { LiveRepliesContext, useLiveReplyText } from "../../packages/mobile/lib/chat/liveReplies";
import { LISTENER_GRACE_MS, type ConversationEventRegistry } from "../../packages/mobile/lib/chat/sse";
import { useMobileConversation, type MobileConversation } from "../../packages/mobile/lib/chat/useConversation";
import type { ConversationMessage } from "../../packages/mobile/lib/chat/types";
import { config, type Session } from "./transport";

const transport = await vi.hoisted(async () => {
	const { Transport } = await import("./transport");
	return new Transport();
});
const subscriptions = vi.hoisted(() => ({ active: 0, registry: undefined as ConversationEventRegistry | undefined }));

vi.mock("expo-secure-store", () => ({}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: transport.storage }));
vi.mock("expo/fetch", () => ({ fetch: transport.connect }));
vi.mock("../../packages/mobile/lib/api", () => ({
	ApiError: class extends Error {},
	ATTACHMENT_REQUEST_TIMEOUT_MS: 1,
	apiRequest: transport.read,
}));
vi.mock("../../packages/mobile/lib/chat/savedConversations", () => ({
	loadSavedConversation: async () => null,
	conversationSaver: { schedule() {}, flush: async () => {} },
}));
vi.mock("../../packages/mobile/lib/chat/sse", async (importOriginal) => {
	const sse = await importOriginal<typeof import("../../packages/mobile/lib/chat/sse")>();
	return {
		...sse,
		createConversationEventRegistry(): ConversationEventRegistry {
			const registry = sse.createConversationEventRegistry(() => Date.now());
			subscriptions.registry = registry;
			return {
				...registry,
				subscribe(...args) {
					const off = registry.subscribe(...args);
					subscriptions.active++;
					return () => { off(); subscriptions.active--; };
				},
			};
		},
	};
});

let chat: MobileConversation | undefined;
let reply = "";

function Reply({ message }: { message: ConversationMessage }) {
	const text = useLiveReplyText(message);
	useLayoutEffect(() => {
		reply = text;
		return () => { reply = ""; };
	}, [text]);
	return null;
}

function Screen({ id, active }: { id: Session; active: boolean }) {
	const value = useMobileConversation(active ? config : null, "host.soak", id);
	useLayoutEffect(() => {
		if (value.snapshot && value.snapshot.sessionId !== id) throw new Error("Chat from a previous screen");
		chat = value;
		return () => { chat = undefined; };
	}, [id, value]);
	const last = value.snapshot?.items.at(-1);
	return last?.kind === "message"
		? createElement(LiveRepliesContext.Provider, { value: value.liveReplies }, createElement(Reply, { message: last }))
		: null;
}

function App({ id, active }: { id: Session; active: boolean }) {
	useConversationEventTransport(active ? config : null);
	return createElement(Screen, { key: id, id, active });
}

function rowErrors() {
	const expected = transport.page("a").messages!;
	const actual = chat?.snapshot?.items ?? [];
	const duplicateRows = actual.length - new Set(actual.map((item) => item.id)).size;
	let staleRows = Math.max(0, actual.length - expected.length);
	for (const [index, row] of expected.entries()) {
		const item = actual[index];
		const tail = index === expected.length - 1;
		const text = tail ? reply : item?.kind === "message" && item.text;
		if (item?.kind !== "message" || item.id !== row.id || item.sequence !== row.sequence ||
			item.streaming !== row.streaming || text !== row.text || (!row.streaming && item.revision !== row.revision)) staleRows++;
	}
	return { duplicateRows, staleRows };
}

function sample(phase: "warmup" | "steady" | "cleanup", cycle: number, recoveryMs: number | null) {
	global.gc?.();
	return {
		phase, cycle, settledHeapBytes: global.gc ? process.memoryUsage().heapUsed : null,
		activeSubscriptions: subscriptions.active, openStreams: transport.openStreams, pendingOperations: transport.pending,
		timers: vi.getTimerCount(), recoveryMs,
		...(phase === "cleanup" ? { duplicateRows: null, staleRows: null } : rowErrors()),
	};
}

async function advance(ms: number) {
	await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

afterEach(() => {
	setAppStateForPolling("active");
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("recovers a streaming chat after repeated background, route and transport churn", async () => {
	const control = process.env.SOAK_CONTROL;
	if (control && control !== "drop-sync") throw new Error("Unknown SOAK_CONTROL");
	const steady = Number(process.env.SOAK_STEADY_CYCLES ?? 12);
	if (!Number.isInteger(steady) || steady < 1 || steady > 60) throw new Error("SOAK_STEADY_CYCLES must be an integer from 1 to 60");
	vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("fetch", () => {
		transport.failures.push("unexpected fetch");
		throw new Error("Network disabled");
	});
	vi.stubGlobal("WebSocket", undefined);
	let renderer: ReactTestRenderer | undefined;
	async function show(id: Session, active = true) {
		await act(async () => {
			setAppStateForPolling(active ? "active" : "background");
			const next = createElement(App, { id, active });
			if (renderer) renderer.update(next);
			else renderer = create(next);
		});
		expect(subscriptions.active).toBe(active ? 1 : 0);
		expect(transport.openStreams).toBe(active ? 1 : 0);
	}

	const samples: ReturnType<typeof sample>[] = [];
	const warmup = 3;
	const ticks = 320;
	const correct = { duplicateRows: 0, staleRows: 0 };
	let completed = false;
	try {
		await show("a");
		await advance(500);
		for (let cycle = 1; cycle <= warmup + steady; cycle++) {
			await show("a", false);
			await advance(2_000);
			expect(rowErrors()).toEqual(correct);
			transport.update(0, true);
			await show("a");
			await advance(40);
			expect(rowErrors()).toEqual(correct);

			for (const id of ["b", "c", "d", "a"] as const) {
				await show(id);
				await advance(10);
			}
			expect(transport.pending).toBeGreaterThan(1);
			expect(transport.pending).toBeLessThanOrEqual(4);
			await advance(500);
			expect(transport.pending).toBe(0);
			expect(rowErrors()).toEqual(correct);

			transport.deliver("sync");
			for (let tick = 1; tick <= ticks; tick++) {
				transport.update(tick * 16, true);
				transport.deliver("rows");
				await advance(50);
				if (tick % 80 === 0) expect(rowErrors()).toEqual(correct);
			}

			const start = Date.now();
			transport.disconnect();
			transport.update(ticks * 16 + 1, false);
			await advance(50);
			expect(transport.openStreams).toBe(0);
			for (let retry = 1; retry < 40 && !transport.openStreams; retry++) await advance(50);
			expect(transport.openStreams).toBe(1);
			if (!control || cycle !== warmup + 1) transport.deliver("sync");
			await advance(0);
			const { staleRows, duplicateRows } = rowErrors();
			const recoveryMs = staleRows || duplicateRows ? null : Date.now() - start;
			await advance(LISTENER_GRACE_MS + 1_000);
			const result = sample(cycle <= warmup ? "warmup" : "steady", cycle, recoveryMs);
			samples.push(result);
			expect(result).toMatchObject({
				activeSubscriptions: 1, openStreams: 1, pendingOperations: 0, timers: 0,
				duplicateRows: 0, staleRows: 0, recoveryMs: expect.any(Number),
			});
			expect(chat?.loading).toBe(false);
			expect(chat?.error).toBeUndefined();
			expect(transport.failures).toEqual([]);
			expect(subscriptions.registry?.followed("host.soak")).toEqual(["a"]);
		}

		await show("b");
		transport.disconnect();
		await advance(10);
		expect(transport.pending).toBe(1);
		completed = true;
	} finally {
		const opens = transport.opens;
		const reads = transport.reads;
		await act(async () => { renderer?.unmount(); });
		await advance(LISTENER_GRACE_MS + 1_000);
		const cleanup = sample("cleanup", samples.length, null);
		const measured = samples.filter((s) => s.phase === "steady" && s.recoveryMs !== null &&
			!s.staleRows && !s.duplicateRows && !s.pendingOperations && !s.timers &&
			s.activeSubscriptions === 1 && s.openStreams === 1);
		const first = measured[0]?.settledHeapBytes;
		const last = measured.at(-1)?.settledHeapBytes;
		console.log(JSON.stringify({
			journey: "chat-stream-recovery", runtime: process.version, clock: "virtual",
			control: control || null, ticksPerCycle: ticks, samples, cleanup,
			reads: transport.reads, streamOpens: transport.opens,
			peakPending: transport.peakPending, transportFailures: transport.failures,
			steadyHeapGrowthBytes: first != null && last != null && measured.length >= 2 ? last - first : null,
		}));
		// Always report teardown, but keep the first failing checkpoint as the test error.
		if (completed) {
			expect(transport.opens).toBe(opens);
			expect(transport.reads).toBe(reads);
			expect(transport.failures).toEqual([]);
			expect(subscriptions.registry?.hasListeners("host.soak")).toBe(false);
			expect(subscriptions.registry?.followed("host.soak")).toEqual([]);
			expect(cleanup).toMatchObject({ activeSubscriptions: 0, openStreams: 0, pendingOperations: 0, timers: 0 });
		}
	}
});
