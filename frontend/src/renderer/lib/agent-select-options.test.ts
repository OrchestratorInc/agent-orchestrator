// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { components } from "../../api/schema";
import { buildRankedAgentOptions, composerAgentChoices, defaultProjectAgents, isLaunchableAgent, listedAgentId, moveAgentOrder, preferredAgentList, preferredAgentNeedsChecks, sortedByAgentOrder, withOneOpenCode } from "./agent-select-options";

type Agent = components["schemas"]["AgentReadinessSnapshot"];

function agent(
	id: string,
	installation: Agent["installation"]["state"] = "installed",
	authentication: Agent["authentication"]["state"] = "authorized",
	usageCount = 0,
	lastUsedAt?: string,
): Agent {
	return {
		id,
		label: id === "claude-code" ? "Claude Code" : "Codex",
		installation: {
			state: installation,
			freshness: "fresh",
			checkedAt: null,
			attemptedAt: null,
			reasonCode: "test",
			reason: "test",
		},
		authentication: {
			state: authentication,
			freshness: "fresh",
			checkedAt: null,
			attemptedAt: null,
			reasonCode: "test",
			reason: "test",
		},
		effectiveReadiness: installation === "installed" && authentication === "authorized" ? "ready" : "unknown",
		usageCount,
		lastUsedAt,
	};
}

const priorityRank = new Map([
	["claude-code", 0],
	["codex", 1],
]);

function displayedAfter(agentOrder: readonly string[], displayedIds: readonly string[]): string[] {
	return sortedByAgentOrder(displayedIds.map((id) => ({ id })), agentOrder).map(({ id }) => id);
}

describe("buildRankedAgentOptions", () => {
	it("ranks selectable agents by frequency before the static cold-start priority", () => {
		const agents = [
			agent("claude-code", "installed", "authorized", 1),
			agent("codex", "installed", "authorized", 4),
		];

		const options = buildRankedAgentOptions({
			agents,
			priorityRank,
			fallbackAgents: [],
		});

		expect(options.map((agent) => agent.id)).toEqual(["codex", "claude-code"]);
	});

	it("uses most recent usage to break frequency ties", () => {
		const agents = [
			agent("claude-code", "installed", "authorized", 2, "2026-08-18T10:00:00Z"),
			agent("codex", "installed", "authorized", 2, "2026-08-19T10:00:00Z"),
		];

		const options = buildRankedAgentOptions({
			agents,
			priorityRank,
			fallbackAgents: [],
		});

		expect(options.map((agent) => agent.id)).toEqual(["codex", "claude-code"]);
	});

	it("keeps unavailable agents below selectable agents regardless of usage", () => {
		const agents = [
			agent("claude-code", "installed", "authorized", 1),
			agent("codex", "not_installed", "unknown", 10),
		];

		const options = buildRankedAgentOptions({
			agents,
			priorityRank,
			fallbackAgents: [],
		});

		expect(options.map((agent) => agent.id)).toEqual(["claude-code", "codex"]);
	});

	it("allows unknown observations with warnings and blocks definite failures", () => {
		const options = buildRankedAgentOptions({
			agents: [
				agent("claude-code", "unknown", "unknown"),
				agent("codex", "installed", "unauthorized"),
			],
			priorityRank,
			fallbackAgents: [],
		});

		expect(options[0]).toMatchObject({ id: "claude-code", disabled: false, status: "Install unknown" });
		expect(options[1]).toMatchObject({ id: "codex", disabled: true, status: "Needs auth" });
	});

	it("keeps harnesses without installation checks selectable and launchable", () => {
		const unchecked = agent("codex", "unknown", "unknown");
		unchecked.installation.reasonCode = "install_check_unsupported";
		const options = buildRankedAgentOptions({ agents: [unchecked], priorityRank, fallbackAgents: [] });
		expect(options[0]).toMatchObject({ disabled: false, status: "Install unknown" });
		expect(isLaunchableAgent(unchecked)).toBe(true);
	});

	it("keeps stale known-good agents selectable while checking", () => {
		const knownGood = agent("codex");
		knownGood.installation.freshness = "checking";
		knownGood.authentication.freshness = "stale";

		const [option] = buildRankedAgentOptions({
			agents: [knownGood],
			priorityRank,
			fallbackAgents: [],
		});

		expect(option).toMatchObject({ disabled: false, status: "" });
	});

	it.each(["fresh", "stale", "checking"] as const)("omits unknown authentication badges while %s and keeps the agent launchable", (freshness) => {
		const unchecked = agent("codex", "installed", "unknown");
		unchecked.authentication.freshness = freshness;
		const [option] = buildRankedAgentOptions({ agents: [unchecked], priorityRank, fallbackAgents: [] });

		expect(option).toMatchObject({ disabled: false, status: "", statusTone: "muted" });
		expect(isLaunchableAgent(unchecked)).toBe(true);
	});
});

