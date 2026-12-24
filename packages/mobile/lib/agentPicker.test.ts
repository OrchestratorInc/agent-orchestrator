import { describe, expect, it } from "vitest";
import { availabilityOf, chatAgents, defaultAgent, defaultAgentChoice, isSelectable, noOrchestratorAgentReason, offeredAgentId, orchestratorAgents, rankAgents, statusLabel } from "./agentPicker";
import type { AgentCatalog, AgentInfo } from "./api";

const agent = (id: string, label = id): AgentInfo => ({ id, label });

const catalog = (over: Partial<AgentCatalog> = {}): AgentCatalog => ({
	supported: [],
	installed: [],
	authorized: [],
	...over,
});

describe("availabilityOf", () => {
	it("reports an agent that is installed and authorized", () => {
		const c = catalog({ installed: [agent("codex")], authorized: [agent("codex")] });
		expect(availabilityOf(agent("codex"), c)).toBe("authorized");
	});

	it("accepts authStatus as proof of authorization", () => {
		const c = catalog({ installed: [{ id: "codex", label: "Codex", authStatus: "authorized" }] });
		expect(availabilityOf(agent("codex"), c)).toBe("authorized");
	});

	it("reports a missing install", () => {
		expect(availabilityOf(agent("goose"), catalog())).toBe("needs-install");
	});

	it("reports an explicit refusal as needing auth", () => {
		const c = catalog({ installed: [{ id: "cursor", label: "Cursor", authStatus: "unauthorized" }] });
		expect(availabilityOf(agent("cursor"), c)).toBe("needs-auth");
	});

	// Absent authStatus means the daemon could not determine credential state,
	// which is not the same as knowing the agent is unusable.
	it("treats an absent or unknown authStatus as unknown, not unauthorized", () => {
		expect(availabilityOf(agent("amp"), catalog({ installed: [agent("amp")] }))).toBe("auth-unknown");
		const known = catalog({ installed: [{ id: "amp", label: "Amp", authStatus: "unknown" }] });
		expect(availabilityOf(agent("amp"), known)).toBe("auth-unknown");
	});

	it("treats configured credentials as unverified", () => {
		const c = catalog({ installed: [{ id: "claude-code", label: "Claude Code", authStatus: "configured" }] });
		expect(availabilityOf(agent("claude-code"), c)).toBe("auth-unknown");
	});
});

describe("isSelectable", () => {
	// The load-bearing case: refusing an agent because the daemon could not probe
	// it would block one that works.
	it("allows an agent whose auth state is unknown", () => {
		expect(isSelectable("auth-unknown")).toBe(true);
	});

	it("allows an authorized agent", () => {
		expect(isSelectable("authorized")).toBe(true);
	});

	it("refuses an uninstalled or explicitly unauthorized agent", () => {
		expect(isSelectable("needs-auth")).toBe(false);
		expect(isSelectable("needs-install")).toBe(false);
	});
});

describe("statusLabel", () => {
	// A badge on every row would make the healthy majority look like warnings.
	it("says nothing about a healthy agent", () => {
		expect(statusLabel("authorized")).toBe("");
	});

	it("names each problem", () => {
		expect(statusLabel("auth-unknown")).toBe("Auth unknown");
		expect(statusLabel("needs-auth")).toBe("Needs auth");
		expect(statusLabel("needs-install")).toBe("Needs install");
	});
});

describe("rankAgents", () => {
	it("keeps an agent that cannot start sessions listed but never offers or preselects it", () => {
		const c = catalog({
			supported: [agent("freebuff", "Freebuff")],
			installed: [{ id: "freebuff", label: "Freebuff", authStatus: "configured" }],
		});
		const ranked = rankAgents(c);
		expect(ranked).toMatchObject([{ id: "freebuff", selectable: false, status: "Can't start yet" }]);
		expect(defaultAgent(ranked)).toBeNull();
	});

	it("orders usable agents above unusable ones", () => {
		const c = catalog({
			supported: [agent("goose"), agent("cursor"), agent("amp"), agent("codex")],
			installed: [
				agent("codex"),
				{ id: "cursor", label: "cursor", authStatus: "unauthorized" },
				agent("amp"),
			],
			authorized: [agent("codex")],
		});
		expect(rankAgents(c).map((a) => a.id)).toEqual(["codex", "amp", "cursor", "goose"]);
	});

	// Desktop breaks ties with DEFAULT_AGENT_PRIORITY before the label. Without
	// it the authorized group is alphabetical and Aider outranks Claude Code.
	it("breaks ties by priority, not alphabetically", () => {
		const ids = ["aider", "claude-code", "codex"];
		const c = catalog({
			supported: ids.map((id) => agent(id)),
			installed: ids.map((id) => agent(id)),
			authorized: ids.map((id) => agent(id)),
		});
		expect(rankAgents(c).map((a) => a.id)).toEqual(["claude-code", "codex", "aider"]);
	});

	it("falls back to the label for agents outside the priority list", () => {
		const ids = ["zed", "kiro", "droid"];
		const c = catalog({
			supported: ids.map((id) => agent(id)),
			installed: ids.map((id) => agent(id)),
			authorized: ids.map((id) => agent(id)),
		});
		expect(rankAgents(c).map((a) => a.id)).toEqual(["droid", "kiro", "zed"]);
	});

	it("carries the status and selectability onto each row", () => {
		const c = catalog({ supported: [agent("goose")] });
		expect(rankAgents(c)[0]).toMatchObject({ status: "Needs install", selectable: false });
	});

	it("returns nothing for an absent catalog", () => {
		expect(rankAgents(null)).toEqual([]);
		expect(rankAgents(undefined)).toEqual([]);
		expect(rankAgents(catalog())).toEqual([]);
	});
});

