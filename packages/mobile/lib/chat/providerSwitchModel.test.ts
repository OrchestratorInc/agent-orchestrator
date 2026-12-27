import { describe, expect, it } from "vitest";
import { providerSwitchLabel, readProviderSwitch, switchSideExtras, switchSideName } from "./providerSwitchModel";

const marker = { event: "provider_switch", sourceHarness: "claude-code", targetHarness: "codex", sourceModel: "opus", targetModel: "gpt-6-sol", targetEffort: "high", targetAutoCompactWindow: "1m" };

describe("readProviderSwitch", () => {
	it("reads both sides of the daemon's marker", () => {
		expect(readProviderSwitch(marker)).toEqual({
			source: { harness: "claude-code", model: "opus" },
			target: { harness: "codex", model: "gpt-6-sol", effort: "high", compactWindow: "1m" },
		});
	});

	it("draws the plain line for a switch recorded without harness names", () => {
		expect(readProviderSwitch({ event: "provider_switch" })).toBeUndefined();
		expect(readProviderSwitch({ event: "compaction", sourceHarness: "a", targetHarness: "b" })).toBeUndefined();
		expect(providerSwitchLabel(undefined)).toBe("Switched");
	});
});

// Claude Code's catalog as the daemon serves it: alphabetical, so each
// family's oldest model comes first, then the configured alias.
const claudeCatalog = [
	{ id: "claude-fable-5", label: "Claude Fable 5" },
	{ id: "claude-fable-5-1", label: "Claude Fable 5.1" },
	{ id: "claude-fable-5-2", label: "Claude Fable 5.2" },
	{ id: "claude-haiku-4-5-20251001", label: "Claude Haiku 4.5" },
	{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
	{ id: "claude-opus-4-5-20251101", label: "Claude Opus 4.5" },
	{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
	{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
	{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
];

describe("switchSideName", () => {
	it("names a Claude family alias by its family's newest model, not the first listed", () => {
		const name = (model: string) => switchSideName({ harness: "claude-code", model }, claudeCatalog);
		expect(name("fable")).toBe("Fable 5.2");
		expect(name("opus")).toBe("Opus 5.5");
		expect(name("opus[1m]")).toBe("Opus 5.5");
		expect(name("sonnet")).toBe("Sonnet 5.5");
		expect(name("haiku")).toBe("Haiku 5.5");
	});

	it("names a recorded Claude id by its own entry, an older one included", () => {
		expect(switchSideName({ harness: "claude-code", model: "claude-haiku-4-5-20251001" }, claudeCatalog)).toBe("Haiku 4.5");
	});

	it("names the model from the agent's catalog, as the menus do", () => {
		expect(switchSideName({ harness: "codex", model: "gpt-6-sol" }, [{ id: "gpt-6-sol", label: "GPT-6-Sol" }])).toBe("GPT-6-Sol");
		expect(switchSideName({ harness: "claude-code", model: "opus" }, [{ id: "claude-opus-5-5-x", label: "Claude Opus 5.5" }])).toBe("Opus 5.5");
	});

	it("falls back to the id, then to the agent's name when no model was recorded", () => {
		expect(switchSideName({ harness: "codex", model: "gpt-6-sol[high]" })).toBe("gpt-6-sol");
		expect(switchSideName({ harness: "codex" })).toBe("Codex");
		expect(switchSideName({ harness: "claude-code", model: "opus[1m]" }, [{ id: "claude-opus-5-5-x", label: "Claude Opus 5.5 1M" }])).toBe("Opus 5.5");
	});
});

it("puts the target's effort and auto-compact window after its name", () => {
	expect(switchSideExtras({ harness: "codex", effort: "high", compactWindow: "1m" })).toEqual(["High", "· 1M"]);
	expect(providerSwitchLabel(readProviderSwitch(marker))).toBe("Switched from Claude Code to Codex");
});