describe("configured but unverified credentials", () => {
	// The whole point of the "configured" state is that it must not look like
	// a working credential. Falling through to the known-good branch would
	// paint an unvalidated — possibly revoked — credential green.
	it.each(["mimo-code", "hermes", "claude-code"])("omits the verification badge for %s while keeping a neutral tone", (id) => {
		const [option] = buildRankedAgentOptions({
			agents: [agent(id, "installed", "configured")],
			priorityRank,
			fallbackAgents: [],
		});
		expect(option.statusTone).not.toBe("success");
		expect(option.status).toBe("");
	});

	// I1: never block. An unverified credential is not a disproved one.
	it("keeps an unverified agent selectable and ranked with unknown, not below it", () => {
		const options = buildRankedAgentOptions({
			agents: [
				agent("claude-code", "installed", "configured"),
				agent("codex", "installed", "unknown"),
			],
			priorityRank,
			fallbackAgents: [],
		});
		const unverified = options.find((option) => option.id === "claude-code")!;
		const unknown = options.find((option) => option.id === "codex")!;
		expect(unverified.disabled).toBe(false);
		expect(unverified.rank).toBe(unknown.rank);
	});

	it("still disables an agent the provider definitely rejected", () => {
		const [option] = buildRankedAgentOptions({
			agents: [agent("claude-code", "installed", "unauthorized")],
			priorityRank,
			fallbackAgents: [],
		});
		expect(option.disabled).toBe(true);
	});
});

