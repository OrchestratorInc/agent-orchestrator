// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { BrowserEntry, BrowserSessionEntry } from "./types";
import { agentCommandOnTab, liveAgentTargetTab } from "./utils";

const tab = (tabId: string, agentTab?: string) => ({ tabId, agentTab }) as unknown as BrowserEntry;
const session = (over: Partial<BrowserSessionEntry>, tabs: BrowserEntry[]) =>
	({ agentBrowserCommands: 0, activeTabId: tabs[0]?.tabId, tabs: new Map(tabs.map((t) => [t.tabId, t])), ...over }) as unknown as BrowserSessionEntry;

describe("agent command target for usage counts", () => {
	it("resolves a closed target to the tab in front, as bindAgentTarget does", () => {
		const a = tab("t1");
		const b = tab("t2");
		expect(liveAgentTargetTab(session({ agentTargetTabId: "t1", activeTabId: "t2" }, [a, b]))).toBe(a);
		// The person closed the target: the command will act on the tab in front.
		expect(liveAgentTargetTab(session({ agentTargetTabId: "gone", activeTabId: "t2" }, [a, b]))).toBe(b);
		// A viewer tab in front is never the agent's native target.
		expect(liveAgentTargetTab(session({ agentTargetTabId: "gone", activeTabId: "a1" }, [a, tab("a1", "R1")]))).toBeUndefined();
	});

	it("scopes a running command to the tab it acts on", () => {
		const native = tab("t1");
		const other = tab("t2");
		const remote = tab("a1", "R1");
		const tabs = [native, other, remote];
		// No command running: no tab is the agent's.
		expect(agentCommandOnTab(session({ agentTargetTabId: "t1" }, tabs), native)).toBe(false);
		// A command on native t1 owns t1 only.
		const onNative = session({ agentBrowserCommands: 1, agentTargetTabId: "t1" }, tabs);
		expect(agentCommandOnTab(onNative, native)).toBe(true);
		expect(agentCommandOnTab(onNative, other)).toBe(false);
		expect(agentCommandOnTab(onNative, remote)).toBe(false);
		// With no native target, the agent works in its remote browser: the remote tab is its.
		const inRemote = session({ agentBrowserCommands: 1, agentTargetTabId: undefined }, tabs);
		expect(agentCommandOnTab(inRemote, remote)).toBe(true);
		expect(agentCommandOnTab(inRemote, native)).toBe(false);
	});
});
