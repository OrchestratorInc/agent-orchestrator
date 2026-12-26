import { beforeEach, describe, expect, it } from "vitest";
import { leafKeys } from "../lib/pane-split";
import { SPLIT_GROUPS_STORAGE_KEY, useSplitPanesStore } from "./split-panes-store";

describe("split panes store", () => {
	beforeEach(() => {
		window.localStorage.clear();
		useSplitPanesStore.setState({ groupsBySession: {} });
	});

	it("splits, removes and ungroups through its actions", () => {
		const store = useSplitPanesStore.getState();
		store.splitBeside("sess-1", "session", "sh-1", "right");
		store.splitBeside("sess-1", "sh-1", "sh-2", "bottom");
		let [group] = useSplitPanesStore.getState().groupsBySession["sess-1"]!;
		expect(leafKeys(group!.root)).toEqual(["session", "sh-1", "sh-2"]);

		store.removeTab("sess-1", "sh-2");
		[group] = useSplitPanesStore.getState().groupsBySession["sess-1"]!;
		expect(leafKeys(group!.root)).toEqual(["session", "sh-1"]);

		store.ungroup("sess-1", group!.id);
		expect(useSplitPanesStore.getState().groupsBySession["sess-1"]).toBeUndefined();
	});

	it("remembers layouts in storage and forgets a session left without groups", () => {
		useSplitPanesStore.getState().splitBeside("sess-1", "session", "sh-1", "right");
		const saved = JSON.parse(window.localStorage.getItem(SPLIT_GROUPS_STORAGE_KEY) ?? "{}");
		expect(leafKeys(saved["sess-1"][0].root)).toEqual(["session", "sh-1"]);

		useSplitPanesStore.getState().removeTab("sess-1", "sh-1");
		expect(window.localStorage.getItem(SPLIT_GROUPS_STORAGE_KEY)).toBeNull();
	});

	it("keeps layouts another window saved when this one writes", () => {
		useSplitPanesStore.getState().splitBeside("sess-1", "session", "sh-1", "right");
		const other = JSON.parse(window.localStorage.getItem(SPLIT_GROUPS_STORAGE_KEY) ?? "{}");
		other["sess-2"] = [{ id: "g2", root: { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", key: "session" }, b: { type: "leaf", key: "sh-9" } } }];
		window.localStorage.setItem(SPLIT_GROUPS_STORAGE_KEY, JSON.stringify(other));
		window.dispatchEvent(new StorageEvent("storage", { key: SPLIT_GROUPS_STORAGE_KEY }));
		expect(useSplitPanesStore.getState().groupsBySession["sess-2"]).toBeDefined();

		useSplitPanesStore.getState().splitBeside("sess-1", "sh-1", "sh-3", "bottom");
		const saved = JSON.parse(window.localStorage.getItem(SPLIT_GROUPS_STORAGE_KEY) ?? "{}");
		expect(leafKeys(saved["sess-2"][0].root)).toEqual(["session", "sh-9"]);
		expect(leafKeys(saved["sess-1"][0].root)).toEqual(["session", "sh-1", "sh-3"]);
	});
});
