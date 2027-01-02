// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	agentCommandStarted,
	navigationCommitted,
	navigationFailed,
	navigationStarted,
	newNavigationUsage,
	personIntent,
	remotePageMoved,
	type NavigationUsageKind,
} from "./navigation-usage";

// One tab's events. `agentStart`/`agentEnd` are an agent command on this tab.
type Step =
	| "personIntent"
	| "agentStart"
	| "agentEnd"
	| "frameStart"
	| "browserStart"
	| "commit"
	| "sameDocCommit"
	| "fail";

function run(steps: Step[]): (NavigationUsageKind | undefined)[] {
	const state = newNavigationUsage();
	let agentActive = false;
	const counts: (NavigationUsageKind | undefined)[] = [];
	for (const step of steps) {
		switch (step) {
			case "personIntent":
				personIntent(state);
				break;
			case "agentStart":
				agentActive = true;
				agentCommandStarted(state);
				break;
			case "agentEnd":
				agentActive = false;
				break;
			case "frameStart":
				navigationStarted(state, { agentActive, frameInitiated: true });
				break;
			case "browserStart":
				navigationStarted(state, { agentActive, frameInitiated: false });
				break;
			case "commit":
				counts.push(navigationCommitted(state, { agentActive, frameInitiated: false }));
				break;
			case "sameDocCommit":
				counts.push(navigationCommitted(state, { agentActive, frameInitiated: true }));
				break;
			case "fail":
				navigationFailed(state);
				break;
		}
	}
	return counts;
}

