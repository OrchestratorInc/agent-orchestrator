import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markLaunchFrameShown, resetLaunchFrameForTest } from "../launchFrame";
import { useChatPushTiming } from "./chatPushTiming";

let seen: boolean[] = [];
let frames: FrameRequestCallback[] = [];
let renderer: ReactTestRenderer | undefined;

function Probe() {
	seen.push(useChatPushTiming());
	return null;
}

const open = () => act(() => { renderer = create(<Probe />); });
const nextFrame = () => act(() => { for (const frame of frames.splice(0)) frame(0); });

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
	vi.stubGlobal("cancelAnimationFrame", () => {});
	seen = [];
	frames = [];
	// The app is up: pages open with a push unless a test says otherwise.
	markLaunchFrameShown();
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

it("mounts a pushed page's transcript a frame after the push starts", () => {
	open();
	// The page's own frame commits first, so the slide starts at once.
	expect(seen).toEqual([false]);
	nextFrame();
	expect(seen.at(-1)).toBe(true);
});

// A launch that reopens the chat it was closed in: the page is under the splash
// screen, nothing slides, and no `transitionEnd` ever arrives.
it("mounts at once on a page opened before the app's first frame", () => {
	resetLaunchFrameForTest();
	open();
	expect(seen).toEqual([true]);
});

it("keeps that rule once the first frame is drawn", () => {
	resetLaunchFrameForTest();
	open();
	markLaunchFrameShown();
	act(() => renderer?.update(<Probe />));
	expect(seen.at(-1)).toBe(true);
});
