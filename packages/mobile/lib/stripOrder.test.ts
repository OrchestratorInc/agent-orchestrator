import { describe, expect, it } from "vitest";
import { mergeStripOrder, orderStripKeys, type StripOrderItem } from "./stripOrder";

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

describe("mergeStripOrder", () => {
	it("saves the shown order and keeps hidden projects' places after it", () => {
		expect(mergeStripOrder(["b", "a"], ["a", "offline", "b"])).toEqual(["b", "a", "offline"]);
		expect(mergeStripOrder(["a"], null)).toEqual(["a"]);
	});
});