describe("a saved agent order", () => {
	it("leads the ranked options in its own order, ahead of frequency", () => {
		const agents = [
			agent("claude-code", "installed", "authorized", 1),
			agent("codex", "installed", "authorized", 99),
			agent("opencode-v2", "installed", "authorized", 0),
		];

		const options = buildRankedAgentOptions({
			agents,
			priorityRank,
			agentOrder: ["opencode-v2", "codex"],
			fallbackAgents: [],
		});

		expect(options.map((option) => option.id)).toEqual(["opencode-v2", "codex", "claude-code"]);
	});

	it("keeps unlisted agents in their automatic order after the listed ones", () => {
		const agents = [
			agent("claude-code", "installed", "authorized", 1),
			agent("codex", "installed", "authorized", 99),
			agent("opencode-v2", "installed", "authorized", 0),
		];

		const options = buildRankedAgentOptions({
			agents,
			priorityRank,
			agentOrder: ["opencode-v2"],
			fallbackAgents: [],
		});

		expect(options.map((option) => option.id)).toEqual(["opencode-v2", "codex", "claude-code"]);
	});

	it("leads the preferred list even over readiness tiers", () => {
		expect(preferredAgentList([agent("codex"), agent("claude-code", "unknown", "unknown")], ["claude-code"])).toEqual([
			"claude-code",
			"codex",
		]);
	});

	it("starts a new project's roles on the first agent in the order", () => {
		expect(defaultProjectAgents([agent("claude-code"), agent("codex")], ["codex"]).workerAgent).toBe("codex");
	});

	it("puts a saved order first in the composer picker, but leaves Cloud in its own order", () => {
		const agents = [agent("claude-code"), agent("codex")];
		const reasons = { notInstalled: "Not installed", notSignedIn: "Not signed in", needsSetup: "Needs setup" };
		expect(composerAgentChoices({ agents, cloud: false, chatAgents: [], agentOrder: ["codex"], fallbackAgents: [], reasons }).map(({ id }) => id)).toEqual(["codex", "claude-code"]);
		expect(composerAgentChoices({ agents, cloud: true, chatAgents: [], agentOrder: ["codex"], fallbackAgents: [], reasons }).map(({ id }) => id)).toEqual(["claude-code", "codex"]);
	});

	it("keeps a launchable standalone default offered inside a saved agent order", () => {
		const agents = [agent("claude-code"), agent("opencode-v2", "installed", "unknown"), agent("codex")];
		const reasons = { notInstalled: "Not installed", notSignedIn: "Not signed in", needsSetup: "Needs setup" };
		const choices = composerAgentChoices({
			agents,
			cloud: false,
			chatAgents: [],
			agentOrder: ["opencode-v2"],
			launchableLocalDefault: "opencode-v2",
			fallbackAgents: [],
			reasons,
		});
		expect(choices.map(({ id }) => id)).toEqual(["opencode-v2", "claude-code", "codex"]);
		expect(choices[0].unavailable).toBeUndefined();
	});

	it("sorts plain id lists by the order, then keeps the rest as they were", () => {
		const items = [{ id: "b" }, { id: "a" }, { id: "c" }];
		expect(sortedByAgentOrder(items, ["c", "a"]).map((item) => item.id)).toEqual(["c", "a", "b"]);
		expect(sortedByAgentOrder(items, []).map((item) => item.id)).toEqual(["b", "a", "c"]);
		expect(sortedByAgentOrder(items, undefined).map((item) => item.id)).toEqual(["b", "a", "c"]);
	});

	it("moves in the saved order without freezing the displayed automatic order", () => {
		// Both listed: a plain swap in the saved order.
		expect(moveAgentOrder(["a", "b", "c"], ["a", "b", "c", "x"], "b", -1)).toEqual(["b", "a", "c"]);
		// Listed moving down past the listed block pins only the neighbour it passed.
		expect(moveAgentOrder(["a", "b"], ["a", "b", "x", "y"], "b", 1)).toEqual(["a", "x", "b"]);
		// Unlisted moving up past the last listed joins the order before it.
		expect(moveAgentOrder(["a", "b"], ["a", "b", "x", "y"], "x", -1)).toEqual(["a", "x", "b"]);
		// Both unlisted: only the pair is pinned, at the end of the saved order.
		expect(moveAgentOrder(["a"], ["a", "x", "y", "z"], "y", -1)).toEqual(["a", "y", "x"]);
		expect(moveAgentOrder(["a"], ["a", "x", "y", "z"], "x", 1)).toEqual(["a", "y", "x"]);
		// From no saved order, one move pins only the moved agent and its neighbour.
		expect(moveAgentOrder([], ["a", "b", "c"], "b", -1)).toEqual(["b", "a"]);
		// Saved ids the display does not show keep their places.
		expect(moveAgentOrder(["a", "unknown", "b"], ["a", "b", "x"], "b", -1)).toEqual(["b", "a", "unknown"]);
		// Edges stay put.
		expect(moveAgentOrder(["a", "b"], ["a", "b"], "a", -1)).toEqual(["a", "b"]);
		expect(moveAgentOrder(["a", "b"], ["a", "b"], "b", 1)).toEqual(["a", "b"]);
	});

	it("moves an unsaved agent one displayed step in the middle without pulling it to the top", () => {
		const displayed = ["opencode-v2", "agy", "continue", "claude-code", "cursor"];
		const down = moveAgentOrder([], displayed, "continue", 1);
		expect(down).toEqual(["opencode-v2", "agy", "claude-code", "continue"]);
		expect(displayedAfter(down, displayed)).toEqual(["opencode-v2", "agy", "claude-code", "continue", "cursor"]);
		const up = moveAgentOrder([], displayed, "continue", -1);
		expect(up).toEqual(["opencode-v2", "continue", "agy"]);
		expect(displayedAfter(up, displayed)).toEqual(["opencode-v2", "continue", "agy", "claude-code", "cursor"]);
	});

	it("swaps across the boundary between a listed and an unlisted agent", () => {
		const displayed = ["a", "b", "x", "y"];
		const listedDown = moveAgentOrder(["a", "b"], displayed, "b", 1);
		expect(listedDown).toEqual(["a", "x", "b"]);
		expect(displayedAfter(listedDown, displayed)).toEqual(["a", "x", "b", "y"]);
		const unlistedUp = moveAgentOrder(["a", "b"], displayed, "x", -1);
		expect(unlistedUp).toEqual(["a", "x", "b"]);
		expect(displayedAfter(unlistedUp, displayed)).toEqual(["a", "x", "b", "y"]);
	});

	it("swaps adjacent listed agents in the saved order and keeps ids the display does not show", () => {
		const displayed = ["a", "b", "c", "x"];
		const down = moveAgentOrder(["a", "hidden", "b", "c"], displayed, "b", 1);
		expect(down).toEqual(["a", "hidden", "c", "b"]);
		expect(displayedAfter(down, displayed)).toEqual(["a", "c", "b", "x"]);
		const acrossUnlisted = moveAgentOrder(["a", "hidden", "b"], ["a", "b", "x"], "b", 1);
		expect(acrossUnlisted).toEqual(["a", "hidden", "x", "b"]);
		expect(displayedAfter(acrossUnlisted, ["a", "b", "x"])).toEqual(["a", "x", "b"]);
	});

	it("restores the automatic list when the saved order is reset", () => {
		const automatic = ["opencode-v2", "agy", "continue", "claude-code", "cursor"];
		const moved = moveAgentOrder([], automatic, "continue", 1);
		expect(displayedAfter(moved, automatic)).not.toEqual(automatic);
		expect(displayedAfter([], automatic)).toEqual(automatic);
	});
});