describe("navigation usage ownership", () => {
	it.each<[string, Step[], (NavigationUsageKind | undefined)[]]>([
		["a page link with no agent command is the person's link", ["frameStart", "commit"], ["link_navigation"]],
		["a person's address-bar load is not counted here", ["personIntent", "browserStart", "commit"], [undefined]],
		["a browser-side load with no agent command (restore, preview) is no one's", ["browserStart", "commit"], [undefined]],
		["the agent's open during its command is the agent's", ["agentStart", "browserStart", "commit", "agentEnd"], ["agent_navigation"]],
		["the agent's click during its command is the agent's", ["agentStart", "frameStart", "commit"], ["agent_navigation"]],
		[
			"a person's load started before the agent command keeps its owner when it commits during the command",
			["personIntent", "browserStart", "agentStart", "commit", "agentEnd"],
			[undefined],
		],
		[
			"a person's intent made during the command is theirs",
			["agentStart", "personIntent", "browserStart", "commit"],
			[undefined],
		],
		[
			"a person's unstarted intent (back with no history) does not claim the agent's next load",
			["personIntent", "agentStart", "browserStart", "commit"],
			["agent_navigation"],
		],
		[
			"a person's same-document hash load is theirs, and does not swallow the agent's next load",
			["personIntent", "frameStart", "sameDocCommit", "agentStart", "browserStart", "commit"],
			[undefined, "agent_navigation"],
		],
		["a failed page load counts nothing, and the agent's next load still counts", ["frameStart", "fail", "agentStart", "browserStart", "commit"], ["agent_navigation"]],
		[
			"a replacing navigation takes over: the person's load replaced by the agent's counts as the agent's",
			["personIntent", "browserStart", "agentStart", "browserStart", "commit"],
			["agent_navigation"],
		],
		["an unannounced same-document change is judged at commit", ["sameDocCommit", "agentStart", "sameDocCommit"], ["link_navigation", "agent_navigation"]],
		// A cancelled (blocked) link never starts, so it never commits.
		["a blocked link counts nothing; the agent's next load counts", ["agentStart", "browserStart", "commit"], ["agent_navigation"]],
	])("%s", (_name, steps, expected) => {
		expect(run(steps)).toEqual(expected);
	});

	it("a remote tab's move is the person's after their intent, else the agent's only during a command", () => {
		const state = newNavigationUsage();
		expect(remotePageMoved(state, { agentActive: false })).toBeUndefined();
		personIntent(state);
		expect(remotePageMoved(state, { agentActive: true })).toBeUndefined();
		expect(remotePageMoved(state, { agentActive: true })).toBe("agent_navigation");
	});

	// Random interleavings against the invariant: a navigation is counted as the
	// agent's iff, when it started, no person owned it and an agent command was
	// running on the tab; as a link iff neither and a page frame started it.
	it("holds the ownership invariant over random interleavings", () => {
		let seed = 9761;
		const random = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		const steps: Step[] = ["personIntent", "agentStart", "agentEnd", "frameStart", "browserStart", "commit", "sameDocCommit", "fail"];
		for (let trial = 0; trial < 2000; trial++) {
			const sequence = Array.from({ length: 1 + Math.floor(random() * 14) }, () => steps[Math.floor(random() * steps.length)]!);
			// Reference model, written from the invariant alone.
			let agentActive = false;
			let intent = false;
			let inFlight: { person: boolean; agent: boolean; frame: boolean } | undefined;
			const expected: (NavigationUsageKind | undefined)[] = [];
			const judge = (n: { person: boolean; agent: boolean; frame: boolean }) =>
				n.person ? undefined : n.agent ? "agent_navigation" : n.frame ? "link_navigation" : undefined;
			for (const step of sequence) {
				if (step === "personIntent") intent = true;
				else if (step === "agentStart") {
					agentActive = true;
					intent = false;
				} else if (step === "agentEnd") agentActive = false;
				else if (step === "frameStart" || step === "browserStart") {
					inFlight = { person: intent, agent: agentActive, frame: step === "frameStart" };
					intent = false;
				} else if (step === "commit" || step === "sameDocCommit") {
					const n = inFlight ?? { person: intent, agent: agentActive, frame: step === "sameDocCommit" };
					if (!inFlight) intent = false;
					inFlight = undefined;
					expected.push(judge(n));
				} else if (step === "fail") inFlight = undefined;
			}
			expect(run(sequence), sequence.join(" ")).toEqual(expected);
		}
	});

	// Two tabs: each agent command targets one of them; the invariant is
	// checked per tab, so a command on one tab never claims the other's loads.
	it("holds the ownership invariant across two tabs over random interleavings", () => {
		let seed = 27318;
		const random = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		type Nav = { person: boolean; agent: boolean; frame: boolean };
		const judge = (n: Nav): NavigationUsageKind | undefined =>
			n.person ? undefined : n.agent ? "agent_navigation" : n.frame ? "link_navigation" : undefined;
		const actions = [
			"personIntent", "agentStart", "agentEnd", "pageStart", "agentLoad", "replacement",
			"commit", "sameDocCommit", "fail",
		] as const;
		for (let trial = 0; trial < 3000; trial++) {
			const tabs = [newNavigationUsage(), newNavigationUsage()];
			let agentTab: number | undefined; // the tab an agent command is running on
			const model = [0, 1].map(() => ({ intent: false, inFlight: undefined as Nav | undefined }));
			const actual: string[] = [];
			const expected: string[] = [];
			const length = 1 + Math.floor(random() * 20);
			for (let i = 0; i < length; i++) {
				const action = actions[Math.floor(random() * actions.length)]!;
				const tab = Math.floor(random() * 2);
				const agentHere = agentTab === tab;
				const m = model[tab]!;
				const s = tabs[tab]!;
				switch (action) {
					case "personIntent":
						personIntent(s);
						m.intent = true;
						break;
					case "agentStart":
						// A command targets one tab and clears only that tab's unstarted intent.
						agentTab = tab;
						agentCommandStarted(s);
						m.intent = false;
						break;
					case "agentEnd":
						agentTab = undefined;
						break;
					case "pageStart":
					case "agentLoad":
					case "replacement": {
						// A page link/script, a browser-side load (the agent's open, or a
						// restore), or a new navigation replacing the one in flight.
						const frame = action === "pageStart";
						navigationStarted(s, { agentActive: agentHere, frameInitiated: frame });
						m.inFlight = { person: m.intent, agent: agentHere, frame };
						m.intent = false;
						break;
					}
					case "commit":
					case "sameDocCommit": {
						const frame = action === "sameDocCommit";
						actual.push(`${tab}:${navigationCommitted(s, { agentActive: agentHere, frameInitiated: frame })}`);
						const n = m.inFlight ?? { person: m.intent, agent: agentHere, frame };
						if (!m.inFlight) m.intent = false;
						m.inFlight = undefined;
						expected.push(`${tab}:${judge(n)}`);
						break;
					}
					case "fail":
						navigationFailed(s);
						m.inFlight = undefined;
						break;
				}
			}
			expect(actual, `trial ${trial}`).toEqual(expected);
		}
	});
});
