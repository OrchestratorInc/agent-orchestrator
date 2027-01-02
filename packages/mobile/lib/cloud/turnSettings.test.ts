import { beforeEach, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => stored.get(key) ?? null,
	setItem: async (key: string, value: string) => { stored.set(key, value); },
	removeItem: async (key: string) => { stored.delete(key); },
} }));

import { rememberAgentSwitch, savedAgentEffort, settingsKey, undoAgentSwitch } from "./turnSettings";

beforeEach(() => stored.clear());

it("makes a switch's model and effort the chat's choice for that agent, leaving its permission mode", async () => {
	const key = settingsKey("o", "s", "codex");
	stored.set(key, JSON.stringify({ model: "gpt-old", reasoningEffort: "high", approvalMode: "auto" }));
	await rememberAgentSwitch("o", "s", "t1", { harness: "codex", modelLabel: "", effort: "low" }, { reasoningEffort: "low" });
	expect(JSON.parse(stored.get(key)!)).toEqual({ reasoningEffort: "low", approvalMode: "auto" });
	expect(await savedAgentEffort("o", "s", "codex")).toBe("low");
	expect(await savedAgentEffort("o", "s", "grok")).toBeUndefined();
});

// Saved, a level nobody picked here would outrank the one another device later switches that agent to.
it("saves nothing for a switch on the agent's default level, unless it replaces an older choice", async () => {
	const key = settingsKey("o", "s", "codex");
	await rememberAgentSwitch("o", "s", "t1", { harness: "codex", modelLabel: "" }, { reasoningEffort: "medium" });
	expect(stored.has(key)).toBe(false);
	stored.set(key, JSON.stringify({ model: "gpt-old" }));
	await rememberAgentSwitch("o", "s", "t1", { harness: "codex", modelLabel: "" }, { reasoningEffort: "medium" });
	expect(JSON.parse(stored.get(key)!)).toEqual({ reasoningEffort: "medium" });
});

it("remembers an AGY level as the model id that carries it", async () => {
	stored.set(settingsKey("o", "s", "agy"), JSON.stringify({ model: "gemini-3-low" }));
	expect(await savedAgentEffort("o", "s", "agy")).toBe("gemini-3-low");
});

it("puts an agent's choice back when the switch to it fails or is cancelled", async () => {
	const key = settingsKey("o", "s", "codex");
	const low = JSON.stringify({ reasoningEffort: "low", approvalMode: "auto" });
	const high = { harness: "codex", modelLabel: "", effort: "high" };
	await rememberAgentSwitch("o", "s", "t1", high, { reasoningEffort: "high" });
	await undoAgentSwitch("o", "s", "t1", "codex");
	expect(stored.size).toBe(0);
	stored.set(key, low);
	await rememberAgentSwitch("o", "s", "t2", high, { reasoningEffort: "high" });
	expect(await savedAgentEffort("o", "s", "codex")).toBe("high");
	// Another switch's failure, such as one from another device, is not this one's.
	await undoAgentSwitch("o", "s", "t1", "codex");
	expect(await savedAgentEffort("o", "s", "codex")).toBe("high");
	await undoAgentSwitch("o", "s", "t2", "codex");
	expect(stored.get(key)).toBe(low);
});