describe("preferredAgentList", () => {
	it("orders ready agents by how well AO integrates them", () => {
		expect(preferredAgentList([agent("aider"), agent("codex"), agent("claude-code")])).toEqual([
			"claude-code",
			"codex",
			"aider",
		]);
	});

	it("puts installed, signed-in agents ahead of ones AO has not checked yet", () => {
		expect(preferredAgentList([agent("claude-code", "unknown", "unknown"), agent("codex")])).toEqual([
			"codex",
			"claude-code",
		]);
	});

	it("puts an agent found installed ahead of one AO has not checked at all", () => {
		// Claude Code may not be installed; Codex is, even though its sign-in is unchecked.
		expect(preferredAgentList([agent("claude-code", "unknown", "unknown"), agent("codex", "installed", "unknown")])).toEqual([
			"codex",
			"claude-code",
		]);
	});

	it("counts a configured credential as signed in", () => {
		expect(preferredAgentList([agent("claude-code", "installed", "unknown"), agent("codex", "installed", "configured")])).toEqual([
			"codex",
			"claude-code",
		]);
	});

	it("leaves out agents that are missing or signed out", () => {
		expect(
			preferredAgentList([agent("claude-code", "not_installed"), agent("codex", "installed", "unauthorized"), agent("cursor")]),
		).toEqual(["cursor"]);
	});

	it("ranks agents outside AO's priority list after the ones in it", () => {
		expect(preferredAgentList([agent("goose"), agent("aider")])).toEqual(["aider", "goose"]);
	});
});

describe("preferredAgentNeedsChecks", () => {
	it("waits for checks when nothing has been checked yet", () => {
		expect(preferredAgentNeedsChecks([agent("claude-code", "unknown", "unknown"), agent("codex", "unknown", "unknown")])).toBe(true);
	});

	it("waits for checks when a more preferred agent could still outrank the confirmed one", () => {
		expect(preferredAgentNeedsChecks([agent("claude-code", "unknown", "unknown"), agent("codex")])).toBe(true);
	});

	it("ranks right away once the most preferred usable agent is confirmed", () => {
		expect(preferredAgentNeedsChecks([agent("claude-code"), agent("codex", "unknown", "unknown")])).toBe(false);
		expect(preferredAgentNeedsChecks([agent("claude-code", "not_installed"), agent("codex", "installed", "configured")])).toBe(false);
		expect(preferredAgentNeedsChecks([])).toBe(false);
	});
});

describe("one OpenCode entry", () => {
	it.each([
		["only 1.x", "installed", "not_installed", [["opencode", "OpenCode"]], "opencode", "opencode"],
		["only 2.x", "not_installed", "installed", [["opencode-v2", "OpenCode"]], "opencode-v2", "opencode-v2"],
		["both", "installed", "installed", [["opencode-v2", "OpenCode"]], "opencode-v2", "opencode-v2"],
		["neither", "not_installed", "not_installed", [["opencode-v2", "OpenCode"]], "opencode-v2", "opencode-v2"],
		["no 2.x, 1.x unchecked", "unknown", "not_installed", [["opencode", "OpenCode"]], "opencode", "opencode"],
		["1.x and unchecked 2.x", "installed", "unknown", [["opencode", "OpenCode"]], "opencode", "opencode-v2"],
	] as const)("with %s installed, lists it and keeps saved choices working", (_name, v1, v2, listed, savedV1, savedV2) => {
		const agents = [agent("opencode", v1), agent("opencode-v2", v2)];
		expect(withOneOpenCode(agents).map(({ id, label }) => [id, label])).toEqual(listed);
		expect(listedAgentId("opencode", agents)).toBe(savedV1);
		expect(listedAgentId("opencode-v2", agents)).toBe(savedV2);
	});
});

