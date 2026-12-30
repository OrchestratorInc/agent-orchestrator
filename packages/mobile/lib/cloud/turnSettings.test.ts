import { beforeEach, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => stored.get(key) ?? null,
	setItem: async (key: string, value: string) => { stored.set(key, value); },
} }));

import { rememberAgentSwitch, savedAgentEffort, settingsKey } from "./turnSettings";

beforeEach(() => stored.clear());

it("makes a switch's model and effort the chat's choice for that agent, leaving its permission mode", async () => {
	const key = settingsKey("o", "s", "codex");
	stored.set(key, JSON.stringify({ model: "gpt-old", reasoningEffort: "high", approvalMode: "auto" }));
	await rememberAgentSwitch("o", "s", { harness: "codex", modelLabel: "", effort: "low" }, { reasoningEffort: "low" });
	expect(JSON.parse(stored.get(key)!)).toEqual({ reasoningEffort: "low", approvalMode: "auto" });
	expect(await savedAgentEffort("o", "s", "codex")).toBe("low");
	expect(await savedAgentEffort("o", "s", "grok")).toBeUndefined();
});

// Saved, a level nobody picked here would outrank the one another device later switches that agent to.
it("saves nothing for a switch on the agent's default level, unless it replaces an older choice", async () => {
	const key = settingsKey("o", "s", "codex");
	await rememberAgentSwitch("o", "s", { harness: "codex", modelLabel: "" }, { reasoningEffort: "medium" });
	expect(stored.has(key)).toBe(false);
	stored.set(key, JSON.stringify({ model: "gpt-old" }));
	await rememberAgentSwitch("o", "s", { harness: "codex", modelLabel: "" }, { reasoningEffort: "medium" });
	expect(JSON.parse(stored.get(key)!)).toEqual({ reasoningEffort: "medium" });
});

it("remembers an AGY level as the model id that carries it", async () => {
	stored.set(settingsKey("o", "s", "agy"), JSON.stringify({ model: "gemini-3-low" }));
	expect(await savedAgentEffort("o", "s", "agy")).toBe("gemini-3-low");
});
