import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import { Platform } from "react-native";
import { CONTENT_FLOOR_MS, useContentFloor } from "./contentFloor";

let renderer: ReactTestRenderer | undefined;
let held: ReturnType<typeof useContentFloor>;
let renders = 0;
function Harness({ following }: { following: boolean }) {
	held = useContentFloor(following);
	renders++;
	return null;
}
const show = (following: boolean) => act(() => {
	if (renderer) renderer.update(<Harness following={following} />);
	else renderer = create(<Harness following={following} />);
});
const height = (value: number) => act(() => held.onContentHeight(value));
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => { vi.useFakeTimers(); renders = 0; });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.useRealTimers(); });

it("holds the content's height for a moment after a row shrinks, then lets go", () => {
	show(false);
	height(24_000);
	expect(held.settling()).toBe(true);
	pass(CONTENT_FLOOR_MS - 1);
	expect(held.floor).toBe(24_000);
	pass(1);
	expect(held.floor).toBeUndefined();
	expect(held.settling()).toBe(false);
});

it("comes to rest after letting go shortens the content once more", () => {
	show(false);
	height(30_000);
	height(24_000);
	pass(CONTENT_FLOOR_MS);
	// The spacer's correction, held back until now.
	height(21_000);
	expect(held.floor).toBe(21_000);
	// Its own height now: letting go changes nothing, so no height is reported.
	pass(CONTENT_FLOOR_MS);
	expect(held.floor).toBeUndefined();
	const settled = renders;
	pass(CONTENT_FLOOR_MS * 5);
	expect(renders).toBe(settled);
});

it("starts the wait over when another row shrinks", () => {
	show(false);
	height(30_000);
	height(24_000);
	pass(CONTENT_FLOOR_MS - 100);
	height(22_000);
	pass(CONTENT_FLOOR_MS - 100);
	expect(held.floor).toBe(22_000);
});

it("leaves a reply that grows line by line alone", () => {
	show(true);
	height(24_000);
	show(false);
	const settled = renders;
	height(24_024);
	height(24_200);
	expect(held.floor).toBeUndefined();
	expect(renders).toBe(settled);
});

it("holds the taller height once an older page lands, through the shrink that follows", () => {
	show(true);
	height(6_000);
	show(false);
	height(57_000);
	expect(held.floor).toBe(57_000);
	pass(CONTENT_FLOOR_MS);
	expect(held.floor).toBeUndefined();
});

it("holds nothing while following, and drops a floor when following resumes", () => {
	show(true);
	height(30_000);
	height(24_000);
	expect(held.floor).toBeUndefined();
	show(false);
	height(20_000);
	expect(held.floor).toBe(20_000);
	show(true);
	expect(held.floor).toBeUndefined();
});

it("forgets the floor once following resumes", () => {
	show(false);
	height(30_000);
	height(24_000);
	show(true);
	height(21_000);
	show(false);
	expect(held.floor).toBeUndefined();
});

it("waits on Android too, without holding the height the list needs to see", () => {
	Platform.OS = "android";
	show(false);
	height(24_000);
	height(21_000);
	const before = renders;
	height(20_000);
	height(19_000);
	expect(renders).toBe(before);
	const { floor, holding } = held;
	pass(CONTENT_FLOOR_MS);
	Platform.OS = "ios";
	expect(floor).toBeUndefined();
	expect(holding).toBe(true);
	expect(held.holding).toBe(false);
});