describe("a saved agent order with one OpenCode entry", () => {
	const bothInstalled = [agent("opencode"), agent("opencode-v2"), agent("claude-code"), agent("codex")];

	it("ranks the listed OpenCode by a saved order naming its hidden sibling and collapses duplicates", () => {
		const options = buildRankedAgentOptions({
			agents: bothInstalled,
			priorityRank,
			agentOrder: ["opencode", "codex", "opencode-v2"],
			fallbackAgents: [],
		});
		expect(options.map((option) => option.id)).toEqual(["opencode-v2", "codex", "claude-code"]);
	});

	it("keeps a launchable composer choice in the listed OpenCode's saved place", () => {
		const reasons = { notInstalled: "Not installed", notSignedIn: "Not signed in", needsSetup: "Needs setup" };
		const choices = composerAgentChoices({
			agents: bothInstalled,
			cloud: false,
			chatAgents: [],
			agentOrder: ["opencode"],
			fallbackAgents: [],
			reasons,
		});
		expect(choices.map(({ id }) => id)).toEqual(["opencode-v2", "claude-code", "codex"]);
	});

	it("ranks preferred agents and plain picker lists through the listed OpenCode", () => {
		expect(preferredAgentList(withOneOpenCode(bothInstalled), ["opencode"])).toEqual(["opencode-v2", "claude-code", "codex"]);
		const items = [{ id: "claude-code" }, { id: "opencode-v2" }, { id: "codex" }];
		expect(sortedByAgentOrder(items, ["opencode"]).map((item) => item.id)).toEqual(["opencode-v2", "claude-code", "codex"]);
	});

	it("moves the listed OpenCode when the saved order names the hidden sibling", () => {
		const displayed = ["opencode-v2", "codex"];
		expect(moveAgentOrder(["opencode", "codex"], displayed, "codex", -1)).toEqual(["codex", "opencode-v2"]);
		expect(moveAgentOrder(["opencode", "opencode-v2", "codex"], displayed, "codex", -1)).toEqual(["codex", "opencode-v2"]);
		expect(moveAgentOrder(["opencode", "codex"], displayed, "opencode-v2", 1)).toEqual(["codex", "opencode-v2"]);
	});
});

describe("defaultProjectAgents", () => {
	it("starts every role on the most preferred agent", () => {
		expect(defaultProjectAgents([agent("claude-code", "not_installed"), agent("codex")])).toEqual({
			workerAgent: "codex",
			orchestratorAgent: "codex",
			reviewerAgent: "codex",
		});
	});

	it("reviews with the most preferred unattended-safe reviewer when the top agent is not one", () => {
		expect(defaultProjectAgents([agent("cursor"), agent("opencode"), agent("codex", "unknown", "unknown")])).toEqual({
			workerAgent: "cursor",
			orchestratorAgent: "cursor",
			reviewerAgent: "opencode",
		});
		// A ready reviewer outranks one AO has not checked yet.
		expect(defaultProjectAgents([agent("cursor"), agent("opencode", "unknown", "unknown"), agent("kimchi")]).reviewerAgent).toBe("kimchi");
	});

	it("reviews with Claude Code when no unattended-safe reviewer is usable", () => {
		expect(defaultProjectAgents([agent("cursor"), agent("codex", "not_installed")])).toEqual({
			workerAgent: "cursor",
			orchestratorAgent: "cursor",
			reviewerAgent: "claude-code",
		});
		expect(defaultProjectAgents([agent("goose")]).reviewerAgent).toBe("claude-code");
	});

	it("falls back to Claude Code when no agent is usable", () => {
		expect(defaultProjectAgents([])).toEqual({
			workerAgent: "claude-code",
			orchestratorAgent: "claude-code",
			reviewerAgent: "claude-code",
		});
	});
});

describe("harnesses AO cannot start sessions on", () => {
	it("shows Freebuff disabled with its reason and never picks it as a default", () => {
		const agents = [agent("freebuff", "installed", "authorized", 10), agent("codex")];
		const ranked = buildRankedAgentOptions({ agents, priorityRank: new Map(), fallbackAgents: [] });
		const freebuff = ranked.find((option) => option.id === "freebuff");
		expect(freebuff).toMatchObject({ disabled: true, status: "Can't start yet", statusTone: "muted" });
		expect(ranked.at(-1)?.id).toBe("freebuff");
		expect(isLaunchableAgent(agents[0])).toBe(false);
		expect(defaultProjectAgents(agents).workerAgent).toBe("codex");
	});
});
