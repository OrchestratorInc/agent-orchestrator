import { describe, expect, it } from "vitest";
import { mergeStripOrder, observeStripKeys, orderStripKeys, reconcileDrop, type StripOrderItem } from "./stripOrder";

const item = (key: string, hostName: string, cloud = false): StripOrderItem => ({ key, hostName, cloud, name: key });

describe("orderStripKeys", () => {
	const items = [item("web", "Cloud", true), item("zeta", "Mac"), item("alpha", "Mac"), item("api", "Air")];

	it("defaults to machines before Cloud, by machine then project name", () => {
		expect(orderStripKeys(null, items)).toEqual(["api", "alpha", "zeta", "web"]);
	});

	it("keeps the saved order, drops projects gone, and puts new ones at the end", () => {
		expect(orderStripKeys(["web", "gone", "zeta"], items)).toEqual(["web", "zeta", "api", "alpha"]);
	});

	it("does not follow the order the items arrive in", () => {
		expect(orderStripKeys(["zeta", "alpha"], [...items].reverse())).toEqual(["zeta", "alpha", "api", "web"]);
	});
});

describe("observeStripKeys", () => {
	it("adds projects seen for the first time to the end, so a later one joins after them", () => {
		const items = [item("zeta", "Mac"), item("beta", "Mac")];
		const seen = observeStripKeys(null, orderStripKeys(null, items));
		expect(seen).toEqual(["beta", "zeta"]);
		const withAlpha = [...items, item("alpha", "Mac")];
		expect(orderStripKeys(seen, withAlpha)).toEqual(["beta", "zeta", "alpha"]);
	});

	it("keeps hidden projects' places and answers null when nothing is new", () => {
		expect(observeStripKeys(["a", "offline", "b"], ["a", "b", "c"])).toEqual(["a", "offline", "b", "c"]);
		expect(observeStripKeys(["a", "b"], ["b", "a"])).toBeNull();
	});
});

describe("mergeStripOrder", () => {
	it("puts the shown order in the shown projects' saved slots, so hidden ones keep their places", () => {
		expect(mergeStripOrder(["b", "a"], ["a", "offline", "b"])).toEqual(["b", "offline", "a"]);
		expect(orderStripKeys(mergeStripOrder(["b", "a"], ["a", "offline", "b"]), [item("a", "Mac"), item("offline", "Air"), item("b", "Mac")])).toEqual(["b", "offline", "a"]);
		expect(mergeStripOrder(["a"], null)).toEqual(["a"]);
	});

	it("adds shown projects the saved order never had at the end", () => {
		expect(mergeStripOrder(["new", "b", "a"], ["a", "x", "b"])).toEqual(["new", "x", "b", "a"]);
	});
});

describe("reconcileDrop", () => {
	it("drops a project removed during the drag and slots the rest one after another", () => {
		// Held B past C while a poll removed A.
		expect(reconcileDrop(["a", "c", "b"], ["b", "c"])).toEqual(["c", "b"]);
	});

	it("adds a project that came during the drag at the end, and keeps a plain drag's order", () => {
		expect(reconcileDrop(["b", "a"], ["a", "b", "new"])).toEqual(["b", "a", "new"]);
		expect(reconcileDrop(["c", "a", "b"], ["a", "b", "c"])).toEqual(["c", "a", "b"]);
	});
});
