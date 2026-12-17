import { describe, expect, it } from "vitest";
import type { AgentInfo } from "../lib/agent-select-options";
import { botAgentSettings, pickDefaultBotAgent } from "./useDefaultBotAgent";

const agent = (id: string, ready = true): AgentInfo => ({
	id,
	effectiveReadiness: ready ? "ready" : "not_ready",
	installation: { state: ready ? "installed" : "not_installed" },
	authentication: { state: "authorized", freshness: "fresh" },
} as AgentInfo);

describe("pickDefaultBotAgent", () => {
	const chat = ["claude-code", "codex"];

	it("takes the last agent the user picked when it is ready and runs in Chat", () => {
		expect(pickDefaultBotAgent({ agents: [agent("claude-code"), agent("codex")], lastAgent: "codex", chatHarnesses: chat })).toBe("codex");
	});

	it("prefers the Settings default agent over the last one picked", () => {
		const agents = [agent("claude-code"), agent("codex")];
		expect(pickDefaultBotAgent({ agents, settingsAgent: "claude-code", lastAgent: "codex", chatHarnesses: chat })).toBe("claude-code");
	});

	it("skips a Settings default that is not ready or cannot run in Chat", () => {
		expect(pickDefaultBotAgent({ agents: [agent("claude-code", false), agent("codex")], settingsAgent: "claude-code", lastAgent: "codex", chatHarnesses: chat })).toBe("codex");
		expect(pickDefaultBotAgent({ agents: [agent("aider"), agent("codex")], settingsAgent: "aider", chatHarnesses: chat })).toBe("codex");
	});

	it("falls back to the first ready Chat agent by rank", () => {
		const agents = [agent("aider"), agent("codex"), agent("claude-code", false)];
		expect(pickDefaultBotAgent({ agents, lastAgent: "aider", chatHarnesses: chat })).toBe("codex");
	});

	it("is empty with no ready Chat agent, or before agents load", () => {
		expect(pickDefaultBotAgent({ agents: [agent("aider")], chatHarnesses: chat })).toBe("");
		expect(pickDefaultBotAgent({ agents: undefined, chatHarnesses: chat })).toBe("");
	});

	it("runs the agent for the home session and the workers", () => {
		expect(botAgentSettings("codex")).toEqual({ version: 1, orchestrator: { agent: "codex" }, worker: { agent: "codex" } });
	});
});
