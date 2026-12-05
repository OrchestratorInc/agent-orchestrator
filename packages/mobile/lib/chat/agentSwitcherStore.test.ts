import { describe, expect, it, vi } from "vitest";
import { announceSessionShown, dropAgentSwitcher, finishAgentSwitcher, onSessionShown, openAgentSwitcher, updateAgentSwitcher, useAgentSwitcherState, warmAgentSwitcher, type AgentSwitcherRequest } from "./agentSwitcherStore";
import { openedFromSwitcher } from "./switcherArrival";

vi.mock("expo-router", () => ({ useNavigation: () => ({ setOptions: () => {} }) }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("react", async (actual) => ({ ...(await actual<typeof import("react")>()), useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() }));

const request = (owner: string, title = "repo"): AgentSwitcherRequest => ({ owner, title, agents: [], config: null, machine: "lab", onSelect: () => {} });

describe("the agent switcher's store", () => {
	// Drawn hidden ahead of the tap, so opening it only starts its motion.
	it("is drawn hidden for a chat, then opened, then hidden again, keeping what it shows", () => {
		const orchestrator = request("orch");
		warmAgentSwitcher(orchestrator);
		expect(useAgentSwitcherState()).toEqual({ request: orchestrator, open: false });
		openAgentSwitcher(orchestrator);
		expect(useAgentSwitcherState().open).toBe(true);
		finishAgentSwitcher();
		expect(useAgentSwitcherState()).toEqual({ request: orchestrator, open: false });
	});

	it("keeps an open switcher as it is when another chat warms one", () => {
		openAgentSwitcher(request("orch"));
		warmAgentSwitcher(request("other"));
		expect(useAgentSwitcherState().request?.owner).toBe("orch");
		finishAgentSwitcher();
	});

	it("takes updates only from the chat that opened it", () => {
		openAgentSwitcher(request("orch"));
		updateAgentSwitcher("other", { title: "elsewhere" });
		expect(useAgentSwitcherState().request?.title).toBe("repo");
		updateAgentSwitcher("orch", { title: "renamed" });
		expect(useAgentSwitcherState().request?.title).toBe("renamed");
		finishAgentSwitcher();
	});

	// Its chat popped: nothing is left drawn for it.
	it("goes with the chat that opened it", () => {
		warmAgentSwitcher(request("orch"));
		dropAgentSwitcher("other");
		expect(useAgentSwitcherState().request?.owner).toBe("orch");
		dropAgentSwitcher("orch");
		expect(useAgentSwitcherState()).toEqual({ request: null, open: false });
	});

	it("tells whoever listens which session has drawn, until they stop", () => {
		const shown: string[] = [];
		const stop = onSessionShown((id) => shown.push(id));
		announceSessionShown("w1");
		stop();
		announceSessionShown("w2");
		expect(shown).toEqual(["w1"]);
	});
});

describe("openedFromSwitcher", () => {
	it("reads the route's via", () => {
		expect(openedFromSwitcher({ id: "w1", via: "switcher" })).toBe(true);
		expect(openedFromSwitcher({ id: "w1" })).toBe(false);
		expect(openedFromSwitcher(undefined)).toBe(false);
	});
});
