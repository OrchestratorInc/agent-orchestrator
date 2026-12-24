import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Listener = (event: { data: { closing: boolean } }) => void;
const nav = vi.hoisted(() => ({ listeners: new Set<Listener>() }));
vi.mock("expo-router", () => ({
	useNavigation: () => ({
		addListener: (_name: string, listener: Listener) => {
			nav.listeners.add(listener);
			return () => nav.listeners.delete(listener);
		},
	}),
}));

import { forgetSessionPageOpening, markLaunchFrameShown, noteSessionPageOpening, resetLaunchFrameForTest } from "../launchFrame";
import { PUSH_SETTLE_FALLBACK_MS } from "../usePushSettled";
import { useChatPushTiming } from "./chatPushTiming";
import type { ConversationSnapshot } from "./types";

type Timing = ReturnType<typeof useChatPushTiming>;
let seen: Timing[] = [];
let frames: FrameRequestCallback[] = [];
let renderer: ReactTestRenderer | undefined;

function Probe({ snapshot }: { snapshot?: ConversationSnapshot }) {
	seen.push(useChatPushTiming("s1", snapshot));
	return null;
}

function snapshotWith(rows: number): ConversationSnapshot {
	return { items: Array.from({ length: rows }, (_, index) => ({ id: `item-${index}` })) } as unknown as ConversationSnapshot;
}

const open = (snapshot?: ConversationSnapshot) => act(() => { renderer = create(<Probe snapshot={snapshot} />); });
const arrives = (snapshot: ConversationSnapshot) => act(() => renderer?.update(<Probe snapshot={snapshot} />));
const nextFrame = () => act(() => { for (const frame of frames.splice(0)) frame(0); });
const slideEnds = () => act(() => { for (const listener of [...nav.listeners]) listener({ data: { closing: false } }); });

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
	vi.stubGlobal("cancelAnimationFrame", () => {});
	seen = [];
	frames = [];
	nav.listeners.clear();
	// The app is up: pages open with a push unless a test says otherwise.
	markLaunchFrameShown();
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("mounts a transcript held in memory a frame after the push starts", () => {
	open(snapshotWith(40));
	// The page's own frame commits first, so the slide starts at once.
	expect(seen[0]).toEqual({ holdArrivingSnapshot: false, timelineMounted: false });
	nextFrame();
	expect(seen.at(-1)).toEqual({ holdArrivingSnapshot: false, timelineMounted: true });
});

// The list mounts its newest rows first whatever the transcript holds, so a
// long one does not wait for the slide.
it("does not make a long transcript in memory wait for the slide", () => {
	open(snapshotWith(2_000));
	nextFrame();
	expect(seen.at(-1)).toEqual({ holdArrivingSnapshot: false, timelineMounted: true });
});

it("holds a conversation that arrives mid-slide until the slide settles", () => {
	open();
	nextFrame();
	arrives(snapshotWith(40));
	expect(seen.at(-1)).toEqual({ holdArrivingSnapshot: true, timelineMounted: true });
	slideEnds();
	expect(seen.at(-1)).toEqual({ holdArrivingSnapshot: false, timelineMounted: true });
});

it("draws a conversation that arrives after the slide at once", () => {
	open();
	nextFrame();
	slideEnds();
	arrives(snapshotWith(40));
	expect(seen.at(-1)).toEqual({ holdArrivingSnapshot: false, timelineMounted: true });
});

// A pop back to the page reports a closing transition, which is not its own slide ending.
it("releases the hold after the fallback when no transition reports", () => {
	open();
	nextFrame();
	arrives(snapshotWith(40));
	act(() => { vi.advanceTimersByTime(PUSH_SETTLE_FALLBACK_MS - 1); });
	expect(seen.at(-1)?.holdArrivingSnapshot).toBe(true);
	act(() => { vi.advanceTimersByTime(1); });
	expect(seen.at(-1)?.holdArrivingSnapshot).toBe(false);
});

// A launch that reopens the chat it was closed in: the page is pushed before
// anything is on screen, so there is no slide worth holding the transcript for.
it("mounts at once on a page opened before the app's first frame", () => {
	resetLaunchFrameForTest();
	open();
	expect(seen).toEqual([{ holdArrivingSnapshot: false, timelineMounted: true }]);
});

it("draws a conversation that arrives under the launch as it arrives", () => {
	resetLaunchFrameForTest();
	open();
	arrives(snapshotWith(40));
	expect(seen.at(-1)).toEqual({ holdArrivingSnapshot: false, timelineMounted: true });
});

it("keeps the launch's rule once the first frame is drawn", () => {
	resetLaunchFrameForTest();
	open();
	markLaunchFrameShown();
	arrives(snapshotWith(40));
	expect(seen.at(-1)).toEqual({ holdArrivingSnapshot: false, timelineMounted: true });
});

// The chat's body mounts once the board's sessions are read, and on a fast
// phone the first frame can be drawn between the launch opening the page and
// that mount. The page was still opened under the launch.
it("draws at once on a page the launch opened, though its body mounts after the first frame", () => {
	resetLaunchFrameForTest();
	noteSessionPageOpening("s1");
	markLaunchFrameShown();
	open();
	expect(seen).toEqual([{ holdArrivingSnapshot: false, timelineMounted: true }]);
	arrives(snapshotWith(40));
	expect(seen.at(-1)).toEqual({ holdArrivingSnapshot: false, timelineMounted: true });
});

it("treats a page opened after the first frame as a push, whatever the launch opened", () => {
	resetLaunchFrameForTest();
	noteSessionPageOpening("another");
	markLaunchFrameShown();
	noteSessionPageOpening("s1");
	open();
	expect(seen[0]).toEqual({ holdArrivingSnapshot: false, timelineMounted: false });
});

it("treats the same session opened again later as a push", () => {
	resetLaunchFrameForTest();
	noteSessionPageOpening("s1");
	markLaunchFrameShown();
	forgetSessionPageOpening("s1");
	open();
	expect(seen[0]).toEqual({ holdArrivingSnapshot: false, timelineMounted: false });
});
