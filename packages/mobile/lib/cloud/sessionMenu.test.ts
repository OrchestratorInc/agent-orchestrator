import { describe, expect, it } from "vitest";
import { cloudSessionMenuGroups, type CloudSessionMenuState } from "./sessionMenu";

const state = (over: Partial<CloudSessionMenuState> = {}): CloudSessionMenuState => ({
	terminated: false,
	pinned: false,
	canShowAgentTerminal: false,
	...over,
});

const actions = (over: Partial<CloudSessionMenuState> = {}) =>
	cloudSessionMenuGroups(state(over)).map((group) => [group.title, group.items.map((item) => item.action)]);

describe("cloudSessionMenuGroups", () => {
	it.each(["chat", "tui"] as const)("holds the switch to %s without claiming it is underway during an account move", (to) => {
		const menu = cloudSessionMenuGroups(state({ interfaceSwitch: { to, switching: true, locked: true } }));
		const item = menu.flatMap((group) => group.items).find((row) => row.action === `switch_${to}`);
		expect(item).toMatchObject({ label: to === "chat" ? "Switch to Chat" : "Switch to Terminal UI", disabled: true });
	});

	it("offers the person's own session its shell, browser, pin, switch and Archive", () => {
		expect(actions({ interfaceSwitch: { to: "tui", switching: false } })).toEqual([
			["Open", ["shell", "browser"]],
			["Worker", ["pin"]],
			["Session", ["switch_tui", "delete"]],
		]);
	});

	// As the desktop offers a guest: the owner's session opens and reads, but
	// isn't pinned, switched, archived or restored, nor its shell or browser opened.
	it("leaves a shared session's owner actions out", () => {
		const full = { interfaceSwitch: { to: "tui" as const, switching: false }, projectName: "Web", artifactCount: 2, pullRequest: { number: 7 }, canShowAgentTerminal: true };
		expect(actions({ ...full, shared: true })).toEqual([
			["Open", ["agent_terminal", "project", "artifacts"]],
			["Worker", ["pull_requests"]],
		]);
		expect(actions({ shared: true, terminated: true })).toEqual([]);
	});

	// As the desktop's Share session: only where this person may share it, and not once it ended.
	it("offers Share with the worker's actions where the session may be shared", () => {
		expect(actions({ canShare: true })).toEqual([
			["Open", ["shell", "browser"]],
			["Worker", ["pin", "share"]],
			["Session", ["delete"]],
		]);
		expect(actions({ canShare: true, terminated: true })).toEqual([
			["Worker", ["pin"]],
			["Session", ["restore"]],
		]);
		expect(actions({ canShare: true, shared: true }).flatMap(([, items]) => items)).not.toContain("share");
	});
});
