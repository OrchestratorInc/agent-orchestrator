import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("react-native", () => ({ Platform: platform }));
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

beforeEach(() => { vi.useFakeTimers(); platform.OS = "ios"; renders = 0; });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.useRealTimers(); });

it("holds the content's height for a moment after a row shrinks, then lets go", () => {
	show(false);
	height(30_000);
	expect(held.floor).toBeUndefined();
	height(24_000);
	expect(held.floor).toBe(24_000);
	pass(CONTENT_FLOOR_MS - 1);
	expect(held.floor).toBe(24_000);
	pass(1);
	expect(held.floor).toBeUndefined();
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

it("leaves growing content alone", () => {
	show(false);
	height(24_000);
	height(30_000);
	expect(held.floor).toBeUndefined();
	expect(renders).toBe(1);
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

it("holds nothing on Android, whose list moves before it clamps", () => {
	platform.OS = "android";
	show(false);
	height(30_000);
	height(24_000);
	expect(held.floor).toBeUndefined();
});