describe("defaultAgent", () => {
	it("preselects the best usable agent", () => {
		const c = catalog({
			supported: [agent("goose"), agent("codex")],
			installed: [agent("codex")],
			authorized: [agent("codex")],
		});
		expect(defaultAgent(rankAgents(c))).toBe("codex");
	});

	// Preselecting one would put the form in a state the user cannot submit.
	it("preselects nothing when no agent is usable", () => {
		const c = catalog({ supported: [agent("goose"), agent("aider")] });
		expect(defaultAgent(rankAgents(c))).toBeNull();
	});
});

describe("offeredAgentId", () => {
	it("stands in for an OpenCode version only when it is not installed", () => {
		const v2 = agent("opencode-v2");
		const v1 = { id: "opencode", label: "OpenCode 1", authStatus: "unauthorized" as const };
		const only2 = rankAgents(catalog({ supported: [v2], installed: [v2] }));
		expect(offeredAgentId("opencode", only2)).toBe("opencode-v2");
		expect(defaultAgentChoice(only2, { agent: "opencode", model: "a/b" })).toEqual({ agent: "opencode-v2" });
		expect(offeredAgentId("opencode", rankAgents(catalog({ supported: [v1, v2], installed: [v1, v2] })))).toBe("opencode");
	});
});

describe("defaultAgentChoice", () => {
	const c = catalog({
		supported: [agent("claude-code"), agent("codex"), agent("aider")],
		installed: [{ id: "claude-code", label: "Claude Code", authStatus: "unauthorized" }, agent("codex"), agent("aider")],
		authorized: [agent("codex"), agent("aider")],
	});
	const chat = chatAgents(rankAgents(c), ["claude-code", "codex"]);

	it("offers only the machine's Chat agents", () => {
		expect(chat.map((item) => item.id)).toEqual(["codex", "claude-code"]);
	});

	it("starts from the machine's Settings default, with its model and effort, when it is ready", () => {
		expect(defaultAgentChoice(chat, { agent: "codex", model: "gpt-5.5", effort: "high" })).toEqual({ agent: "codex", model: "gpt-5.5", effort: "high" });
	});

	it("falls back to the best ready agent when the default needs sign-in or has no Chat", () => {
		expect(defaultAgentChoice(chat, { agent: "claude-code", model: "opus" })).toEqual({ agent: "codex" });
		expect(defaultAgentChoice(chat, { agent: "aider" })).toEqual({ agent: "codex" });
		expect(defaultAgentChoice(chat)).toEqual({ agent: "codex" });
	});

	it("leaves out an agent whose Chat cannot start in its default permission mode", () => {
		const modes = new Map([["codex", ["bypass-permissions"]]]);
		expect(orchestratorAgents(chat, modes).map((item) => item.id)).toEqual(["claude-code"]);
		expect(orchestratorAgents(chat, modes, { codex: "bypass-permissions" }).map((item) => item.id)).toEqual(["codex", "claude-code"]);
		expect(orchestratorAgents(chat, new Map()).map((item) => item.id)).toEqual(["codex", "claude-code"]);
	});

	it("offers no agent and says why when none can run an orchestrator", () => {
		const offered = orchestratorAgents(chat, new Map([["codex", ["bypass-permissions"]], ["claude-code", ["bypass-permissions"]]]));
		expect(offered).toEqual([]);
		expect(noOrchestratorAgentReason(chat, offered)).toMatch(/permission mode/);
		expect(noOrchestratorAgentReason([], [])).toMatch(/can chat/);
		expect(noOrchestratorAgentReason(chat, chat)).toBeUndefined();
	});

	it("chooses nothing when no agent is ready", () => {
		expect(defaultAgentChoice(chatAgents(rankAgents(catalog({ supported: [agent("codex")] })), []))).toBeNull();
	});
});
