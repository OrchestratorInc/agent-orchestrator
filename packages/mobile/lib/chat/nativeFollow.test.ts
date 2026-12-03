import { describe, expect, it, vi } from "vitest";
import { createNativeFollow, watchedRef } from "./nativeFollow";

function nativeFollow(takes = true) {
	const calls: Array<[number, boolean]> = [];
	const glides: boolean[] = [];
	const catchUps: number[] = [];
	return {
		calls,
		glides,
		catchUps,
		module: {
			setFollowing: vi.fn(async (tag: number, following: boolean, glide: boolean) => { calls.push([tag, following]); glides.push(glide); return following && takes; }),
			catchUp: vi.fn(async (tag: number) => { catchUps.push(tag); return true; }),
		},
	};
}

// Lets native's answers come back.
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createNativeFollow", () => {
	it("follows for the list and stops, crossing to native once per change", () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 7);
		follow.sync(true);
		follow.sync(true);
		follow.sync(false);
		follow.sync(false);
		follow.sync(true);
		expect(native.calls).toEqual([[7, true], [7, false], [7, true]]);
	});

	it("waits for the native list to exist", () => {
		const native = nativeFollow();
		let tag: number | null = null;
		const follow = createNativeFollow(native.module, () => tag);
		follow.sync(true);
		expect(native.calls).toEqual([]);
		tag = 3;
		follow.sync(true);
		expect(native.calls).toEqual([[3, true]]);
	});

	it("moves the follow to a list the timeline mounted again", () => {
		const native = nativeFollow();
		let tag = 3;
		const follow = createNativeFollow(native.module, () => tag);
		follow.sync(true);
		tag = 9;
		follow.sync(true);
		expect(native.calls).toEqual([[3, true], [3, false], [9, true]]);
	});

	it("stops for a followed list when released, and of nothing otherwise", () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 5);
		follow.release();
		follow.sync(true);
		follow.release();
		follow.release();
		expect(native.calls).toEqual([[5, true], [5, false]]);
	});

	it("does nothing without the native module (iOS, or a binary that predates it)", () => {
		const viewTag = vi.fn(() => 1);
		const follow = createNativeFollow(null, viewTag);
		follow.sync(true);
		follow.release();
		expect(viewTag).not.toHaveBeenCalled();
	});

	it("ignores a native failure", async () => {
		const follow = createNativeFollow({ setFollowing: vi.fn(async () => { throw new Error("gone"); }), catchUp: vi.fn(async () => true) }, () => 1);
		expect(() => follow.sync(true)).not.toThrow();
		await settled();
		// Nothing follows for it, so the timeline keeps following from JS.
		expect(follow.following()).toBe(false);
	});
});

describe("createNativeFollow following()", () => {
	it("reports following only once native code has taken the list", async () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 4);
		expect(follow.following()).toBe(false);
		follow.sync(true);
		// Asked, not yet taken: JS still follows.
		expect(follow.following()).toBe(false);
		await settled();
		expect(follow.following()).toBe(true);
		follow.sync(false);
		expect(follow.following()).toBe(false);
		follow.sync(true);
		await settled();
		follow.release();
		expect(follow.following()).toBe(false);
		expect(createNativeFollow(null, () => 4).following()).toBe(false);
	});

	it("is not following when native code could not take the list", async () => {
		const follow = createNativeFollow(nativeFollow(false).module, () => 4);
		follow.sync(true);
		await settled();
		expect(follow.following()).toBe(false);
	});

	it("stays following when only the glide setting changes", async () => {
		const follow = createNativeFollow(nativeFollow().module, () => 4);
		follow.sync(true);
		await settled();
		follow.sync(true, false);
		expect(follow.following()).toBe(true);
	});

	it("ignores an answer for a list it has since let go", async () => {
		const follow = createNativeFollow(nativeFollow().module, () => 4);
		follow.sync(true);
		follow.sync(false);
		await settled();
		expect(follow.following()).toBe(false);
	});
});

// A follow JS would have made, while native code follows: a drag released
// within RESUME_SLOP of the end, a send's scroll that ended short of output.
describe("createNativeFollow after release", () => {
	// The conversation emptied and the list went; one drawn again is handed over anew.
	it("hands a list drawn again over to native code", async () => {
		const native = nativeFollow();
		let tag = 4;
		const follow = createNativeFollow(native.module, () => tag);
		follow.sync(true);
		await settled();
		follow.release();
		expect(follow.following()).toBe(false);
		tag = 6;
		follow.sync(true);
		await settled();
		expect(follow.following()).toBe(true);
		expect(native.calls).toEqual([[4, true], [4, false], [6, true]]);
	});
});

// The timeline stops a JS glide started while the list was being handed over
// and lets native code finish the move, so only one of them moves the list.
describe("createNativeFollow onTaken", () => {
	it("tells the timeline once, when native code takes the list", async () => {
		const onTaken = vi.fn();
		const follow = createNativeFollow(nativeFollow().module, () => 4, onTaken);
		follow.sync(true);
		expect(onTaken).not.toHaveBeenCalled();
		await settled();
		expect(onTaken).toHaveBeenCalledTimes(1);
		// Only the glide setting changed: still the same hand-over.
		follow.sync(true, false);
		await settled();
		expect(onTaken).toHaveBeenCalledTimes(1);
	});

	it("does not when native code refuses, or the list was let go meanwhile", async () => {
		const refused = vi.fn();
		createNativeFollow(nativeFollow(false).module, () => 4, refused).sync(true);
		const letGo = vi.fn();
		const follow = createNativeFollow(nativeFollow().module, () => 4, letGo);
		follow.sync(true);
		follow.sync(false);
		await settled();
		expect(refused).not.toHaveBeenCalled();
		expect(letGo).not.toHaveBeenCalled();
	});
});

describe("createNativeFollow catchUp()", () => {
	it("asks native code to bring the list to its end only while it follows", async () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 4);
		follow.catchUp();
		follow.sync(true);
		follow.catchUp();
		await settled();
		follow.catchUp();
		follow.sync(false);
		follow.catchUp();
		expect(native.catchUps).toEqual([4]);
	});
});

describe("createNativeFollow glides", () => {
	it("glides by default and passes Reduce Motion on, once per change", () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 2);
		follow.sync(true);
		follow.sync(true, false);
		follow.sync(true, false);
		follow.sync(true, true);
		expect(native.calls).toEqual([[2, true], [2, true], [2, true]]);
		expect(native.glides).toEqual([true, false, true]);
	});
});

describe("watchedRef", () => {
	it("reports each write that changes the value", () => {
		const onChange = vi.fn();
		const ref = watchedRef(true, onChange);
		ref.current = true;
		expect(onChange).not.toHaveBeenCalled();
		ref.current = false;
		expect(ref.current).toBe(false);
		expect(onChange).toHaveBeenCalledTimes(1);
	});
});
